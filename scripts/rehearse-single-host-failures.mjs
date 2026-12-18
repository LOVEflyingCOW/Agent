import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const evidencePath = path.join(
  projectRoot,
  "tmp",
  "evidence",
  "single-host-failure-rehearsal.json",
);
const keep = process.argv.includes("--keep");
const projectName =
  optionalString(process.env.TANDEM_HA_REHEARSAL_PROJECT) ||
  "tandem-ha-rehearsal";
const hostPort = clampInteger(
  process.env.TANDEM_HA_REHEARSAL_PORT,
  1_024,
  65_535,
  18_887,
);
const baseUrl = `http://127.0.0.1:${hostPort}`;
const workspaceId = "ws-ha-rehearsal";
const sandboxImage =
  "node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";
const sandboxVolume = `tandem-ha-sandbox-${randomUUID().slice(0, 12)}`;
const publicToken = token();
const internalToken = token();
const workerTokens = {
  "worker-a": token(),
  "worker-b": token(),
  "worker-c": token(),
};
const postgresPassword = token();
const runtimePassword = token();
const composeEnvironment = {
  ...process.env,
  TANDEM_DISTRIBUTED_HOST_PORT: String(hostPort),
  TANDEM_BOOTSTRAP_WORKSPACE_ID: workspaceId,
  TANDEM_BOOTSTRAP_WORKSPACE_NAME: "HA rehearsal workspace",
  TANDEM_BOOTSTRAP_REPOSITORY_KEY: "ha-rehearsal",
  TANDEM_DISTRIBUTED_PUBLIC_TOKEN: publicToken,
  TANDEM_DISTRIBUTED_INTERNAL_TOKEN: internalToken,
  TANDEM_DISTRIBUTED_METRICS_TOKEN: token(),
  TANDEM_WORKER_METRICS_TOKEN: token(),
  TANDEM_DISTRIBUTED_WORKER_A_TOKEN: workerTokens["worker-a"],
  TANDEM_DISTRIBUTED_WORKER_B_TOKEN: workerTokens["worker-b"],
  TANDEM_DISTRIBUTED_WORKER_C_TOKEN: workerTokens["worker-c"],
  TANDEM_POSTGRES_PASSWORD: postgresPassword,
  TANDEM_PG_RUNTIME_PASSWORD: runtimePassword,
  TANDEM_SANDBOX_VOLUME_NAME: sandboxVolume,
  TANDEM_WORKER_LEASE_SECONDS: "10",
  TANDEM_WORKER_HEARTBEAT_INTERVAL_MS: "1000",
  TANDEM_WORKER_SHUTDOWN_TIMEOUT_MS: "1000",
  TANDEM_LEASE_RECONCILE_INTERVAL_MS: "250",
  TANDEM_LEASE_RECONCILE_WORKSPACE_LIMIT: "100",
  TANDEM_LEASE_RECONCILE_ATTEMPT_BATCH: "100",
};
const evidence = {
  schemaVersion: 1,
  status: "running",
  classification: "single-host rehearsal",
  scope:
    "Exercises the Compose topology on one Docker host. It does not prove multi-host high availability, a shared external load balancer, cross-host scheduling, or provider-side capacity.",
  startedAt: new Date().toISOString(),
  projectName,
  baseUrl,
  workspaceId,
  sandboxImage,
  sandboxVolume,
  steps: [],
};

mkdirSync(path.dirname(evidencePath), { recursive: true });

try {
  assertCommand("docker", ["version", "--format", "{{.Server.Version}}"]);
  assertCommand("docker", ["image", "inspect", sandboxImage]);

  await cleanupProject();
  await runStep("compose-start", async () => {
    const startedAt = Date.now();
    dockerCompose(
      ["up", "-d", "--build", "--wait", "--wait-timeout", "300"],
      { timeoutMs: 20 * 60_000 },
    );
    await waitFor(
      async () => (await request("/readyz", { authenticated: false })).ok,
      "host API readiness",
      180_000,
    );
    return { durationMs: Date.now() - startedAt };
  });

  const baseline = await runStep("baseline-workflow", async () => {
    const sandboxNode = {
      key: "sandbox-cleanup",
      role: "coder",
      title: "Sandbox cleanup probe",
      maxAttempts: 1,
      timeoutMs: 60_000,
      input: {
        type: "sandbox",
        imageDigest: sandboxImage,
        command: [
          "node",
          "-e",
          "process.stdout.write('ha-rehearsal-sandbox-ok')",
        ],
        timeoutMs: 45_000,
        memory: "128m",
        cpus: 0.5,
        pidsLimit: 32,
      },
    };
    const deterministicTasks = Array.from({ length: 6 }, (_, index) => ({
      key: `durable-${index + 1}`,
      role: index % 2 === 0 ? "researcher" : "coder",
      title: `Durable recovery task ${index + 1}`,
      maxAttempts: 1,
      input: {
        type: "deterministic",
        delayMs: 100,
        ordinal: index + 1,
      },
    }));
    const created = await createWorkflow({
      key: `ha-baseline-${randomUUID()}`,
      name: "Single-host durable recovery rehearsal",
      maxConcurrency: 7,
      nodes: [...deterministicTasks, sandboxNode],
    });
    const workflow = await waitForWorkflow(created.workflow.id, "completed");
    const eventsBeforeRestart = await listEvents(created.workflow.id);
    assert.ok(eventsBeforeRestart.length >= 16);
    assertGapless(eventsBeforeRestart, "baseline events");
    const sandboxTask = workflow.tasks.find(
      (task) => task.key === "sandbox-cleanup",
    );
    assert.equal(sandboxTask?.status, "completed");
    assert.equal(sandboxTask.output?.job?.cleanup?.confirmed, true);
    const jobId = sandboxTask.output?.job?.id;
    assert.ok(jobId, "sandbox job id is required for orphan verification");
    assert.equal(await containerExists(`tandem-sandbox-${jobId}`), false);
    return {
      workflowId: created.workflow.id,
      eventCount: eventsBeforeRestart.length,
      sandboxJobId: jobId,
      sandboxCleanupConfirmed: true,
      sandboxContainerAbsent: true,
    };
  });

  await runStep("api-a-restart-replay", async () => {
    const workflowId = baseline.workflowId;
    const before = await listEvents(workflowId);
    const cursor = before[Math.max(0, Math.floor(before.length / 2) - 1)]
      .sequence;
    const restartStartedAt = Date.now();
    dockerCompose(["restart", "api-a"], { timeoutMs: 120_000 });
    await waitFor(
      async () => (await request("/readyz", { authenticated: false })).ok,
      "api-a readiness after restart",
      120_000,
    );
    const recovered = await request(`/api/workflows/${workflowId}`);
    assert.equal(recovered.status, 200, recovered.text);
    assert.equal(recovered.body.workflow.status, "completed");
    const replay = await listEvents(workflowId, cursor);
    assert.deepEqual(
      replay,
      before.filter((event) => event.sequence > cursor),
      "event replay after api-a restart must match the durable cursor",
    );
    return {
      workflowId,
      recoveryMs: Date.now() - restartStartedAt,
      replayedAfter: cursor,
      replayedEvents: replay.length,
    };
  });

  await runStep("api-b-restart-recovery", async () => {
    await waitFor(
      () => execApiBReadiness(),
      "api-b readiness before restart",
      120_000,
    );
    const restartStartedAt = Date.now();
    dockerCompose(["restart", "api-b"], { timeoutMs: 120_000 });
    await waitFor(
      () => execApiBReadiness(),
      "api-b readiness after restart",
      120_000,
    );
    const workflow = await execApiBWorkflow(baseline.workflowId);
    assert.equal(workflow.status, "completed");
    return {
      workflowId: baseline.workflowId,
      recoveryMs: Date.now() - restartStartedAt,
      workflowStatus: workflow.status,
    };
  });

  const workerFailure = await runStep("worker-kill-lease-recovery", async () => {
    const created = await createWorkflow({
      key: `ha-worker-kill-${randomUUID()}`,
      name: "Abrupt worker death and lease recovery",
      maxConcurrency: 1,
      nodes: [
        {
          key: "lease-retry",
          role: "reviewer",
          title: "Long deterministic task",
          maxAttempts: 2,
          retryDelayMs: 0,
          timeoutMs: 90_000,
          input: {
            type: "deterministic",
            delayMs: 20_000,
          },
        },
      ],
    });
    const workflowId = created.workflow.id;
    const firstStart = await waitForEvent(
      workflowId,
      (event) =>
        event.type === "task.started" && Number(event.payload?.attempt) === 1,
      60_000,
    );
    const workerId = String(firstStart.payload?.workerId || "");
    assert.ok(
      Object.hasOwn(workerTokens, workerId),
      `unexpected worker id ${workerId}`,
    );
    const containerId = firstLine(
      dockerCompose(["ps", "-q", workerId], { capture: true }),
    );
    assert.ok(containerId, `Compose returned no container for ${workerId}`);

    docker(["update", "--restart=no", containerId], { timeoutMs: 30_000 });
    const killedAt = Date.now();
    docker(["kill", containerId], { timeoutMs: 30_000 });
    const expired = await waitForEvent(
      workflowId,
      (event) =>
        event.type === "task.lease_expired" &&
        event.payload?.attemptId === firstStart.attemptId,
      60_000,
    );
    const retryStart = await waitForEvent(
      workflowId,
      (event) =>
        event.type === "task.started" &&
        Number(event.payload?.attempt) === 2 &&
        event.payload?.workerId !== workerId,
      60_000,
    );
    const workflow = await waitForWorkflow(workflowId, "completed", 120_000);
    const events = await listEvents(workflowId);
    assertGapless(events, "worker recovery events");
    assert.equal(workflow.status, "completed");
    assert.ok(
      events.some(
        (event) =>
          event.type === "task.completed" &&
          Number(event.payload?.attempt) === 2,
      ),
    );
    return {
      workflowId,
      killedWorkerId: workerId,
      replacingWorkerId: retryStart.payload?.workerId || null,
      leaseExpiredEventSequence: expired.sequence,
      requeueLatencyMs: Date.now() - killedAt,
      attemptEvents: events.filter((event) =>
        event.type.startsWith("task."),
      ).length,
      finalStatus: workflow.status,
    };
  });

  await runStep("postgres-restart-recovery", async () => {
    const restartStartedAt = Date.now();
    dockerCompose(["restart", "postgres"], { timeoutMs: 120_000 });
    await waitFor(
      async () => (await request("/readyz", { authenticated: false })).ok,
      "runtime database readiness after PostgreSQL restart",
      180_000,
    );
    const recovered = await request(
      `/api/workflows/${workerFailure.workflowId}`,
    );
    assert.equal(recovered.status, 200, recovered.text);
    assert.equal(recovered.body.workflow.status, "completed");
    const events = await listEvents(workerFailure.workflowId);
    assertGapless(events, "post-PostgreSQL restart events");
    return {
      workflowId: workerFailure.workflowId,
      recoveryMs: Date.now() - restartStartedAt,
      eventCount: events.length,
      workflowStatus: recovered.body.workflow.status,
    };
  });

  await runStep("final-sandbox-orphan-check", async () => {
    const containerName = `tandem-sandbox-${baseline.sandboxJobId}`;
    assert.equal(await containerExists(containerName), false);
    const listed = docker(
      [
        "ps",
        "-a",
        "--filter",
        `name=^/${containerName}$`,
        "--format",
        "{{.Names}}",
      ],
      { capture: true },
    ).trim();
    assert.equal(listed, "");
    return {
      containerName,
      present: false,
    };
  });

  evidence.status = "passed";
  evidence.result = "single-host failure recovery verified";
} catch (error) {
  evidence.status = "failed";
  evidence.error = error instanceof Error ? error.message : String(error);
  evidence.stack = error instanceof Error ? error.stack : undefined;
  process.exitCode = 1;
} finally {
  if (!keep) {
    const cleanup = await cleanupProject();
    evidence.cleanup = cleanup;
    if (cleanup.status !== "passed" && evidence.status === "passed") {
      evidence.status = "failed";
      evidence.error = `Rehearsal cleanup failed: ${cleanup.error}`;
      process.exitCode = 1;
    }
  } else {
    evidence.cleanup = {
      skipped: true,
      reason: "--keep requested",
    };
  }
  evidence.completedAt = new Date().toISOString();
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  const summary = {
    evidencePath,
    status: evidence.status,
    classification: evidence.classification,
    steps: evidence.steps.map((step) => ({
      name: step.name,
      status: step.status,
      durationMs: step.durationMs,
    })),
    cleanup: evidence.cleanup,
    error: evidence.error,
  };
  if (evidence.status === "passed") {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.error(JSON.stringify(summary, null, 2));
  }
}

async function runStep(name, operation) {
  const startedAt = Date.now();
  const step = {
    name,
    status: "running",
    startedAt: new Date(startedAt).toISOString(),
  };
  evidence.steps.push(step);
  try {
    const details = await operation();
    Object.assign(step, {
      status: "passed",
      durationMs: Date.now() - startedAt,
      details,
    });
    return details;
  } catch (error) {
    Object.assign(step, {
      status: "failed",
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function createWorkflow(taskGraph) {
  const response = await request("/api/workflows", {
    method: "POST",
    headers: {
      "Idempotency-Key": `ha:${randomUUID()}`,
    },
    body: { taskGraph },
  });
  assert.equal(response.status, 202, response.text);
  return response.body;
}

async function waitForWorkflow(workflowId, status, timeoutMs = 120_000) {
  return waitFor(async () => {
    const response = await request(`/api/workflows/${workflowId}`);
    if (!response.ok) return false;
    const workflow = response.body.workflow;
    if (workflow.status === status) return workflow;
    if (!["running", "cancelling"].includes(workflow.status)) {
      throw new Error(
        `workflow ${workflowId} ended as ${workflow.status}: ${
          workflow.error || "no error"
        }`,
      );
    }
    return false;
  }, `workflow ${workflowId} status ${status}`, timeoutMs);
}

async function waitForEvent(workflowId, predicate, timeoutMs) {
  return waitFor(async () => {
    const events = await listEvents(workflowId);
    return events.find(predicate) || false;
  }, `workflow ${workflowId} matching event`, timeoutMs);
}

async function listEvents(workflowId, after = 0) {
  const response = await request(
    `/api/workflows/${workflowId}/events?after=${after}&limit=500`,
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

async function execApiBReadiness() {
  const result = dockerCompose(
    [
      "exec",
      "-T",
      "api-b",
      "node",
      "-e",
      "fetch('http://127.0.0.1:8787/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
    ],
    { reject: false, timeoutMs: 30_000 },
  );
  return result.status === 0;
}

async function execApiBWorkflow(workflowId) {
  const result = dockerCompose(
    [
      "exec",
      "-T",
      "-e",
      `TANDEM_REHEARSAL_AUTH=Bearer ${publicToken}`,
      "api-b",
      "node",
      "--input-type=module",
      "-e",
      `
const response = await fetch(
  ${JSON.stringify(`http://127.0.0.1:8787/api/workflows/${workflowId}`)},
  {
    headers: {
      Authorization: process.env.TANDEM_REHEARSAL_AUTH,
      "x-workspace-id": ${JSON.stringify(workspaceId)}
    }
  }
);
if (!response.ok) process.exit(2);
const body = await response.json();
process.stdout.write(JSON.stringify(body.workflow));
`,
    ],
    { capture: true, timeoutMs: 30_000 },
  );
  return JSON.parse(result);
}

async function containerExists(containerName) {
  const result = docker(["container", "inspect", containerName], {
    reject: false,
    timeoutMs: 30_000,
  });
  return result.status === 0;
}

async function cleanupProject() {
  const startedAt = Date.now();
  try {
    dockerCompose(
      ["down", "--volumes", "--remove-orphans", "--timeout", "10"],
      { timeoutMs: 180_000 },
    );
    return {
      status: "passed",
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      status: "failed",
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function dockerCompose(args, options = {}) {
  return docker(["compose", "-p", projectName, "-f", "compose.yaml", ...args], {
    ...options,
    env: composeEnvironment,
  });
}

function docker(args, { capture = false, reject = true, timeoutMs, env } = {}) {
  const execution = spawnSync("docker", args, {
    cwd: projectRoot,
    env: env || process.env,
    encoding: "utf8",
    timeout: timeoutMs || 120_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  const stdout = normalizeText(execution.stdout);
  const stderr = normalizeText(execution.stderr);
  if (execution.error || execution.status !== 0) {
    if (!reject) return execution;
    const detail = stderr || stdout || execution.error?.message || "no output";
    throw new Error(
      `docker ${args.join(" ")} failed (${execution.status ?? "null"}): ${detail}`,
    );
  }
  return capture ? stdout : execution;
}

function assertCommand(command, args) {
  const execution = spawnSync(command, args, {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (execution.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed: ${
        normalizeText(execution.stderr) || execution.error?.message
      }`,
    );
  }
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
  assert.deepEqual(
    events.map((event) => event.sequence),
    Array.from({ length: events.length }, (_, index) => index + 1),
    `${label} sequences must be unique and gapless`,
  );
}

function token() {
  return randomBytes(32).toString("base64url");
}

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstLine(value) {
  return normalizeText(value).split("\n")[0] || "";
}

function normalizeText(value) {
  return String(value || "").replace(/\r\n/g, "\n").trim();
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
