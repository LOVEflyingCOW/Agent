import { once } from "node:events";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { delay } from "./utils.mjs";

export async function startMockProvider(configuration) {
  const state = {
    requests: 0,
    streamingRequests: 0,
    streamEvents: 0,
    firstChunkDurations: [],
    roleCounts: {},
  };
  const server = http.createServer((req, res) => {
    void handleMockRequest(req, res, configuration, state);
  });
  server.keepAliveTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.listen(0, "127.0.0.1", configuration.listenBacklog || 8192);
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
  const startedAt = performance.now();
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
  state.roleCounts[role] = (state.roleCounts[role] || 0) + 1;
  const benchmarkText = requestText(body);
  const cancellationBenchmark = benchmarkText.includes(
    "TANDEM_BENCHMARK_CANCELLATION",
  );
  const slowReaderBenchmark = benchmarkText.includes(
    "TANDEM_BENCHMARK_SLOW_READER",
  );
  const streamOnlyBenchmark = benchmarkText.includes(
    "TANDEM_BENCHMARK_STREAM_ONLY",
  );

  if (
    body.stream === true &&
    (role === "synthesizer" || streamOnlyBenchmark)
  ) {
    state.streamingRequests += 1;
    streamSynthesizerResponse(
      res,
      slowReaderBenchmark
        ? {
            ...configuration,
            tokenCount: configuration.slowReaderTokenCount,
            tokenIntervalMs: configuration.slowReaderTokenIntervalMs,
            tokenPaddingBytes: configuration.slowReaderChunkBytes,
          }
        : configuration,
      state,
      startedAt,
    );
    return;
  }

  if (streamOnlyBenchmark) {
    await delay(configuration.streamOnlyResponseDelayMs || 0);
  }
  const content = streamOnlyBenchmark
    ? streamOnlyContent(configuration.tokenCount)
    : roleContent(role);
  if (cancellationBenchmark) {
    await delay(configuration.cancellationSpecialistDelayMs);
  }
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: `mock-${state.requests}`,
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
}

function streamSynthesizerResponse(res, configuration, state, startedAt) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  const padding = "x".repeat(configuration.tokenPaddingBytes || 0);
  const tokenText = (index) =>
    `synthesizer-${String(index).padStart(3, "0")} ${padding}`;
  let index = 0;
  let timer = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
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
    if (closed || res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    if (index === 0) {
      state.firstChunkDurations.push(performance.now() - startedAt);
    }
    if (index >= configuration.tokenCount) {
      finish();
      return;
    }
    const text = tokenText(index);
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
  const label = role === "unknown" ? "specialist" : role;
  return `${label} completed its scoped benchmark handoff. `.repeat(4).trim();
}

function streamOnlyContent(tokenCount) {
  const chunkSize = 18;
  return "s".repeat(Math.max(chunkSize, tokenCount * chunkSize));
}
