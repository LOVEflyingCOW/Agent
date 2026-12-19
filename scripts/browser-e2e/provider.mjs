import { createServer } from "node:http";
import { delay } from "../lib/browser-cdp.mjs";
import { waitForValue } from "./process-helpers.mjs";

export const expectedAnswer = "Browser E2E synthesis complete.";

const roleMarkers = new Map([
  ["researcher specialist in an isolated Tandem worker process", "researcher"],
  ["coder specialist in an isolated Tandem worker process", "coder"],
  ["reviewer specialist in an isolated Tandem worker process", "reviewer"],
  ["synthesizer specialist in an isolated Tandem worker process", "synthesizer"],
]);

export function createProviderHarness() {
  const state = {
    mode: "success",
    activeRequests: 0,
    requestCount: 0,
    roleCounts: {
      researcher: 0,
      coder: 0,
      reviewer: 0,
      synthesizer: 0,
    },
    baseUrl: "",
  };
  const heldResponses = new Set();
  const server = createProviderServer(state, heldResponses);
  return {
    state,
    heldResponses,
    server,
    async setMode(mode) {
      const response = await fetch(
        `${state.baseUrl.replace("/v1", "")}/__mode`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode }),
        },
      );
      if (!response.ok) {
        throw new Error(`Could not set provider mode: HTTP ${response.status}`);
      }
      state.mode = mode;
    },
    async waitIdle(timeout) {
      await waitForValue(
        async () => state.activeRequests === 0,
        "all fake provider requests to finish",
        timeout,
      );
    },
    async waitActivity(minimum, timeout) {
      await waitForValue(
        async () => state.activeRequests >= minimum,
        `at least ${minimum} active fake provider requests`,
        timeout,
      );
    },
  };
}

function createProviderServer(providerState, heldResponses) {
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url || "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/v1/models") {
        jsonResponse(response, 200, {
          object: "list",
          data: [
            {
              id: "browser-e2e-model",
              object: "model",
              created: 0,
              owned_by: "tandem-browser-e2e",
            },
          ],
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/__mode") {
        const body = await readJsonBody(request);
        if (!["success", "failure", "delayed"].includes(body.mode)) {
          jsonResponse(response, 400, { error: "Unknown provider mode." });
          return;
        }
        providerState.mode = body.mode;
        jsonResponse(response, 200, { mode: providerState.mode });
        return;
      }
      if (request.method === "GET" && url.pathname === "/__state") {
        jsonResponse(response, 200, {
          mode: providerState.mode,
          activeRequests: providerState.activeRequests,
          requestCount: providerState.requestCount,
          roleCounts: providerState.roleCounts,
        });
        return;
      }
      if (
        request.method === "POST" &&
        url.pathname === "/v1/chat/completions"
      ) {
        await handleChatCompletion(request, response, providerState, heldResponses);
        return;
      }
      jsonResponse(response, 404, { error: "Not found." });
    } catch (error) {
      jsonResponse(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

async function handleChatCompletion(
  request,
  response,
  providerState,
  heldResponses,
) {
  const body = await readJsonBody(request);
  const role = detectRole(body.messages);
  if (!role) {
    jsonResponse(response, 400, {
      error: "The browser E2E provider could not identify the specialist role.",
    });
    return;
  }

  providerState.activeRequests += 1;
  providerState.requestCount += 1;
  providerState.roleCounts[role] += 1;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    providerState.activeRequests = Math.max(
      0,
      providerState.activeRequests - 1,
    );
    heldResponses.delete(response);
  };
  request.once("aborted", finish);
  response.once("close", finish);

  if (providerState.mode === "delayed") {
    heldResponses.add(response);
    return;
  }

  if (providerState.mode === "failure" && role === "synthesizer") {
    jsonResponse(response, 503, {
      error: { message: "Browser E2E synthesizer failure." },
    });
    finish();
    return;
  }

  if (role === "synthesizer") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    response.flushHeaders?.();
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "Browser E2E " } }],
      })}\n\n`,
    );
    await delay(40);
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "synthesis complete." } }],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
    finish();
    return;
  }

  jsonResponse(response, 200, {
    choices: [
      {
        message: {
          role: "assistant",
          content: `${role} Browser E2E complete.`,
        },
        finish_reason: "stop",
      },
    ],
  });
  finish();
}

function detectRole(messages) {
  const system = Array.isArray(messages)
    ? messages.find((message) => message?.role === "system")
    : null;
  const content = Array.isArray(system?.content)
    ? system.content
        .map((item) => (typeof item?.text === "string" ? item.text : ""))
        .join("\n")
    : String(system?.content || "");
  for (const [marker, role] of roleMarkers) {
    if (content.includes(marker)) return role;
  }
  return null;
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2_000_000) {
      throw new Error("The fake provider request exceeded 2 MB.");
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function jsonResponse(response, status, payload) {
  if (response.headersSent || response.destroyed) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}
