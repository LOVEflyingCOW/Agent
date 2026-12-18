import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { TASK_GRAPH_LIMITS } from "../server/task-graph.mjs";

const envPath = path.resolve(process.cwd(), ".env");
if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

const baseUrl = trimUrl(
  process.env.TANDEM_DISTRIBUTED_BASE_URL || "http://127.0.0.1:18787",
);
const publicToken =
  process.env.TANDEM_DISTRIBUTED_PUBLIC_TOKEN ||
  "dev-public-token-change-before-exposing-0000000000";
const workspaceId =
  process.env.TANDEM_BOOTSTRAP_WORKSPACE_ID || "ws-distributed-demo";
const sandboxImage =
  process.env.TANDEM_SMOKE_SANDBOX_IMAGE ||
  "node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";
const skipSandbox = process.env.TANDEM_SMOKE_SKIP_SANDBOX === "1";
const taskCount = clampInteger(process.env.TANDEM_SMOKE_TASKS, 4, 32, 18);
const timeoutMs = clampInteger(
  process.env.TANDEM_SMOKE_TIMEOUT_MS,
  10_000,
  300_000,
  120_000,
);
const evidence = {
  status: "running",
  baseUrl,
  workspaceId,
  sandbox: !skipSandbox,
  startedAt: new Date().toISOString(),
};

try {
  await waitFor(async () => {
    const response = await request("/readyz", { authenticated: false });
    return response.ok;
  }, "distributed API readiness", timeoutMs);

  const fanoutResult = await runFanoutWorkflow();
  const cancellationResult = await runCancellationWorkflow();
  const deadLetterResult = await runDeadLetterWorkflow();

  Object.assign(evidence, {
    status: "passed",
    completedAt: new Date().toISOString(),
    fanout: fanoutResult,
    cancellation: cancellationResult,
    deadLetter: deadLetterResult,
  });
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  Object.assign(evidence, {
    status: "failed",
    completedAt: new Date().toISOString(),
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  console.error(JSON.stringify(evidence, null, 2));
  process.exitCode = 1;
}

async function runFanoutWorkflow() {
  const nodes = Array.from({ length: taskCount }, (_, index) => ({
    key: `fanout-${index + 1}`,
    role: index % 2 === 0 ? "researcher" : "coder",
    title: `Fanout task ${index + 1}`,
    maxAttempts: 1,
    input: {
      type: "deterministic",
      delayMs: 500,
      ordinal: index + 1,
    },
  }));
  if (!skipSandbox) {
    nodes.push({
      key: "sandbox-probe",
      role: "coder",
      title: "Named-volume sandbox probe",
      maxAttempts: 1,
      timeoutMs: 60_000,
      input: {
        type: "sandbox",
        imageDigest: sandboxImage,
        command: [
          "node",
          "-e",
          "require('node:fs').writeFileSync('/workspace/smoke.txt', 'sandbox-smoke-ok'); process.stdout.write('sandbox-smoke-ok')",
        ],
        timeoutMs: 45_000,
        memory: "128m",
        cpus: 0.5,
        pidsLimit: 32,
      },
    });
  }

  const created = await createWorkflow({
    key: `smoke-fanout-${randomUUID()}`,
    name: "Distributed multi-worker fanout",
    maxConcurrency: Math.min(TASK_GRAPH_LIMITS.maxConcurrency, nodes.length),
    nodes,
  });
  const workflowId = created.workflow.id;
  const ssePromise = collectSseUntilTerminal(workflowId);
  const workflow = await waitForWorkflowStatus(
    workflowId,
    "completed",
    "fanout completion",
    timeoutMs,
  );
  const events = await listEvents(workflowId);
  const sseEvents = await ssePromise;

  assertGapless(events, "fanout");
  assertGapless(sseEvents, "fanout SSE");
  assert.deepEqual(
    sseEvents.map((event) => event.sequence),
    events
      .filter((event) => event.sequence <= sseEvents.at(-1).sequence)
      .map((event) => event.sequence),
    "SSE must replay the same ordered events as the REST cursor",
  );

  const started = events.filter((event) => event.type === "task.started");
  const completed = events.filter((event) => event.type === "task.completed");
  const workerIds = new Set(started.map((event) => event.payload.workerId));
  assert.ok(
    workerIds.size >= 2,
    `expected at least two workers; observed ${[...workerIds].join(", ")}`,
  );
  assert.equal(started.length, nodes.length);
  assert.equal(completed.length, nodes.length);
  assert.equal(
    new Set(completed.map((event) => event.payload.taskId)).size,
    nodes.length,
    "each task must complete exactly once",
  );

  const sandboxTask = workflow.tasks.find(
    (task) => task.key === "sandbox-probe",
  );
  if (!skipSandbox) {
    assert.equal(sandboxTask?.status, "completed");
    assert.equal(sandboxTask?.output?.type, "sandbox");
    assert.equal(sandboxTask?.output?.job?.status, "completed");
    assert.equal(
      sandboxTask?.output?.job?.result?.stdout,
      "sandbox-smoke-ok",
    );
    assert.equal(sandboxTask?.output?.job?.cleanup?.confirmed, true);
  }

  const cursor = events[Math.max(0, Math.floor(events.length / 2) - 1)].sequence;
  const replay = await listEvents(workflowId, cursor);
  assert.deepEqual(
    replay,
    events.filter((event) => event.sequence > cursor),
    "incremental event replay must match the full ordered event history",
  );

  return {
    workflowId,
    tasks: nodes.length,
    workers: [...workerIds],
    events: events.length,
    sseEvents: sseEvents.length,
    replayAfter: cursor,
    sandboxCleanupConfirmed: skipSandbox
      ? null
      : sandboxTask.output.job.cleanup.confirmed,
  };
}

async function runCancellationWorkflow() {
  const created = await createWorkflow({
    key: `smoke-cancel-${randomUUID()}`,
    name: "Distributed cancellation probe",
    maxConcurrency: 1,
    nodes: [
      {
        key: "cancellable",
        role: "researcher",
        title: "Cancellable long task",
        maxAttempts: 1,
        input: { type: "deterministic", delayMs: 30_000 },
      },
    ],
  });
  const workflowId = created.workflow.id;
  await waitFor(async () => {
    const events = await listEvents(workflowId);
    return events.some((event) => event.type === "task.started");
  }, "cancellable task claim", timeoutMs);
  const cancelled = await request(`/api/workflows/${workflowId}/cancel`, {
    method: "POST",
    body: { reason: "distributed smoke cancellation" },
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.workflow.status, "cancelled");
  const events = await listEvents(workflowId);
  assertGapless(events, "cancellation");
  assert.ok(events.some((event) => event.type === "workflow.cancelled"));
  return {
    workflowId,
    status: cancelled.body.workflow.status,
    events: events.length,
  };
}

async function runDeadLetterWorkflow() {
  const created = await createWorkflow({
    key: `smoke-dead-letter-${randomUUID()}`,
    name: "Distributed dead-letter probe",
    maxConcurrency: 1,
    nodes: [
      {
        key: "exhausted",
        role: "reviewer",
        title: "Deterministic failure",
        maxAttempts: 1,
        retryDelayMs: 0,
        input: { type: "unsupported-smoke-task" },
      },
    ],
  });
  const workflowId = created.workflow.id;
  await waitForWorkflowStatus(
    workflowId,
    "failed",
    "dead-letter workflow failure",
    timeoutMs,
  );
  const events = await listEvents(workflowId);
  assertGapless(events, "dead-letter");
  assert.ok(events.some((event) => event.type === "task.failed"));
  const deadLetters = await waitFor(async () => {
    const response = await request("/api/dead-letters?limit=500");
    return response.body.deadLetters.find(
      (deadLetter) => deadLetter.workflowId === workflowId,
    );
  }, "dead-letter persistence", timeoutMs);
  return {
    workflowId,
    deadLetterId: deadLetters.id,
    failureReason: deadLetters.failureReason,
    events: events.length,
  };
}

async function createWorkflow(graph) {
  const response = await request("/api/workflows", {
    method: "POST",
    headers: { "Idempotency-Key": `smoke:${randomUUID()}` },
    body: { taskGraph: graph },
  });
  assert.equal(response.status, 202, response.text);
  return response.body;
}

async function waitForWorkflowStatus(
  workflowId,
  expectedStatus,
  label,
  maximumMs,
) {
  let latest = null;
  await waitFor(async () => {
    const response = await request(`/api/workflows/${workflowId}`);
    latest = response.body.workflow;
    if (latest.status === expectedStatus) return true;
    if (
      !["running", "cancelling"].includes(latest.status) &&
      latest.status !== expectedStatus
    ) {
      throw new Error(
        `${label} ended as ${latest.status}: ${latest.error || "no error"}`,
      );
    }
    return false;
  }, label, maximumMs);
  return latest;
}

async function listEvents(workflowId, after = 0) {
  const response = await request(
    `/api/workflows/${workflowId}/events?after=${after}&limit=500`,
  );
  assert.equal(response.status, 200, response.text);
  return response.body.events;
}

async function collectSseUntilTerminal(workflowId) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("SSE smoke timeout.")),
    timeoutMs,
  );
  const events = [];
  try {
    const response = await fetch(
      `${baseUrl}/api/workflows/${workflowId}/stream?after=0`,
      {
        headers: authHeaders(),
        signal: controller.signal,
      },
    );
    if (!response.ok || !response.body) {
      throw new Error(`SSE stream failed with HTTP ${response.status}.`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let terminal = false;
    while (!terminal) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = parseSseBlock(block);
        if (event) {
          events.push(event);
          terminal = [
            "workflow.completed",
            "workflow.failed",
            "workflow.cancelled",
          ].includes(event.type);
          if (terminal) {
            controller.abort(new Error("SSE terminal event observed."));
            break;
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    await reader.cancel().catch(() => {});
  } catch (error) {
    if (!events.some((event) => event.type.startsWith("workflow."))) {
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
  return events;
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  const eventName =
    lines.find((line) => line.startsWith("event:"))?.slice(6).trim() || "";
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (eventName !== "workflow_event" || !data) return null;
  return JSON.parse(data);
}

async function request(
  pathname,
  { method = "GET", body, headers = {}, authenticated = true } = {},
) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(authenticated ? authHeaders() : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return {
    ok: response.ok,
    status: response.status,
    body: parsed,
    text,
  };
}

function authHeaders() {
  return {
    Authorization: `Bearer ${publicToken}`,
    "x-workspace-id": workspaceId,
  };
}

async function waitFor(operation, label, maximumMs) {
  const deadline = Date.now() + maximumMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const result = await operation();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  const suffix = lastError ? `: ${lastError.message}` : "";
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

function assertGapless(events, label) {
  assert.ok(events.length > 0, `${label} must contain events`);
  const sequences = events.map((event) => event.sequence);
  assert.deepEqual(
    sequences,
    Array.from({ length: sequences.length }, (_, index) => index + 1),
    `${label} event sequences must be unique and gapless`,
  );
}

function trimUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
