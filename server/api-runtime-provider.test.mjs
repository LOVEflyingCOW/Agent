import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ATTESTATION_PROTOCOL_VERSION,
  generateWorkerSigningKeyPair,
  signAttestationClaims,
} from "./attestation.mjs";
import { createTandemApi } from "./app.mjs";
import { generateTotpCode } from "./mfa.mjs";
import { requestChatCompletion, resolveProviderConfig } from "./provider.mjs";
import { buildLiveMessages, repositoryToolDefinitions } from "./runtime.mjs";
import { MetricsRegistry } from "./security.mjs";
import { writeSseEvent } from "./sse.mjs";

import {
  createFixture,
  workspaceHeaders,
  workspaceHeadersForClient,
  sessionHeaders,
  workspaceState,
  jsonRequest,
  workerRequest,
  registerTestUser,
  loginTestUser,
  createTestWorkspace,
  authenticationHeaders,
  readSetCookie,
  waitFor,
  closeServer,
  parseSse,
  readSseTimeline,
  sseData,
  fragmentedEventStreamResponse,
  delayedSseResponse,
  completionResponse,
  liveProviderEnvironment,
  teamChatPayload,
  dagTaskGraph,
  dagChat,
  teamChat,
  modelRequestRole,
  hasToolResult,
  processIsRunning,
} from "./api-test-support.mjs";
const workspaceA = "test-workspace-a";
const workspaceB = "test-workspace-b";


test("Ollama-compatible text parsing is strict and provider-scoped", async () => {
  const ollamaConfig = resolveProviderConfig({
    TANDEM_MODEL_PROVIDER: "ollama",
    TANDEM_MODEL: "qwen2.5-coder:3b",
  });
  const strictTexts = [
    '{"hello":"world"}',
    '{"name":"shell","arguments":{}}',
    '{"name":"repository_read","arguments":{}}',
    '{"name":"repository_tree","arguments":{},"extra":true}',
    '["repository_tree"]',
    '{"name":',
    '```json\n{"name":"repository_tree","arguments":{}}\n```',
  ];

  for (const content of strictTexts) {
    const result = await requestChatCompletion({
      config: ollamaConfig,
      messages: [{ role: "user", content: "Inspect the repository." }],
      tools: repositoryToolDefinitions,
      fetchImpl: async () => completionResponse({ role: "assistant", content }),
    });
    assert.equal(result.message.tool_calls, undefined, content);
    assert.equal(result.message.content, content);
  }

  const providerConfigs = [
    resolveProviderConfig({
      TANDEM_MODEL_PROVIDER: "openai",
      TANDEM_MODEL_API_KEY: "test-key",
    }),
    resolveProviderConfig({
      TANDEM_MODEL_PROVIDER: "compatible",
      TANDEM_MODEL_BASE_URL: "http://127.0.0.1:9000/v1",
    }),
  ];
  for (const config of providerConfigs) {
    const content = '{"name":"repository_tree","arguments":{}}';
    const result = await requestChatCompletion({
      config,
      messages: [{ role: "user", content: "Inspect the repository." }],
      tools: repositoryToolDefinitions,
      fetchImpl: async () => completionResponse({ role: "assistant", content }),
    });
    assert.equal(result.message.tool_calls, undefined, config.provider);
    assert.equal(result.message.content, content);
  }
});

test("provider SSE parsing survives fragmentation, UTF-8 splits, and tool deltas", async () => {
  const config = resolveProviderConfig({
    TANDEM_MODEL_PROVIDER: "compatible",
    TANDEM_MODEL_BASE_URL: "http://127.0.0.1:9000/v1",
    TANDEM_MODEL: "stream-test",
  });
  const raw =
    sseData(
      {
        choices: [
          {
            delta: { role: "assistant", content: "A " },
            finish_reason: null,
          },
        ],
      },
      "\r\n",
    ) +
    sseData(
      {
        choices: [
          {
            delta: { content: "café" },
            finish_reason: null,
          },
        ],
      },
      "\r\n",
    ) +
    sseData({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_",
                type: "function",
                function: {
                  name: "repository_",
                  arguments: '{"query":',
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    }) +
    sseData({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "123",
                function: {
                  name: "search",
                  arguments: '"tree"}',
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    }) +
    sseData({
      choices: [],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 7,
        total_tokens: 18,
      },
    }) +
    "data: [DONE]\n\n";
  const tokens = [];
  const result = await requestChatCompletion({
    config,
    messages: [{ role: "user", content: "Stream a response." }],
    tools: repositoryToolDefinitions,
    stream: true,
    onToken: (text) => tokens.push(text),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.stream, true);
      return fragmentedEventStreamResponse(raw);
    },
  });

  assert.deepEqual(tokens, ["A ", "café"]);
  assert.equal(result.message.content, "A café");
  assert.equal(result.message.tool_calls.length, 1);
  assert.equal(result.message.tool_calls[0].id, "call_123");
  assert.equal(result.message.tool_calls[0].function.name, "repository_search");
  assert.equal(
    result.message.tool_calls[0].function.arguments,
    '{"query":"tree"}',
  );
  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.usage.total_tokens, 18);
});

test("provider SSE parser rejects malformed streaming JSON", async () => {
  const config = resolveProviderConfig({
    TANDEM_MODEL_PROVIDER: "compatible",
    TANDEM_MODEL_BASE_URL: "http://127.0.0.1:9000/v1",
  });
  await assert.rejects(
    requestChatCompletion({
      config,
      messages: [{ role: "user", content: "Malformed stream." }],
      stream: true,
      fetchImpl: async () =>
        fragmentedEventStreamResponse(
          'data: {"choices":[{"delta":{"content":"broken"}}]}\n\n' +
            "data: {not-json}\n\n",
        ),
    }),
    /malformed streaming JSON/i,
  );
});

test("SSE event writer uses one write and destroys an overflowing response", () => {
  const writes = [];
  const response = {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    write(value) {
      writes.push(value);
      return true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
  assert.equal(
    writeSseEvent(
      response,
      "token",
      { text: "hello" },
      { maxBufferedBytes: 1024 },
    ),
    true,
  );
  assert.deepEqual(writes, ['event: token\ndata: {"text":"hello"}\n\n']);

  let destroyedWith;
  const overflowing = {
    destroyed: false,
    writableEnded: false,
    writableLength: 2 * 1024 * 1024,
    write() {
      assert.fail("overflowing responses must not receive more writes");
    },
    destroy(error) {
      destroyedWith = error;
      this.destroyed = true;
    },
  };
  assert.equal(
    writeSseEvent(overflowing, "token", { text: "too much" }),
    false,
  );
  assert.equal(overflowing.destroyed, true);
  assert.equal(destroyedWith?.code, "SSE_BUFFER_OVERFLOW");
});

test("SSE overflow records one slow-client outcome", () => {
  const registry = new MetricsRegistry();
  const response = new EventEmitter();
  Object.assign(response, {
    destroyed: false,
    writableEnded: false,
    writableLength: 32 * 1024,
    write() {
      assert.fail("an overflowing response must not receive a write");
    },
    destroy(error) {
      this.destroyed = true;
      this.destroyError = error;
    },
  });

  const lifecycle = registry.startSseStream(response, "chat");
  assert.equal(
    writeSseEvent(
      response,
      "token",
      { text: "not written" },
      { maxBufferedBytes: 16 * 1024 },
    ),
    false,
  );
  assert.equal(response.destroyed, true);
  assert.equal(response.destroyError?.code, "SSE_BUFFER_OVERFLOW");
  assert.equal(lifecycle.outcome, "slow_client");

  response.emit("close");
  response.emit("finish");
  const metrics = registry.snapshot().sse;
  assert.deepEqual(metrics.active, []);
  assert.deepEqual(metrics.totals, [{ key: "chat|slow_client", count: 1 }]);
  assert.equal(metrics.durationMs.count, 1);
});

test("SSE finish and close events record only one terminal outcome", () => {
  const registry = new MetricsRegistry();
  const response = new EventEmitter();
  Object.assign(response, {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
  });

  registry.startSseStream(response, "workflow");
  response.emit("finish");
  response.emit("close");

  const metrics = registry.snapshot().sse;
  assert.deepEqual(metrics.active, []);
  assert.deepEqual(metrics.totals, [{ key: "workflow|completed", count: 1 }]);
  assert.equal(metrics.durationMs.count, 1);
});

test("client disconnect cancels a workflow instead of leaving it running", async (t) => {
  const fixture = await createFixture(t, {
    env: { TANDEM_FAST_TIMING: "0" },
  });
  const controller = new AbortController();
  const response = await fetch(
    `${fixture.baseUrl}/api/workflows/release-review/run`,
    {
      method: "POST",
      headers: {
        ...workspaceHeaders(fixture, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        trigger: "disconnect test",
        workflow: {
          name: "Release readiness",
          trigger: "disconnect test",
          steps: ["Inspect release diff", "Run focused checks"],
        },
      }),
      signal: controller.signal,
    },
  );
  assert.equal(response.status, 200);

  const reader = response.body.getReader();
  await reader.read();
  controller.abort();

  await waitFor(async () => {
    const history = await jsonRequest(
      fixture,
      "/api/workflows/release-review/runs",
      workspaceA,
    );
    return history.body.runs[0]?.status === "cancelled";
  });

  const history = await jsonRequest(
    fixture,
    "/api/workflows/release-review/runs",
    workspaceA,
  );
  assert.equal(history.body.runs[0].status, "cancelled");
  assert.equal(history.body.runs[0].completedAt !== null, true);
});

test("operator metrics require an allowlisted admin and expose core series", async (t) => {
  const fixture = await createFixture(t, {
    env: {
      TANDEM_ADMIN_EMAILS: "owner-a@example.test",
    },
  });

  const ownerResponse = await fetch(`${fixture.baseUrl}/api/metrics`, {
    headers: workspaceHeaders(fixture, workspaceA),
  });
  assert.equal(ownerResponse.status, 200);
  const rendered = await ownerResponse.text();
  for (const metric of [
    "tandem_runtime_agent_workflows",
    "tandem_http_requests_total",
    "tandem_sse_streams_total",
  ]) {
    assert.match(rendered, new RegExp(metric));
  }

  const viewerResponse = await fetch(`${fixture.baseUrl}/api/metrics`, {
    headers: fixture.viewerHeaders,
  });
  assert.equal(viewerResponse.status, 403);
  assert.equal((await viewerResponse.json()).error.code, "forbidden");
});

test("provider network failures increment the provider error metric once", async (t) => {
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: {
      fetchImpl: async () => {
        throw new Error("provider host is unreachable");
      },
    },
  });
  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: "Report a provider failure.",
      attachments: [],
      history: [],
      knowledge: [],
      options: { agentMode: "solo", contextMode: "none" },
      settings: {
        memory: false,
        citations: false,
        requireApproval: true,
        allowNetwork: false,
      },
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  assert.equal(
    events.find((event) => event.event === "done")?.data.status,
    "failed",
  );
  assert.equal(fixture.api.metrics.snapshot().providerErrors, 1);
});

test("client cancellation aborts the provider without a provider error", async (t) => {
  let providerSignal;
  let providerStarted;
  let providerAborted;
  const started = new Promise((resolve) => {
    providerStarted = resolve;
  });
  const aborted = new Promise((resolve) => {
    providerAborted = resolve;
  });
  const fetchImpl = (_url, options) =>
    new Promise((_resolve, reject) => {
      providerSignal = options.signal;
      providerStarted();
      options.signal.addEventListener(
        "abort",
        () => {
          providerAborted();
          const error = new Error("Provider request cancelled.");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      TANDEM_MODEL_TIMEOUT_MS: "10000",
    },
    apiOptions: { fetchImpl },
  });
  const controller = new AbortController();
  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: "Cancel this provider request.",
      attachments: [],
      history: [],
      knowledge: [],
      options: { agentMode: "solo", contextMode: "none" },
      settings: {
        memory: false,
        citations: false,
        requireApproval: true,
        allowNetwork: false,
      },
    }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  await started;
  controller.abort();
  await aborted;
  await response.body?.cancel().catch(() => {});
  await waitFor(
    () => fixture.api.metrics.snapshot().sse.active.length === 0,
    5_000,
  );

  assert.equal(providerSignal.aborted, true);
  assert.equal(fixture.api.metrics.snapshot().providerErrors, 0);
  assert.equal(
    fixture.api.metrics
      .snapshot()
      .sse.totals.find((entry) => entry.key === "chat|cancelled")?.count,
    1,
  );
});
