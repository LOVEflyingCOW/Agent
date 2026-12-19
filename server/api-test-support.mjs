// The original inline test file was excluded from the server typecheck.
// @ts-nocheck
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

const workspaceA = "test-workspace-a";
const workspaceB = "test-workspace-b";


export async function createFixture(t, options = {}) {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "tandem-test-"));
  const repositoryRoot = path.join(temporaryRoot, "repository");
  const dataDirectory = path.join(temporaryRoot, "data");
  mkdirSync(repositoryRoot, { recursive: true });

  const fixture = {
    api: null,
    server: null,
    baseUrl: "",
    exampleFile: "",
    rootDirectory: repositoryRoot,
    async restart() {
      if (fixture.server?.listening) {
        await closeServer(fixture.server);
      }
      await fixture.api?.close();
      await start();
    },
  };

  t.after(async () => {
    if (fixture.server?.listening) {
      await closeServer(fixture.server);
    }
    await fixture.api?.close();
    rmSync(temporaryRoot, { recursive: true, force: true });
  });

  const start = async () => {
    for (const [relativePath, content] of Object.entries(
      options.staticFiles || {},
    )) {
      const outputPath = path.join(repositoryRoot, relativePath);
      mkdirSync(path.dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, content, "utf8");
    }

    fixture.api = createTandemApi({
      env: { TANDEM_FAST_TIMING: "1", ...(options.env || {}) },
      rootDirectory: repositoryRoot,
      repositoryRoot,
      dataDirectory,
      ...(options.apiOptions || {}),
    });
    fixture.server = fixture.api.app.listen(0, "127.0.0.1");
    await once(fixture.server, "listening");
    const address = fixture.server.address();
    assert.ok(address && typeof address === "object");
    fixture.baseUrl = `http://127.0.0.1:${address.port}`;
  };

  await start();

  const ownerA = await registerTestUser(fixture, {
    displayName: "Owner A",
    email: "owner-a@example.test",
  });
  const workspaceARecord = await createTestWorkspace(fixture, ownerA, {
    id: workspaceA,
    name: "Workspace A",
    state: workspaceState("Initial task"),
  });
  const workspaceARepository = path.join(
    dataDirectory,
    "repositories",
    workspaceARecord.repositoryKey,
  );
  fixture.exampleFile = path.join(workspaceARepository, "src", "example.ts");
  mkdirSync(path.dirname(fixture.exampleFile), { recursive: true });
  writeFileSync(fixture.exampleFile, "export const version = 1;\n", "utf8");
  writeFileSync(
    path.join(workspaceARepository, ".env.example"),
    "OPENAI_API_KEY=\n",
    "utf8",
  );
  writeFileSync(
    path.join(workspaceARepository, "package-lock.json"),
    "{}\n",
    "utf8",
  );

  const ownerB = await registerTestUser(fixture, {
    displayName: "Owner B",
    email: "owner-b@example.test",
  });
  await createTestWorkspace(fixture, ownerB, {
    id: workspaceB,
    name: "Workspace B",
    state: workspaceState("Owner B task"),
  });

  const viewer = await registerTestUser(fixture, {
    displayName: "Viewer C",
    email: "viewer-c@example.test",
  });
  const memberResponse = await fetch(
    `${fixture.baseUrl}/api/workspace/members`,
    {
      method: "POST",
      headers: {
        ...workspaceHeadersForClient(ownerA, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: viewer.user.email, role: "viewer" }),
    },
  );
  assert.equal(memberResponse.status, 201);

  fixture.ownerA = ownerA;
  fixture.ownerB = ownerB;
  fixture.viewer = viewer;
  fixture.viewerHeaders = workspaceHeadersForClient(viewer, workspaceA);
  fixture.clients = new Map([
    [workspaceA, ownerA],
    [workspaceB, ownerB],
  ]);

  return fixture;
}

export function workspaceHeaders(fixture, workspaceId) {
  const client = fixture.clients?.get(workspaceId);
  if (client) return workspaceHeadersForClient(client, workspaceId);
  return {
    ...fixture.ownerA.headers,
    "x-workspace-id": workspaceId,
  };
}

export function workspaceHeadersForClient(client, workspaceId) {
  return {
    ...client.headers,
    "x-workspace-id": workspaceId,
  };
}

export function sessionHeaders(fixture) {
  return { ...fixture.ownerA.headers };
}

export function workspaceState(title) {
  return {
    schemaVersion: 1,
    conversations: [
      {
        id: "conversation-1",
        title,
        projectId: "project-1",
        createdAt: "09:00",
        updatedAt: "09:00",
        messages: [],
        tasks: [],
      },
    ],
    activeConversationId: "conversation-1",
    agents: [],
    workflows: [],
    projects: [],
    library: [],
    settings: {
      memory: true,
      citations: true,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

export async function jsonRequest(fixture, route, workspaceId, options = {}) {
  const response = await fetch(`${fixture.baseUrl}${route}`, {
    method: options.method || "GET",
    headers: {
      ...workspaceHeaders(fixture, workspaceId),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  return {
    response,
    body: await response.json(),
  };
}

export async function workerRequest(fixture, token, options = {}) {
  assert.ok(options.route, "workerRequest requires a route");
  const response = await fetch(
    `${fixture.baseUrl}/api/worker${options.route}`,
    {
      method: options.method || "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    },
  );
  return {
    response,
    body: response.status === 204 ? null : await response.json(),
  };
}

export async function registerTestUser(fixture, input) {
  const response = await fetch(`${fixture.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...input,
      password: "correct horse battery staple",
    }),
  });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return {
    user: payload.user,
    ...authenticationHeaders(response),
  };
}

export async function loginTestUser(fixture, input) {
  const response = await fetch(`${fixture.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: input.email,
      password: input.password || "correct horse battery staple",
    }),
  });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  return {
    user: payload.user,
    ...authenticationHeaders(response),
  };
}

export async function createTestWorkspace(fixture, client, input) {
  const response = await fetch(`${fixture.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      ...client.headers,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return payload;
}

export function authenticationHeaders(response) {
  const setCookies = response.headers.getSetCookie();
  const sessionCookie = readSetCookie(setCookies, "tandem_session");
  const csrfCookie = readSetCookie(setCookies, "tandem_csrf");
  assert.ok(sessionCookie, "registration must issue a session cookie");
  assert.ok(csrfCookie, "registration must issue a CSRF cookie");
  return {
    headers: {
      Cookie: `tandem_session=${sessionCookie}`,
      "x-csrf-token": csrfCookie,
    },
  };
}

export function readSetCookie(setCookies, name) {
  const prefix = `${name}=`;
  const cookie = setCookies.find((value) => value.startsWith(prefix));
  if (!cookie) return "";
  return decodeURIComponent(cookie.slice(prefix.length).split(";", 1)[0]);
}

export async function waitFor(check, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition was not met within ${timeoutMs} ms.`);
}

export async function closeServer(server) {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections?.();
  await closed;
}

export function parseSse(raw) {
  return raw
    .trim()
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const event =
        lines
          .find((line) => line.startsWith("event:"))
          ?.slice(6)
          .trim() || "message";
      const rawData = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      return {
        event,
        data: rawData ? JSON.parse(rawData) : {},
      };
    })
    .filter((event) => Object.keys(event.data).length > 0);
}

export async function readSseTimeline(response) {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = "";
  let firstTokenAt = 0;
  let doneAt = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const lines = block.split("\n");
      const event =
        lines
          .find((line) => line.startsWith("event:"))
          ?.slice(6)
          .trim() || "message";
      const rawData = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (rawData) {
        const eventRecord = { event, data: JSON.parse(rawData) };
        events.push(eventRecord);
        if (event === "token" && !firstTokenAt) {
          firstTokenAt = performance.now();
        }
        if (event === "done") {
          doneAt = performance.now();
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
  reader.releaseLock();
  return { events, firstTokenAt, doneAt };
}

export function sseData(payload, newline = "\n") {
  return `data: ${JSON.stringify(payload)}${newline}${newline}`;
}

export let fragmentedResponseSequence = 0;

export function fragmentedEventStreamResponse(text) {
  const bytes = new TextEncoder().encode(text);
  const cuts = new Set();
  const utf8Split = bytes.findIndex(
    (byte, index) => byte === 0xc3 && bytes[index + 1] === 0xa9,
  );
  if (utf8Split > 0) cuts.add(utf8Split + 1);
  for (let index = 2; index < bytes.length; index += 5) {
    cuts.add(index);
  }
  const orderedCuts = [...cuts]
    .filter((index) => index > 0 && index < bytes.length)
    .sort((left, right) => left - right);
  const chunks = [];
  let start = 0;
  for (const end of orderedCuts) {
    chunks.push(bytes.slice(start, end));
    start = end;
  }
  if (start < bytes.length) chunks.push(bytes.slice(start));

  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "X-Test-Stream": String((fragmentedResponseSequence += 1)),
      },
    },
  );
}

export function delayedSseResponse(chunks, delayMs) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (let index = 0; index < chunks.length; index += 1) {
          controller.enqueue(encoder.encode(chunks[index]));
          if (index === 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    },
  );
}

export function completionResponse(message, finishReason = "stop") {
  return new Response(
    JSON.stringify({
      choices: [{ message, finish_reason: finishReason }],
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

export function liveProviderEnvironment() {
  return {
    TANDEM_MODEL_PROVIDER: "compatible",
    TANDEM_MODEL: "test-team-model",
    TANDEM_MODEL_BASE_URL: "http://127.0.0.1:9000/v1",
  };
}

export function teamChatPayload() {
  return {
    conversationId: "conversation-1",
    message:
      "Inspect the repository and recommend the next implementation step.",
    attachments: [],
    history: [],
    knowledge: [],
    options: { agentMode: "team", contextMode: "workspace" },
    settings: {
      memory: false,
      citations: false,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

export function dagTaskGraph() {
  return {
    key: "dynamic",
    name: "DAG HTTP coverage",
    maxConcurrency: 2,
    nodes: [
      {
        key: "research",
        role: "researcher",
        title: "Research the request",
        dependsOn: [],
        maxAttempts: 1,
      },
      {
        key: "synthesize",
        role: "synthesizer",
        title: "Synthesize the result",
        dependsOn: ["research"],
        maxAttempts: 1,
      },
    ],
    edges: [{ from: "research", to: "synthesize" }],
  };
}

export function dagChat(fixture, taskGraph) {
  return fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...teamChatPayload(),
      message: "Run the supplied DAG through the public chat endpoint.",
      options: {
        agentMode: "dag",
        contextMode: "workspace",
        taskGraph,
      },
    }),
  });
}

export function teamChat(fixture) {
  return fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(teamChatPayload()),
  });
}

export function modelRequestRole(body) {
  const system = body.messages.find((message) => message.role === "system");
  const content = typeof system?.content === "string" ? system.content : "";
  for (const role of ["researcher", "coder", "reviewer", "synthesizer"]) {
    if (content.includes(`${role} specialist`)) return role;
  }
  return "unknown";
}

export function hasToolResult(body) {
  return body.messages.some((message) => message.role === "tool");
}

export function processIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}
