import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkflowEventHub } from "./distributed/event-hub.mjs";
import { createDistributedHttpApp } from "./distributed/http-api.mjs";
import { RuntimeMetrics } from "./distributed/metrics.mjs";
import { SqliteWorkflowStore } from "./distributed/sqlite-workflow-store.mjs";
import { createWorkerMetricsServer } from "./distributed/worker-metrics.mjs";

test("workflow creation validates input and fences idempotency by request", async (t) => {
  const fixture = await createHttpFixture(t);
  const token = fixture.tokens.alpha;

  const invalid = await jsonRequest(fixture.url, "/api/workflows", {
    method: "POST",
    token,
    body: { taskGraph: { name: "Invalid graph", nodes: [] } },
  });
  assert.equal(invalid.status, 400);
  assert.ok(Array.isArray(invalid.body.details?.fields));
  assert.ok(invalid.body.details.fields.length > 0);

  const body = workflowBody("idempotent");
  const first = await jsonRequest(fixture.url, "/api/workflows", {
    method: "POST",
    token,
    idempotencyKey: "create-idempotent-workflow",
    body,
  });
  assert.equal(first.status, 202);
  assert.equal(first.body.replayed, false);

  const replay = await jsonRequest(fixture.url, "/api/workflows", {
    method: "POST",
    token,
    idempotencyKey: "create-idempotent-workflow",
    body,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.workflow.id, first.body.workflow.id);

  const conflict = await jsonRequest(fixture.url, "/api/workflows", {
    method: "POST",
    token,
    idempotencyKey: "create-idempotent-workflow",
    body: workflowBody("different"),
  });
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error, /different request/i);
});

test("HTTP accepts the smoke-shaped multi-task fanout within graph limits", async (t) => {
  const fixture = await createHttpFixture(t);
  const graph = fanoutWorkflowBody(19);

  const response = await jsonRequest(fixture.url, "/api/workflows", {
    method: "POST",
    token: fixture.tokens.alpha,
    idempotencyKey: "create-smoke-shaped-fanout",
    body: { taskGraph: graph },
  });

  assert.equal(response.status, 202, response.text);
  assert.equal(response.body.workflow.tasks.length, 19);
  assert.equal(response.body.workflow.maxConcurrency, 8);
  assert.equal(
    response.body.workflow.tasks[18].input.ordinal,
    19,
  );
});

test("workspace tokens are bound to their workspace", async (t) => {
  const fixture = await createHttpFixture(t);

  const crossWorkspace = await jsonRequest(
    fixture.url,
    "/api/workflows",
    {
      method: "POST",
      token: fixture.tokens.alpha,
      workspaceId: fixture.betaId,
      body: workflowBody("cross-workspace"),
    },
  );
  assert.equal(crossWorkspace.status, 403);

  const ownWorkspace = await jsonRequest(
    fixture.url,
    "/api/workflows",
    {
      method: "POST",
      token: fixture.tokens.alpha,
      workspaceId: fixture.alphaId,
      body: workflowBody("own-workspace"),
    },
  );
  assert.equal(ownWorkspace.status, 202);
  assert.equal(
    ownWorkspace.body.workflow.workspaceId,
    fixture.alphaId,
  );
});

test("workspace-scoped rate limits do not consume another workspace", async (t) => {
  const fixture = await createHttpFixture(t, {
    rateLimits: {
      reads: { limit: 1, windowMs: 60_000 },
      writes: { limit: 10, windowMs: 60_000 },
      streams: { limit: 10, windowMs: 60_000 },
    },
  });

  const alphaFirst = await jsonRequest(fixture.url, "/api/workflows", {
    token: fixture.tokens.alpha,
  });
  assert.equal(alphaFirst.status, 200);
  assert.equal(alphaFirst.headers.get("ratelimit-remaining"), "0");

  const alphaSecond = await jsonRequest(fixture.url, "/api/workflows", {
    token: fixture.tokens.alpha,
  });
  assert.equal(alphaSecond.status, 429);
  assert.ok(Number(alphaSecond.headers.get("retry-after")) >= 1);

  const betaFirst = await jsonRequest(fixture.url, "/api/workflows", {
    token: fixture.tokens.beta,
  });
  assert.equal(betaFirst.status, 200);
  assert.equal(betaFirst.headers.get("ratelimit-remaining"), "0");
});

test("API and worker metrics require their own bearer tokens", async (t) => {
  const fixture = await createHttpFixture(t);
  const missingApiToken = await request(fixture.url, "/metrics");
  assert.equal(missingApiToken.status, 401);

  const apiMetrics = await request(fixture.url, "/metrics", {
    token: fixture.metricsToken,
  });
  assert.equal(apiMetrics.status, 200);
  assert.match(apiMetrics.text, /tandem_uptime_seconds/);

  const workerMetrics = new RuntimeMetrics({
    service: "tandem-worker-test",
    instanceId: "worker-test",
  });
  workerMetrics.increment("tandem_worker_poll_total");
  const workerServer = createWorkerMetricsServer({
    metrics: workerMetrics,
    token: fixture.metricsToken,
  });
  const workerUrl = await listenServer(t, workerServer);

  const missingWorkerToken = await request(workerUrl, "/metrics");
  assert.equal(missingWorkerToken.status, 401);
  const workerResponse = await request(workerUrl, "/metrics", {
    token: fixture.metricsToken,
  });
  assert.equal(workerResponse.status, 200);
  assert.match(workerResponse.text, /tandem_worker_poll_total/);
});

test("unexpected server errors are sanitized", async (t) => {
  const fixture = await createHttpFixture(t);
  fixture.store.listWorkflows = async () => {
    throw new Error("database password leaked in internal failure");
  };

  const response = await jsonRequest(fixture.url, "/api/workflows", {
    token: fixture.tokens.alpha,
  });
  assert.equal(response.status, 500);
  assert.equal(response.body.error, "Internal server error.");
  assert.equal(
    JSON.stringify(response.body).includes("database password"),
    false,
  );
  assert.ok(response.body.requestId);
});

test("cancel and resume reject non-contract request bodies", async (t) => {
  const fixture = await createHttpFixture(t);
  const cancel = await jsonRequest(
    fixture.url,
    "/api/workflows/not-a-real-workflow/cancel",
    {
      method: "POST",
      token: fixture.tokens.alpha,
      body: { unexpected: true },
    },
  );
  assert.equal(cancel.status, 400);

  const resume = await jsonRequest(
    fixture.url,
    "/api/workflows/not-a-real-workflow/resume",
    {
      method: "POST",
      token: fixture.tokens.alpha,
      body: { unexpected: true },
    },
  );
  assert.equal(resume.status, 400);
});

test("SSE streams deliver complete frames, replay, admit, and clean up", async (t) => {
  const fixture = await createHttpFixture(t, { maxStreams: 1 });
  const workflow = await fixture.store.createWorkflow(
    fixture.alphaId,
    workflowBody("stream").taskGraph,
  );
  await fixture.store.appendEvent(fixture.alphaId, workflow.id, {
    type: "workflow.progress",
    payload: { step: 1 },
  });
  await fixture.store.appendEvent(fixture.alphaId, workflow.id, {
    type: "workflow.progress",
    payload: { step: 2 },
  });

  const complete = await openAndReadEvents(
    fixture,
    workflow.id,
    0,
    3,
  );
  assert.deepEqual(
    complete.map((event) => event.sequence),
    [1, 2, 3],
  );
  assert.ok(
    complete
      .slice(1)
      .every((event) => event.type === "workflow.progress"),
  );

  const replay = await openAndReadEvents(
    fixture,
    workflow.id,
    2,
    1,
  );
  assert.deepEqual(
    replay.map((event) => event.sequence),
    [3],
  );

  let releaseCount = 0;
  const releaseLease = fixture.store.releaseStreamLease.bind(
    fixture.store,
  );
  fixture.store.releaseStreamLease = async (...args) => {
    releaseCount += 1;
    return releaseLease(...args);
  };

  const controller = new AbortController();
  const first = await fetch(
    `${fixture.url}/api/workflows/${workflow.id}/stream`,
    {
      headers: authHeaders(fixture.tokens.alpha),
      signal: controller.signal,
    },
  );
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "text/event-stream; charset=utf-8");

  await waitFor(() => fixture.store.streamLeases.size === 1);
  const second = await jsonRequest(
    fixture.url,
    `/api/workflows/${workflow.id}/stream`,
    { token: fixture.tokens.alpha },
  );
  assert.equal(second.status, 429);
  assert.match(second.body.error, /stream admission limit/i);

  controller.abort();
  await waitFor(
    () => fixture.store.streamLeases.size === 0 && releaseCount === 1,
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(releaseCount, 1);
});

async function createHttpFixture(t, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-http-"));
  const store = new SqliteWorkflowStore(path.join(root, "tandem.sqlite"));
  const alphaId = `ws-alpha-${randomUUID()}`;
  const betaId = `ws-beta-${randomUUID()}`;
  const tokens = {
    alpha: randomBytes(32).toString("base64url"),
    beta: randomBytes(32).toString("base64url"),
  };
  await store.createWorkspace({ id: alphaId, name: "Alpha" });
  await store.createWorkspace({ id: betaId, name: "Beta" });

  const metrics = new RuntimeMetrics({
    service: "tandem-api-test",
    instanceId: "api-test",
  });
  const eventHub = new WorkflowEventHub({
    store,
    metrics,
    pollIntervalMs: 25,
    batchSize: 100,
    logger: { error() {} },
  });
  const metricsToken = secret("metrics");
  const app = createDistributedHttpApp({
    store,
    eventHub,
    metrics,
    internalToken: secret("internal"),
    metricsToken,
    workspaceTokens: {
      [alphaId]: tokens.alpha,
      [betaId]: tokens.beta,
    },
    maxStreams: options.maxStreams ?? 20,
    rateLimits: options.rateLimits,
    logger: { error() {} },
  });
  const url = await listenServer(t, app);
  eventHub.start();
  t.after(async () => {
    await eventHub.stop();
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    store,
    eventHub,
    metrics,
    metricsToken,
    url,
    alphaId,
    betaId,
    tokens,
  };
}

async function listenServer(t, handler) {
  const server = handler.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  const port =
    typeof address === "object" && address ? address.port : null;
  if (!port) throw new Error("The test server did not bind a port.");
  return `http://127.0.0.1:${port}`;
}

async function jsonRequest(url, pathname, options = {}) {
  const response = await request(url, pathname, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.idempotencyKey
        ? { "idempotency-key": options.idempotencyKey }
        : {}),
      ...(options.workspaceId
        ? { "x-workspace-id": options.workspaceId }
        : {}),
    },
    body:
      options.body === undefined
        ? undefined
        : JSON.stringify(options.body),
  });
  let body = {};
  if (response.text) {
    try {
      body = JSON.parse(response.text);
    } catch {
      body = { raw: response.text };
    }
  }
  return { ...response, body };
}

async function request(url, pathname, options = {}) {
  const response = await fetch(`${url}${pathname}`, {
    method: options.method,
    headers: {
      ...(options.token
        ? { authorization: `Bearer ${options.token}` }
        : {}),
      ...(options.headers || {}),
    },
    body: options.body,
  });
  return {
    status: response.status,
    headers: response.headers,
    text: await response.text(),
  };
}

async function openAndReadEvents(fixture, workflowId, after, count) {
  const controller = new AbortController();
  const response = await fetch(
    `${fixture.url}/api/workflows/${workflowId}/stream?after=${after}`,
    {
      headers: authHeaders(fixture.tokens.alpha),
      signal: controller.signal,
    },
  );
  assert.equal(response.status, 200);
  try {
    return await readEventFrames(response, count);
  } finally {
    controller.abort();
    await waitFor(() => fixture.store.streamLeases.size === 0);
  }
}

async function readEventFrames(response, count) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = "";
  const deadline = Date.now() + 5_000;
  while (events.length < count && Date.now() < deadline) {
    const result = await Promise.race([
      reader.read(),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Timed out waiting for an SSE event.")),
          5_000,
        ).unref?.(),
      ),
    ]);
    if (result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6))
        .join("\n");
      if (data) events.push(JSON.parse(data));
    }
  }
  await reader.cancel();
  if (events.length !== count) {
    throw new Error(`Expected ${count} SSE events but received ${events.length}.`);
  }
  return events;
}

function authHeaders(token) {
  return { authorization: `Bearer ${token}` };
}

function workflowBody(label) {
  return {
    taskGraph: {
      key: `${label}-${randomUUID()}`,
      name: `${label} workflow`,
      nodes: [
        {
          key: "plan",
          role: "researcher",
          title: "Plan the work",
        },
      ],
    },
  };
}

function fanoutWorkflowBody(taskCount) {
  return {
    key: `fanout-${randomUUID()}`,
    name: "Distributed multi-worker fanout",
    maxConcurrency: 8,
    nodes: Array.from({ length: taskCount }, (_, index) => ({
      key: `fanout-${index + 1}`,
      role: index % 2 === 0 ? "researcher" : "coder",
      title: `Fanout task ${index + 1}`,
      maxAttempts: 1,
      input: {
        type: "deterministic",
        delayMs: 500,
        ordinal: index + 1,
      },
    })),
  };
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for a test condition.");
}

function secret(label) {
  return `${label}-${randomBytes(32).toString("base64url")}`;
}
