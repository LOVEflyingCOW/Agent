import { once } from "node:events";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { delay } from "./utils.mjs";

export async function startMockProvider(configuration) {
  const state = {
    requests: 0,
    streamingRequests: 0,
    streamEvents: 0,
    roleCounts: {},
    roleActive: {},
    roleMaxActive: {},
    intervals: [],
    firstTokenDurations: [],
  };
  const server = http.createServer((req, res) => {
    void handleMockRequest(req, res, configuration, state);
  });
  server.keepAliveTimeout = 15_000;
  server.requestTimeout = configuration.requestTimeoutMs;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address !== "object") {
    throw new Error("The mock provider did not expose a TCP address.");
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    endpoint: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    state,
  };
}

async function handleMockRequest(req, res, configuration, state) {
  if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Not found." } }));
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Invalid JSON body." } }));
    return;
  }

  state.requests += 1;
  const role = detectRole(body);
  const text = requestText(body);
  const dagId =
    text.match(/TANDEM_BENCHMARK_DAG\s+([A-Za-z0-9._:-]+)/)?.[1] ||
    `unscoped-${state.requests}`;
  state.roleCounts[role] = (state.roleCounts[role] || 0) + 1;
  state.roleActive[role] = (state.roleActive[role] || 0) + 1;
  state.roleMaxActive[role] = Math.max(
    state.roleMaxActive[role] || 0,
    state.roleActive[role],
  );
  const interval = {
    dagId,
    role,
    startedAt: performance.now(),
    endedAt: null,
  };
  state.intervals.push(interval);
  const finishInterval = () => {
    if (interval.endedAt !== null) return;
    interval.endedAt = performance.now();
    state.roleActive[role] = Math.max(0, (state.roleActive[role] || 1) - 1);
  };

  if (body.stream === true && role === "synthesizer") {
    state.streamingRequests += 1;
    await delay(configuration.firstTokenDelayMs);
    if (res.destroyed || res.writableEnded) {
      finishInterval();
      return;
    }
    streamSynthesizerResponse(
      res,
      configuration,
      state,
      finishInterval,
      interval.startedAt,
    );
    return;
  }

  await delay(configuration.roleDelayMs);
  if (res.destroyed || res.writableEnded) {
    finishInterval();
    return;
  }
  const content = roleContent(role);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: `dag-mock-${state.requests}`,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: Math.max(1, Math.ceil(content.length / 4)),
        total_tokens: 100 + Math.max(1, Math.ceil(content.length / 4)),
      },
    }),
  );
  finishInterval();
}

function streamSynthesizerResponse(
  res,
  configuration,
  state,
  finishInterval,
  startedAt,
) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  let index = 0;
  let closed = false;
  let timer = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    finishInterval();
  };
  const finish = () => {
    if (closed || res.writableEnded) return;
    cleanup();
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  };
  const sendNext = () => {
    if (closed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }
    if (index === 0) {
      state.firstTokenDurations.push(performance.now() - startedAt);
    }
    if (index >= configuration.tokenCount) {
      finish();
      return;
    }
    const text = `dag-token-${String(index).padStart(3, "0")} `;
    index += 1;
    state.streamEvents += 1;
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: text }, finish_reason: null }],
      })}\n\n`,
    );
    if (index >= configuration.tokenCount) finish();
  };
  res.on("close", cleanup);
  sendNext();
  timer = setInterval(sendNext, configuration.tokenIntervalMs);
}

function detectRole(body) {
  const system = Array.isArray(body?.messages)
    ? body.messages.find((message) => message?.role === "system")
    : null;
  const content = typeof system?.content === "string" ? system.content : "";
  for (const role of ["researcher", "coder", "reviewer", "synthesizer"]) {
    if (content.includes(`${role} specialist`)) return role;
  }
  return "unknown";
}

function requestText(body) {
  return Array.isArray(body?.messages)
    ? body.messages
        .map((message) =>
          typeof message?.content === "string"
            ? message.content
            : JSON.stringify(message?.content || ""),
        )
        .join("\n")
    : "";
}

function roleContent(role) {
  return `${role} completed its measured DAG handoff. `.repeat(6).trim();
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}
