import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspaceStore, ApiError } from "./database.mjs";
import { hashToken } from "./auth.mjs";
import {
  createTestStore,
  createWorkflow,
  createWorkspace,
  expireAttempt,
  makeTaskAvailable,
  taskNode,
} from "./durable-runtime-test-support.mjs";

test("runtime metrics report completed workflows, tasks, attempts, and claim latency", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Completed metrics");
  const workflow = createWorkflow(store, workspace, [
    taskNode("metrics-complete", "coder", 1),
  ]);
  const claim = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "metrics-worker",
    roles: ["coder"],
    leaseSeconds: 30,
  });
  store.completeAgentTaskAttempt(
    workspace.id,
    workflow.id,
    claim.attempt.id,
    claim.attempt.leaseToken,
    {
      workerId: "metrics-worker",
      output: { result: "completed" },
    },
  );
  store.finishAgentWorkflow(workspace.id, workflow.id);

  const snapshot = store.getRuntimeMetricsSnapshot();
  assert.equal(snapshot.agentWorkflows.completed, 1);
  assert.equal(snapshot.agentTasks.completed, 1);
  assert.equal(snapshot.taskAttempts.completed, 1);
  assert.equal(snapshot.queue.ready, 0);
  assert.equal(snapshot.taskClaimLatencyMs.count, 1);
  assert.ok(snapshot.taskClaimLatencyMs.p50 >= 0);
});

test("runtime metrics distinguish retryable failures from retry exhaustion", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Retry metrics");
  const workflow = createWorkflow(store, workspace, [
    {
      ...taskNode("metrics-retry", "coder", 1),
      maxAttempts: 2,
      retryDelayMs: 1_000,
    },
  ]);

  const first = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "retry-worker",
    roles: ["coder"],
    leaseSeconds: 30,
  });
  const retryable = store.failAgentTaskAttempt(
    workspace.id,
    workflow.id,
    first.attempt.id,
    first.attempt.leaseToken,
    {
      workerId: "retry-worker",
      error: "Transient failure.",
    },
  );
  assert.equal(retryable.exhausted, false);

  let snapshot = store.getRuntimeMetricsSnapshot();
  assert.equal(snapshot.agentTasks.queued, 1);
  assert.equal(snapshot.taskAttempts.failed, 1);
  assert.equal(snapshot.queue.retryDelayed, 1);
  assert.equal(snapshot.taskEvents.retry, 1);

  makeTaskAvailable(store, first.task.id);
  const second = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "retry-worker",
    roles: ["coder"],
    leaseSeconds: 30,
  });
  const exhausted = store.failAgentTaskAttempt(
    workspace.id,
    workflow.id,
    second.attempt.id,
    second.attempt.leaseToken,
    {
      workerId: "retry-worker",
      error: "Final failure.",
    },
  );
  assert.equal(exhausted.exhausted, true);

  snapshot = store.getRuntimeMetricsSnapshot();
  assert.equal(snapshot.agentTasks.queued, 0);
  assert.equal(snapshot.agentTasks.failed, 1);
  assert.equal(snapshot.taskAttempts.failed, 2);
  assert.equal(snapshot.queue.retryDelayed, 0);
  assert.equal(snapshot.taskEvents.retry, 1);
});

test("runtime metrics report lease expiry without treating it as a retry", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Lease metrics");
  const workflow = createWorkflow(store, workspace, [
    taskNode("metrics-expiry", "coder", 1),
  ]);
  const claim = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "expiry-worker",
    roles: ["coder"],
    leaseSeconds: 5,
  });
  expireAttempt(store, claim.attempt.id);
  const expired = store.expireAgentTaskLeases(workspace.id, workflow.id);
  assert.equal(expired.length, 1);

  const snapshot = store.getRuntimeMetricsSnapshot();
  assert.equal(snapshot.agentTasks.failed, 1);
  assert.equal(snapshot.taskAttempts.expired, 1);
  assert.equal(snapshot.taskEvents.leaseExpired, 1);
  assert.equal(snapshot.taskEvents.retry, 0);
});

test("runtime metrics derive worker availability and saturation", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Worker metrics");
  const online = store.createWorker(workspace.id, {
    name: "Online worker",
    tokenHash: hashToken(randomBytes(32).toString("hex")),
    leaseSeconds: 30,
    capabilities: {
      roles: ["coder"],
      maxConcurrency: 1,
      sandbox: "process",
    },
  });
  const stale = store.createWorker(workspace.id, {
    name: "Stale worker",
    tokenHash: hashToken(randomBytes(32).toString("hex")),
    leaseSeconds: 30,
    capabilities: {
      roles: ["coder"],
      maxConcurrency: 1,
      sandbox: "process",
    },
  });
  const disabled = store.createWorker(workspace.id, {
    name: "Disabled worker",
    tokenHash: hashToken(randomBytes(32).toString("hex")),
    leaseSeconds: 30,
    capabilities: {
      roles: ["coder"],
      maxConcurrency: 1,
      sandbox: "process",
    },
  });
  store.db
    .prepare("UPDATE workers SET last_heartbeat_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 120_000).toISOString(), stale.id);
  assert.equal(store.disableWorker(workspace.id, disabled.id), true);

  const workflow = createWorkflow(store, workspace, [
    taskNode("metrics-worker-load", "coder", 1),
  ]);
  const claim = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: online.id,
    roles: ["coder"],
    leaseSeconds: 30,
  });
  assert.ok(claim);

  const snapshot = store.getRuntimeMetricsSnapshot();
  assert.deepEqual(snapshot.workers.statuses, {
    online: 1,
    stale: 1,
    disabled: 1,
  });
  assert.equal(snapshot.workers.runningTasks, 1);
  assert.equal(snapshot.workers.saturated, 1);
});

test("runtime metrics group admission leases without mutating expired rows", (t) => {
  const store = createTestStore(t);
  const chat = store.acquireAdmissionLease({
    scope: "chat",
    ownerId: "metrics-chat",
    capacity: 1,
    ttlMs: 5_000,
  });
  const workflow = store.acquireAdmissionLease({
    scope: "workflow",
    ownerId: "metrics-workflow",
    capacity: 1,
    ttlMs: 5_000,
  });
  assert.equal(chat.acquired, true);
  assert.equal(workflow.acquired, true);

  let snapshot = store.getRuntimeMetricsSnapshot();
  assert.deepEqual(snapshot.admissionLeases, [
    { scope: "chat", active: 1 },
    { scope: "workflow", active: 1 },
  ]);

  store.db
    .prepare("UPDATE admission_leases SET expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1_000).toISOString(), chat.lease.id);
  snapshot = store.getRuntimeMetricsSnapshot();
  assert.deepEqual(snapshot.admissionLeases, [
    { scope: "workflow", active: 1 },
  ]);
  const retained = store.db
    .prepare("SELECT COUNT(*) AS count FROM admission_leases WHERE id = ?")
    .get(chat.lease.id);
  assert.equal(retained.count, 1);
});

test("runtime metrics classify sandbox success, failure, and unknown outcomes", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Sandbox metrics");
  const workflow = createWorkflow(store, workspace, [
    taskNode("sandbox-success", "coder", 1),
    taskNode("sandbox-failure", "coder", 2),
    taskNode("sandbox-unknown", "coder", 3),
  ]);
  const outputs = [
    { sandbox: { exitCode: 0 } },
    { sandbox: { exitCode: 17 } },
    { sandbox: { exitCode: "not-a-number" } },
  ];

  for (const [index, output] of outputs.entries()) {
    const workerId = `sandbox-worker-${index}`;
    const claim = store.claimReadyAgentTask(workspace.id, workflow.id, {
      workerId,
      roles: ["coder"],
      leaseSeconds: 30,
    });
    assert.ok(claim);
    store.completeAgentTaskAttempt(
      workspace.id,
      workflow.id,
      claim.attempt.id,
      claim.attempt.leaseToken,
      { workerId, output },
    );
  }

  const snapshot = store.getRuntimeMetricsSnapshot();
  assert.deepEqual(snapshot.sandboxRuns, {
    success: 1,
    failure: 1,
    unknown: 1,
  });
  assert.equal(snapshot.taskAttempts.completed, 3);
});
