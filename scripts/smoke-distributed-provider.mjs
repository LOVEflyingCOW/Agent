import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

const envPath = path.resolve(process.cwd(), ".env");
if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

const providerKind = clean(
  process.env.TANDEM_DISTRIBUTED_MODEL_PROVIDER,
).toLowerCase();
const providerModel = clean(process.env.TANDEM_DISTRIBUTED_MODEL);
const providerBaseUrl = clean(process.env.TANDEM_DISTRIBUTED_MODEL_BASE_URL);
const providerApiKey = clean(
  process.env.TANDEM_DISTRIBUTED_MODEL_API_KEY,
);

const baseUrl = trimUrl(
  process.env.TANDEM_DISTRIBUTED_BASE_URL || "http://127.0.0.1:18787",
);
const publicToken =
  process.env.TANDEM_DISTRIBUTED_PUBLIC_TOKEN ||
  "dev-public-token-change-before-exposing-0000000000";
const workspaceId =
  process.env.TANDEM_BOOTSTRAP_WORKSPACE_ID || "ws-distributed-demo";
const taskCount = clampInteger(
  process.env.TANDEM_SMOKE_PROVIDER_TASKS,
  2,
  8,
  4,
);
const timeoutMs = clampInteger(
  process.env.TANDEM_SMOKE_PROVIDER_TIMEOUT_MS,
  30_000,
  600_000,
  300_000,
);
const evidence = {
  status: "running",
  baseUrl,
  workspaceId,
  provider: {
    kind: providerKind,
    model: providerModel || null,
    baseUrl: providerBaseUrl || null,
    credentialPresent: Boolean(providerApiKey),
  },
  startedAt: new Date().toISOString(),
};

try {
  assertLiveProviderBeforeCreatingWork();
  await waitFor(async () => {
    const response = await request("/readyz", { authenticated: false });
    return response.ok;
  }, "distributed API readiness", 60_000);

  const result = await runLiveProviderWorkflow();
  Object.assign(evidence, {
    status: "passed",
    completedAt: new Date().toISOString(),
    workflow: result,
  });
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  Object.assign(evidence, {
    status: "failed",
    completedAt: new Date().toISOString(),
    error: error instanceof Error ? error.message : String(error),
  });
  console.error(JSON.stringify(evidence, null, 2));
  process.exitCode = 1;
}

async function runLiveProviderWorkflow() {
  const prompts = [
    "State one concrete benefit of durable task leases in distributed systems.",
    "State one concrete reason to fence worker completion with a lease token.",
    "State one concrete reason to persist external side-effect results.",
    "State one concrete operational signal to monitor for long-lived SSE streams.",
    "State one concrete reason to separate API credentials from worker containers.",
    "State one concrete reason to use bounded task graphs instead of unbounded agent loops.",
    "State one concrete reason to make workflow creation idempotent.",
    "State one concrete reason to keep event replay ordered.",
  ];
  const nodes = Array.from({ length: taskCount }, (_, index) => ({
    key: `provider-${index + 1}`,
    role: ["researcher", "coder", "reviewer", "synthesizer"][index % 4],
    title: `Live provider probe ${index + 1}`,
    maxAttempts: 1,
    timeoutMs: 180_000,
    input: {
      type: "model",
      messages: [
        {
          role: "system",
          content:
            "You are a distributed systems specialist. Reply in one concise sentence.",
        },
        { role: "user", content: prompts[index] },
      ],
    },
  }));
  const created = await request("/api/workflows", {
    method: "POST",
    headers: { "Idempotency-Key": `provider-smoke:${randomUUID()}` },
    body: {
      taskGraph: {
        key: `live-provider-smoke-${randomUUID()}`,
        name: "Live provider distributed gateway smoke",
        maxConcurrency: taskCount,
        nodes,
      },
    },
  });
  assert.equal(created.status, 202, created.text);
  const workflowId = created.body.workflow.id;
  const workflow = await waitForWorkflow(workflowId);
  const events = await listEvents(workflowId);

  assert.equal(workflow.status, "completed", workflow.error || "workflow failed");
  assert.equal(workflow.tasks.length, taskCount);
  assertGapless(events);
  assert.ok(
    events.some((event) => event.type === "workflow.completed"),
    "workflow.completed event is missing",
  );

  const started = events.filter((event) => event.type === "task.started");
  const completed = events.filter((event) => event.type === "task.completed");
  assert.equal(started.length, taskCount);
  assert.equal(completed.length, taskCount);
  const workerIds = new Set(started.map((event) => event.payload.workerId));
  assert.ok(
    workerIds.size >= 2,
    `expected at least two workers; observed ${[...workerIds].join(", ")}`,
  );

  const gatewayIds = new Set();
  let outputCharacters = 0;
  for (const task of workflow.tasks) {
    assert.equal(task.status, "completed", `${task.key} did not complete`);
    assert.equal(task.output?.type, "model", `${task.key} was not a model task`);
    const content = String(task.output?.content || "").trim();
    assert.ok(content, `${task.key} returned empty model content`);
    outputCharacters += content.length;
    assert.equal(
      task.output?.provider?.mode,
      "live",
      `${task.key} did not use a live provider`,
    );
    assert.equal(task.output?.provider?.configured, true);
    assert.notEqual(task.output?.provider?.provider, "demo");
    const gatewayId = clean(task.output?.provider?.gatewayInstanceId);
    assert.ok(gatewayId, `${task.key} did not report an API gateway instance`);
    gatewayIds.add(gatewayId);
    assert.equal(
      task.output?.effect?.operationKey,
      `model:${workflowId}:${task.id}`,
      `${task.key} did not use the stable workflow/task effect key`,
    );
    assert.equal(task.output?.effect?.status, "succeeded");
    assert.equal(task.output?.effect?.attemptCount, 1);
    assert.equal(task.output?.effect?.replayed, false);
  }
  assert.ok(
    [...gatewayIds].every((value) => ["api-a", "api-b"].includes(value)),
    `unexpected API gateway instance: ${[...gatewayIds].join(", ")}`,
  );

  return {
    workflowId,
    tasks: taskCount,
    workers: [...workerIds].sort(),
    gateways: [...gatewayIds].sort(),
    events: events.length,
    outputCharacters,
    effectStatus: "succeeded",
  };
}

async function waitForWorkflow(workflowId) {
  let latest = null;
  await waitFor(async () => {
    const response = await request(`/api/workflows/${workflowId}`);
    assert.equal(response.status, 200, response.text);
    latest = response.body.workflow;
    if (latest.status === "completed") return true;
    if (!["queued", "running", "cancelling"].includes(latest.status)) {
      throw new Error(
        `workflow ended as ${latest.status}: ${latest.error || "no error"}`,
      );
    }
    return false;
  }, "live-provider workflow completion", timeoutMs);
  return latest;
}

async function listEvents(workflowId) {
  const response = await request(
    `/api/workflows/${workflowId}/events?after=0&limit=500`,
  );
  assert.equal(response.status, 200, response.text);
  return response.body.events;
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
    await sleep(300);
  }
  const suffix = lastError ? `: ${lastError.message}` : "";
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

function assertGapless(events) {
  assert.ok(events.length > 0, "workflow must contain events");
  assert.deepEqual(
    events.map((event) => event.sequence),
    Array.from({ length: events.length }, (_, index) => index + 1),
    "workflow event sequences must be unique and gapless",
  );
}

function assertLiveProviderBeforeCreatingWork() {
  if (!providerKind || ["demo", "offline", "none"].includes(providerKind)) {
    throw new Error(
      "Refusing to create work: set TANDEM_DISTRIBUTED_MODEL_PROVIDER to a live provider.",
    );
  }
  if (!["openai", "compatible", "ollama"].includes(providerKind)) {
    throw new Error(
      `Unsupported live provider "${providerKind}". Use openai, compatible, or ollama.`,
    );
  }
  if (providerKind === "openai" && !providerApiKey) {
    throw new Error(
      "Refusing to create work: TANDEM_DISTRIBUTED_MODEL_API_KEY is required for OpenAI.",
    );
  }
  if (providerKind === "compatible" && (!providerBaseUrl || !providerModel)) {
    throw new Error(
      "Refusing to create work: compatible providers require both model and base URL.",
    );
  }
}

function trimUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
