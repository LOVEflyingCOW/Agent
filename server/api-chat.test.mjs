import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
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
import { attachmentsFromPersistedMetadata } from "./attachment-parser.mjs";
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
const validPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";


test("chat requires a workspace identity and streams retrieved knowledge", async (t) => {
  const fixture = await createFixture(t);
  const payload = {
    message: "Build a TypeScript component from the activation research.",
    attachments: [],
    history: [],
    knowledge: [
      {
        itemId: "research-1",
        name: "Activation research synthesis",
        chunkIndex: 0,
        score: 3,
        snippet: "Replace the checklist with a guided first-value path.",
        indexedAt: new Date().toISOString(),
      },
    ],
    options: { agentMode: "team", contextMode: "knowledge" },
    settings: {
      memory: true,
      citations: true,
      requireApproval: true,
      allowNetwork: false,
    },
  };

  const missingWorkspace = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...sessionHeaders(fixture),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  assert.equal(missingWorkspace.status, 400);

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200);

  const events = parseSse(await response.text());
  assert.equal(
    events.find((event) => event.event === "meta")?.data.mode,
    "demo",
  );
  const done = events.find((event) => event.event === "done")?.data;
  assert.equal(done?.executionReceipt?.status, "answer_only");
  assert.equal(events.some((event) => event.event === "artifact"), false);
  assert.ok(events.some((event) => event.event === "done"));

  const answer = events
    .filter((event) => event.event === "token")
    .map((event) => event.data.text)
    .join("");
  assert.match(answer, /Activation research synthesis/);
});

test("live chat applies a provider deadline and returns a correlated error", async (t) => {
  let providerSignal;
  const fetchImpl = (_url, options) =>
    new Promise((_resolve, reject) => {
      providerSignal = options.signal;
      options.signal.addEventListener(
        "abort",
        () => {
          const error = new Error("Provider call aborted.");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  const fixture = await createFixture(t, {
    env: {
      OPENAI_API_KEY: "test-key",
      TANDEM_MODEL_TIMEOUT_MS: "25",
    },
    apiOptions: { fetchImpl },
  });
  const requestId = "timeout-request-1234";
  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
      "x-request-id": requestId,
    },
    body: JSON.stringify({
      message: "Generate a release plan.",
      attachments: [],
      history: [],
      options: { agentMode: "solo", contextMode: "workspace" },
      settings: { memory: false, citations: false, allowNetwork: false },
    }),
  });

  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const errorEvent = events.find((event) => event.event === "error");
  assert.ok(errorEvent);
  assert.match(errorEvent.data.message, /did not respond within 25 ms/);
  assert.equal(errorEvent.data.requestId, requestId);
  assert.equal(providerSignal.aborted, true);
  assert.equal(
    events.find((event) => event.event === "meta")?.data.requestId,
    requestId,
  );
});

test("Ollama tool-shaped JSON executes a repository tool and persists its trace", async (t) => {
  let completionRound = 0;
  const completions = [
    completionResponse(
      {
        role: "assistant",
        content: '{"name":"repository_tree","arguments":{}}',
      },
      "tool_calls",
    ),
    completionResponse({
      role: "assistant",
      content: "Repository inspected successfully.",
    }),
  ];
  const fetchImpl = async () =>
    completions[Math.min(completionRound++, completions.length - 1)];
  const fixture = await createFixture(t, {
    env: {
      TANDEM_MODEL_PROVIDER: "ollama",
      TANDEM_MODEL: "qwen2.5-coder:3b",
      TANDEM_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
    },
    apiOptions: { fetchImpl },
  });

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: "Inspect this repository before answering.",
      attachments: [],
      history: [],
      options: { agentMode: "solo", contextMode: "workspace" },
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
  const meta = events.find((event) => event.event === "meta")?.data;
  const toolStart = events.find((event) => event.event === "tool_start")?.data;
  const toolEnd = events.find((event) => event.event === "tool_end")?.data;
  const done = events.find((event) => event.event === "done")?.data;
  assert.equal(meta?.provider, "ollama");
  assert.equal(toolStart?.name, "repository_tree");
  assert.equal(toolEnd?.status, "completed");
  assert.equal(done?.toolCallCount, 1);
  assert.equal(typeof meta?.runId, "string");
  assert.equal(completionRound, 2);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  assert.equal(persisted.response.status, 200);
  assert.equal(persisted.body.status, "completed");
  assert.equal(persisted.body.toolCallCount, 1);
  assert.equal(persisted.body.traces.length, 1);
  assert.equal(persisted.body.traces[0].name, "repository_tree");
  assert.equal(persisted.body.traces[0].status, "completed");
});

test("provider prose cannot turn an unanswered build request into a false success", async (t) => {
  let providerCalls = 0;
  const fetchImpl = async () => {
    providerCalls += 1;
    return delayedSseResponse(
      [
        sseData({
          choices: [
            {
              delta: {
                content:
                  "The Snake game was created successfully and the files are ready.",
              },
            },
          ],
        }),
        sseData({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ],
      0,
    );
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const proposedFile = path.join(
    path.dirname(fixture.exampleFile),
    "..",
    "snake",
    "index.html",
  );

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      conversationId: "false-success",
      message: "Create a complete Snake game.",
      attachments: [],
      history: [],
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
  const done = events.find((event) => event.event === "done")?.data;
  assert.equal(providerCalls, 1);
  assert.equal(done?.executionReceipt?.status, "answer_only");
  assert.equal(done?.executionReceipt?.filesChanged, 0);
  assert.equal(done?.executionReceipt?.proposalCount, 0);
  assert.equal(events.some((event) => event.event === "artifact"), false);
  assert.equal(existsSync(proposedFile), false);
});

test("a raster image is rejected before side effects when the effective model has no vision support", async (t) => {
  let providerCalls = 0;
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: {
      fetchImpl: async () => {
        providerCalls += 1;
        throw new Error("Provider must not run for an incompatible image.");
      },
    },
  });
  const beforeConversations = fixture.api.workspaceStore.listConversations(
    workspaceA,
  );
  const beforeRuns = fixture.api.workspaceStore.listAgentRuns(workspaceA);

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      conversationId: "vision-rejected",
      message: "Tell me what this image contains.",
      attachments: [
        {
          id: "valid-png",
          name: "pixel.png",
          type: "image/png",
          size: 68,
          dataUrl: `data:image/png;base64,${validPngBase64}`,
        },
      ],
      history: [],
      options: { agentMode: "solo", contextMode: "none" },
      settings: { memory: false, citations: false, allowNetwork: false },
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 415);
  assert.equal(body.error.code, "vision_model_required");
  assert.equal(body.error.details.provider, "compatible");
  assert.equal(body.error.details.model, "test-team-model");
  assert.equal(body.error.details.imageCount, 1);
  assert.equal(providerCalls, 0);
  assert.equal(
    fixture.api.workspaceStore.listConversations(workspaceA).length,
    beforeConversations.length,
  );
  assert.equal(
    fixture.api.workspaceStore.listAgentRuns(workspaceA).length,
    beforeRuns.length,
  );
});

test("spoofed raster uploads never reach the provider as images or extracted text", async (t) => {
  const secret = "THIS PLAINTEXT MUST NOT BE TREATED AS IMAGE DATA";
  let providerBody = null;
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: {
      fetchImpl: async (_url, options) => {
        providerBody = JSON.parse(options.body);
        return delayedSseResponse(
          [
            sseData({
              choices: [
                {
                  delta: {
                    content:
                      "The upload could not be verified as a supported image.",
                  },
                },
              ],
            }),
            sseData({ choices: [{ delta: {}, finish_reason: "stop" }] }),
            "data: [DONE]\n\n",
          ],
          0,
        );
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
      conversationId: "spoofed-image",
      message: "Review the attached image.",
      attachments: [
        {
          id: "spoofed-png",
          name: "fake.png",
          type: "image/png",
          size: secret.length,
          dataUrl: `data:image/png;base64,${Buffer.from(secret).toString("base64")}`,
        },
      ],
      history: [],
      options: { agentMode: "solo", contextMode: "none" },
      settings: { memory: false, citations: false, allowNetwork: false },
    }),
  });

  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  assert.ok(providerBody);
  assert.equal(JSON.stringify(providerBody).includes(secret), false);
  assert.equal(JSON.stringify(providerBody).includes('"image_url"'), false);
  assert.equal(
    events.find((event) => event.event === "done")?.data.executionReceipt
      .status,
    "answer_only",
  );
});

test("attachment-only vision requests persist privacy-safe image metadata", async (t) => {
  let providerBody = null;
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      TANDEM_MODEL_VISION: "true",
    },
    apiOptions: {
      fetchImpl: async (_url, options) => {
        providerBody = JSON.parse(options.body);
        return delayedSseResponse(
          [
            sseData({
              choices: [
                {
                  delta: {
                    content: "The image contains a single transparent pixel.",
                  },
                },
              ],
            }),
            sseData({ choices: [{ delta: {}, finish_reason: "stop" }] }),
            "data: [DONE]\n\n",
          ],
          0,
        );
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
      conversationId: "vision-accepted",
      message: "",
      attachments: [
        {
          id: "valid-png",
          name: "pixel.png",
          type: "application/octet-stream",
          size: 68,
          dataUrl: `data:application/octet-stream;base64,${validPngBase64}`,
        },
      ],
      history: [],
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
    "completed",
  );
  const serializedProviderRequest = JSON.stringify(providerBody);
  assert.match(serializedProviderRequest, /"type":"image_url"/);
  assert.match(serializedProviderRequest, /data:image\/png;base64,/);

  const conversation = fixture.api.workspaceStore.listConversationMessages(
    workspaceA,
    "vision-accepted",
  ).messages.find((message) => message.role === "user");
  assert.ok(conversation);
  assert.equal(conversation.attachments.length, 1);
  const persisted = conversation.attachments[0];
  assert.equal(persisted.detectedType, "image/png");
  assert.equal(persisted.kind, "image");
  assert.equal(persisted.status, "ready-for-vision");
  assert.equal(persisted.preview, null);
  assert.equal("dataUrl" in persisted, false);
  assert.equal(JSON.stringify(persisted).includes(validPngBase64), false);

  const resumed = attachmentsFromPersistedMetadata(conversation.attachments);
  assert.equal(resumed[0].dataUrl, null);
  assert.equal(resumed[0].parse.status, "unavailable-on-resume");
  assert.equal(resumed[0].parse.omitted, true);
});
