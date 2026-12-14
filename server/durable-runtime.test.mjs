import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspaceStore, ApiError } from "./database.mjs";
import { hashToken } from "./auth.mjs";
import { runDurableTaskWorkflow } from "./task-runtime.mjs";

test("global claims return distinct tasks and remain workspace-isolated", (t) => {
  const store = createTestStore(t);
  const workspaceA = createWorkspace(store, "Workspace A");
  const workspaceB = createWorkspace(store, "Workspace B");
  const workflowA = createWorkflow(store, workspaceA, [
    taskNode("coder-one", "coder", 1),
    taskNode("coder-two", "coder", 2),
    taskNode("reviewer-one", "reviewer", 3),
  ]);
  const workflowB = createWorkflow(store, workspaceB, [
    taskNode("foreign-task", "coder", 1),
  ]);

  const first = store.claimNextReadyAgentTask(workspaceA.id, {
    workerId: "worker-a",
    roles: ["coder"],
    leaseSeconds: 30,
  });
  const second = store.claimNextReadyAgentTask(workspaceA.id, {
    workerId: "worker-a",
    roles: ["coder"],
    leaseSeconds: 30,
  });

  assert.ok(first);
  assert.ok(second);
  assert.notEqual(first.task.id, second.task.id);
  assert.equal(first.workflowId, workflowA.id);
  assert.equal(second.workflowId, workflowA.id);
  assert.equal(
    store.claimNextReadyAgentTask(workspaceA.id, {
      workerId: "worker-a",
      roles: ["coder"],
      leaseSeconds: 30,
    }),
    null,
  );

  const reviewer = store.claimReadyAgentTask(workspaceA.id, workflowA.id, {
    workerId: "reviewer-worker",
    roles: ["reviewer"],
    leaseSeconds: 30,
  });
  assert.equal(reviewer.task.key, "reviewer-one");

  const foreign = store.claimNextReadyAgentTask(workspaceB.id, {
    workerId: "worker-b",
    roles: ["coder"],
    leaseSeconds: 30,
  });
  assert.equal(foreign.workflowId, workflowB.id);
  assert.equal(
    store.getTaskAttempt(workspaceA.id, workflowB.id, foreign.attempt.id),
    null,
  );
});

test("leases reject wrong workers, stale tokens, and replay after completion", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Fencing");
  const workflow = createWorkflow(store, workspace, [
    taskNode("fenced-task", "coder", 1),
  ]);
  const claim = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "worker-owner",
    roles: ["coder"],
    leaseSeconds: 30,
  });

  assert.throws(
    () =>
      store.heartbeatAgentTaskLease(
        workspace.id,
        workflow.id,
        claim.attempt.id,
        claim.attempt.leaseToken,
        { workerId: "worker-other", leaseSeconds: 30 },
      ),
    (error) => error instanceof ApiError && error.status === 409,
  );
  assert.throws(
    () =>
      store.heartbeatAgentTaskLease(
        workspace.id,
        workflow.id,
        claim.attempt.id,
        randomBytes(32).toString("hex"),
        { workerId: "worker-owner", leaseSeconds: 30 },
      ),
    (error) => error instanceof ApiError && error.status === 409,
  );
  assert.throws(
    () =>
      store.completeAgentTaskAttempt(
        workspace.id,
        workflow.id,
        claim.attempt.id,
        claim.attempt.leaseToken,
        { workerId: "worker-other", output: { result: "wrong" } },
      ),
    (error) => error instanceof ApiError && error.status === 404,
  );

  const completed = store.completeAgentTaskAttempt(
    workspace.id,
    workflow.id,
    claim.attempt.id,
    claim.attempt.leaseToken,
    { workerId: "worker-owner", output: { result: "ok" } },
  );
  assert.equal(completed.task.status, "completed");
  assert.equal(completed.attempt.status, "completed");
  assert.deepEqual(completed.task.output, { result: "ok" });
  assert.equal(completed.replayed, false);

  const replayed = store.completeAgentTaskAttempt(
    workspace.id,
    workflow.id,
    claim.attempt.id,
    claim.attempt.leaseToken,
    { workerId: "worker-owner", output: { result: "ok" } },
  );
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.attempt.status, "completed");
  assert.deepEqual(replayed.event, completed.event);
  const otherWorkspace = createWorkspace(store, "Other replay workspace");
  for (const replayRequest of [
    {
      workspaceId: workspace.id,
      leaseToken: claim.attempt.leaseToken,
      workerId: "worker-other",
    },
    {
      workspaceId: workspace.id,
      leaseToken: randomBytes(32).toString("hex"),
      workerId: "worker-owner",
    },
    {
      workspaceId: otherWorkspace.id,
      leaseToken: claim.attempt.leaseToken,
      workerId: "worker-owner",
    },
  ]) {
    assert.throws(
      () =>
        store.completeAgentTaskAttempt(
          replayRequest.workspaceId,
          workflow.id,
          claim.attempt.id,
          replayRequest.leaseToken,
          {
            workerId: replayRequest.workerId,
            output: { result: "ok" },
          },
        ),
      (error) => error instanceof ApiError && error.status === 404,
    );
  }
  assert.equal(
    store
      .listAgentWorkflowEvents(workspace.id, workflow.id)
      .filter((event) => event.type === "task.completed").length,
    1,
  );

  assert.throws(
    () =>
      store.completeAgentTaskAttempt(
        workspace.id,
        workflow.id,
        claim.attempt.id,
        claim.attempt.leaseToken,
        { workerId: "worker-owner", output: { result: "replayed" } },
      ),
    (error) =>
      error instanceof ApiError &&
      error.status === 409 &&
      error.details?.code === "task_attempt_outcome_conflict",
  );
});

test("terminal completion replay uses structural identity after lease expiry", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Completion replay");
  const workflow = createWorkflow(store, workspace, [
    {
      ...taskNode("structured-result", "coder", 1),
      maxAttempts: 2,
    },
  ]);
  const claim = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "worker-replay",
    roles: ["coder"],
    leaseSeconds: 30,
  });
  const output = {
    summary: "same",
    details: { files: ["a.mjs", "b.mjs"], passed: true },
  };
  const completed = store.completeAgentTaskAttempt(
    workspace.id,
    workflow.id,
    claim.attempt.id,
    claim.attempt.leaseToken,
    { workerId: "worker-replay", output },
  );
  expireAttempt(store, claim.attempt.id);

  const replayed = store.completeAgentTaskAttempt(
    workspace.id,
    workflow.id,
    claim.attempt.id,
    claim.attempt.leaseToken,
    {
      workerId: "worker-replay",
      output: {
        details: { passed: true, files: ["a.mjs", "b.mjs"] },
        summary: "same",
      },
    },
  );
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.event, completed.event);
  assert.equal(
    store
      .listAgentWorkflowEvents(workspace.id, workflow.id)
      .filter((event) => event.type === "task.completed").length,
    1,
  );

  assert.throws(
    () =>
      store.completeAgentTaskAttempt(
        workspace.id,
        workflow.id,
        claim.attempt.id,
        claim.attempt.leaseToken,
        {
          workerId: "worker-replay",
          output: {
            details: { passed: false, files: ["a.mjs", "b.mjs"] },
            summary: "same",
          },
        },
      ),
    (error) =>
      error instanceof ApiError &&
      error.status === 409 &&
      error.details?.code === "task_attempt_outcome_conflict",
  );
});

test("failed attempt replay is exact and preserves retry history", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Failure replay");
  const workflow = createWorkflow(store, workspace, [
    {
      ...taskNode("retry-history", "coder", 1),
      maxAttempts: 2,
      retryDelayMs: 1_000,
    },
  ]);
  const first = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "worker-failure",
    roles: ["coder"],
    leaseSeconds: 30,
  });
  const failed = store.failAgentTaskAttempt(
    workspace.id,
    workflow.id,
    first.attempt.id,
    first.attempt.leaseToken,
    {
      workerId: "worker-failure",
      error: "Transient adapter failure.",
    },
  );
  assert.equal(failed.replayed, false);
  assert.equal(failed.task.status, "queued");

  const replayed = store.failAgentTaskAttempt(
    workspace.id,
    workflow.id,
    first.attempt.id,
    first.attempt.leaseToken,
    {
      workerId: "worker-failure",
      error: "Transient adapter failure.",
      cancelled: false,
    },
  );
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.event, failed.event);
  assert.equal(replayed.task.status, "queued");
  assert.equal(
    store
      .listAgentWorkflowEvents(workspace.id, workflow.id)
      .filter((event) => event.type === "task.failed").length,
    1,
  );

  assert.throws(
    () =>
      store.failAgentTaskAttempt(
        workspace.id,
        workflow.id,
        first.attempt.id,
        first.attempt.leaseToken,
        {
          workerId: "worker-failure",
          error: "A different failure.",
        },
      ),
    (error) =>
      error instanceof ApiError &&
      error.status === 409 &&
      error.details?.code === "task_attempt_outcome_conflict",
  );
  assert.throws(
    () =>
      store.failAgentTaskAttempt(
        workspace.id,
        workflow.id,
        first.attempt.id,
        first.attempt.leaseToken,
        {
          workerId: "worker-failure",
          error: "Transient adapter failure.",
          cancelled: true,
        },
      ),
    (error) =>
      error instanceof ApiError &&
      error.status === 409 &&
      error.details?.code === "task_attempt_outcome_conflict",
  );

  makeTaskAvailable(store, first.task.id);
  const second = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "worker-failure",
    roles: ["coder"],
    leaseSeconds: 30,
  });
  assert.throws(
    () =>
      store.failAgentTaskAttempt(
        workspace.id,
        workflow.id,
        second.attempt.id,
        first.attempt.leaseToken,
        {
          workerId: "worker-failure",
          error: "Attempt one cannot impersonate attempt two.",
        },
      ),
    (error) => error instanceof ApiError && error.status === 404,
  );
});

test("expired leases requeue once and exhaust on the final attempt", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Lease expiry");
  const workflow = createWorkflow(store, workspace, [
    {
      ...taskNode("retryable", "coder", 1),
      maxAttempts: 2,
      retryDelayMs: 50,
    },
  ]);
  const first = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "worker-expiring",
    leaseSeconds: 5,
  });
  expireAttempt(store, first.attempt.id);

  const firstExpiry = store.expireAgentTaskLeases(workspace.id, workflow.id);
  assert.equal(firstExpiry.length, 1);
  assert.equal(firstExpiry[0].exhausted, false);
  const requeuedTask = store.getAgentTaskInTransaction(
    workflow.id,
    first.task.id,
  );
  assert.equal(requeuedTask.status, "queued");
  assert.equal(requeuedTask.attemptCount, 1);

  makeTaskAvailable(store, first.task.id);
  const second = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "worker-expiring",
    leaseSeconds: 5,
  });
  assert.equal(second.attempt.number, 2);
  expireAttempt(store, second.attempt.id);

  const secondExpiry = store.expireAgentTaskLeases(workspace.id, workflow.id);
  assert.equal(secondExpiry.length, 1);
  assert.equal(secondExpiry[0].exhausted, true);
  assert.equal(
    store.getAgentTaskInTransaction(workflow.id, second.task.id).status,
    "failed",
  );

  const eventTypes = store
    .listAgentWorkflowEvents(workspace.id, workflow.id)
    .map((event) => event.type);
  assert.equal(
    eventTypes.filter((type) => type === "task.lease_expired").length,
    2,
  );
});

test("resume refuses a live lease and succeeds after expiry", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Resume");
  const workflow = createWorkflow(store, workspace, [
    taskNode("resumable", "coder", 1),
  ]);
  const claim = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "worker-live",
    leaseSeconds: 60,
  });

  assert.throws(
    () => store.resumeAgentWorkflow(workspace.id, workflow.id),
    (error) => error instanceof ApiError && error.status === 409,
  );

  expireAttempt(store, claim.attempt.id);
  const resumed = store.resumeAgentWorkflow(workspace.id, workflow.id);
  assert.equal(resumed.status, "running");
  assert.equal(
    store.getAgentTaskInTransaction(workflow.id, claim.task.id).status,
    "queued",
  );
  assert.ok(
    store
      .listAgentWorkflowEvents(workspace.id, workflow.id)
      .some((event) => event.type === "workflow.resumed"),
  );
});

test("cancellation is idempotent and settles live attempts", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Cancellation");
  const workflow = createWorkflow(store, workspace, [
    taskNode("cancel-me", "coder", 1),
    taskNode("leave-queued", "reviewer", 2),
  ]);
  const claim = store.claimReadyAgentTask(workspace.id, workflow.id, {
    workerId: "worker-cancel",
    leaseSeconds: 60,
  });

  const cancelled = store.cancelAgentWorkflow(
    workspace.id,
    workflow.id,
    "Operator cancelled the workflow.",
  );
  assert.equal(cancelled.status, "cancelled");
  assert.equal(
    store.getTaskAttempt(workspace.id, workflow.id, claim.attempt.id).status,
    "cancelled",
  );

  const repeated = store.cancelAgentWorkflow(
    workspace.id,
    workflow.id,
    "Repeated cancellation.",
  );
  assert.equal(repeated.status, "cancelled");
  const cancelEvents = store
    .listAgentWorkflowEvents(workspace.id, workflow.id)
    .filter((event) => event.type === "workflow.cancelled");
  assert.equal(cancelEvents.length, 1);
});

test("event replay is ordered and deterministic from a sequence cursor", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Replay");
  const workflow = createWorkflow(store, workspace, [
    taskNode("replay-task", "coder", 1),
  ]);
  for (const marker of ["one", "two", "three"]) {
    store.appendAgentWorkflowEvent(workspace.id, workflow.id, {
      type: `test.${marker}`,
      payload: { marker },
    });
  }

  const all = store.listAgentWorkflowEvents(workspace.id, workflow.id);
  assert.deepEqual(
    all.map((event) => event.sequence),
    all.map((event) => event.sequence).sort((left, right) => left - right),
  );
  const after = all[1].sequence;
  const firstReplay = store.listAgentWorkflowEvents(
    workspace.id,
    workflow.id,
    after,
  );
  const secondReplay = store.listAgentWorkflowEvents(
    workspace.id,
    workflow.id,
    after,
  );
  assert.deepEqual(firstReplay, secondReplay);
  assert.ok(firstReplay.every((event) => event.sequence > after));
});

test("durable runner defaults to the workflow concurrency limit", async (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Default concurrency");
  const workflow = createWorkflow(store, workspace, [
    taskNode("parallel-one", "coder", 1),
    taskNode("parallel-two", "reviewer", 2),
  ]);
  let active = 0;
  let maximumActive = 0;
  const release = [];
  const started = [];

  const run = runDurableTaskWorkflow({
    store,
    workspaceId: workspace.id,
    workflowId: workflow.id,
    pollIntervalMs: 10,
    wait: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    executeTask: async (task) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      started.push(task.key);
      await new Promise((resolve) => release.push(resolve));
      active -= 1;
      return { text: `${task.key} complete` };
    },
  });

  const deadline = Date.now() + 2_000;
  while (started.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(started.sort(), ["parallel-one", "parallel-two"]);
  assert.equal(maximumActive, 2);
  for (const resolve of release) resolve();

  const completed = await run;
  assert.equal(completed.status, "completed");
});

test("durable runner does not forward a replayed task event twice", async (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Runtime replay");
  const workflow = createWorkflow(store, workspace, [
    taskNode("runtime-replay", "coder", 1),
  ]);
  const forwarded = [];
  const replayingStore = new Proxy(store, {
    get(target, property) {
      if (property === "completeAgentTaskAttempt") {
        return (...args) => {
          target.completeAgentTaskAttempt(...args);
          return target.completeAgentTaskAttempt(...args);
        };
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const completed = await runDurableTaskWorkflow({
    store: replayingStore,
    workspaceId: workspace.id,
    workflowId: workflow.id,
    pollIntervalMs: 10,
    wait: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    executeTask: async () => ({ result: "ok" }),
    onEvent: (event) => forwarded.push(event),
  });

  assert.equal(completed.status, "completed");
  assert.equal(
    forwarded.filter((event) => event.type === "task.completed").length,
    0,
  );
  assert.equal(
    store
      .listAgentWorkflowEvents(workspace.id, workflow.id)
      .filter((event) => event.type === "task.completed").length,
    1,
  );
});

test("worker records expose only token hashes", (t) => {
  const store = createTestStore(t);
  const workspace = createWorkspace(store, "Worker tokens");
  const rawToken = randomBytes(32).toString("hex");
  const worker = store.createWorker(workspace.id, {
    name: "Sandbox worker",
    tokenHash: hashToken(rawToken),
    leaseSeconds: 30,
    capabilities: {
      roles: ["coder"],
      maxConcurrency: 1,
      sandbox: "container",
    },
  });

  const row = store.db
    .prepare("SELECT token_hash FROM workers WHERE id = ?")
    .get(worker.id);
  assert.equal(row.token_hash, hashToken(rawToken));
  assert.notEqual(row.token_hash, rawToken);
  assert.equal(worker.tokenHash, undefined);
  assert.equal(
    store.getWorkerByTokenHashGlobal(hashToken(rawToken)).id,
    worker.id,
  );
  assert.equal(store.getWorkerByTokenHashGlobal(rawToken), null);
});

test("admission leases coordinate across store instances and enforce ownership", (t) => {
  const temporaryRoot = mkdtempSync(
    path.join(os.tmpdir(), "tandem-admission-"),
  );
  const databasePath = path.join(temporaryRoot, "admission.sqlite");
  const firstStore = new WorkspaceStore(databasePath);
  const secondStore = new WorkspaceStore(databasePath);
  t.after(() => {
    firstStore.close();
    secondStore.close();
    rmSync(temporaryRoot, { recursive: true, force: true });
  });

  const acquired = firstStore.acquireAdmissionLease({
    scope: "chat",
    ownerId: "owner-a",
    capacity: 1,
    ttlMs: 5_000,
  });
  assert.equal(acquired.acquired, true);
  assert.equal(acquired.active, 1);

  const blocked = secondStore.acquireAdmissionLease({
    scope: "chat",
    ownerId: "owner-b",
    capacity: 1,
    ttlMs: 5_000,
  });
  assert.equal(blocked.acquired, false);
  assert.equal(blocked.active, 1);
  assert.equal(blocked.retryAfterSeconds, 5);

  assert.equal(
    secondStore.renewAdmissionLease(acquired.lease.id, "wrong-owner", 5_000),
    false,
  );
  assert.equal(
    secondStore.renewAdmissionLease(acquired.lease.id, "owner-a", 5_000),
    true,
  );
  assert.equal(
    secondStore.releaseAdmissionLease(acquired.lease.id, "wrong-owner"),
    false,
  );
  assert.equal(
    secondStore.releaseAdmissionLease(acquired.lease.id, "owner-a"),
    true,
  );

  const reacquired = secondStore.acquireAdmissionLease({
    scope: "chat",
    ownerId: "owner-b",
    capacity: 1,
    ttlMs: 5_000,
  });
  assert.equal(reacquired.acquired, true);
  assert.deepEqual(firstStore.getAdmissionSnapshot(), [
    { scope: "chat", active: 1 },
  ]);
});

test("expired admission leases are cleaned before capacity is evaluated", (t) => {
  const store = createTestStore(t);
  const acquired = store.acquireAdmissionLease({
    scope: "workflow",
    ownerId: "expired-owner",
    capacity: 1,
    ttlMs: 5_000,
  });
  store.db
    .prepare("UPDATE admission_leases SET expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1_000).toISOString(), acquired.lease.id);

  assert.deepEqual(store.getAdmissionSnapshot(), []);
  const replacement = store.acquireAdmissionLease({
    scope: "workflow",
    ownerId: "replacement-owner",
    capacity: 1,
    ttlMs: 5_000,
  });
  assert.equal(replacement.acquired, true);
  assert.notEqual(replacement.lease.id, acquired.lease.id);
});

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

function createTestStore(t) {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "tandem-runtime-"));
  const store = new WorkspaceStore(path.join(temporaryRoot, "runtime.sqlite"));
  t.after(() => {
    store.close();
    rmSync(temporaryRoot, { recursive: true, force: true });
  });
  return store;
}

function createWorkspace(store, title) {
  const user = store.createUser({
    displayName: `${title} Owner`,
    email: `${title.toLowerCase().replaceAll(" ", "-")}-${randomBytes(4).toString("hex")}@example.test`,
    passwordHash: "test-password-hash",
  });
  return store.createWorkspace({
    ownerUserId: user.id,
    name: title,
    state: workspaceState(title),
  });
}

function createWorkflow(store, workspace, nodes, edges = []) {
  return store.createAgentWorkflow(workspace.id, {
    key: `workflow-${randomBytes(4).toString("hex")}`,
    name: "Durable runtime test",
    version: 1,
    maxConcurrency: 4,
    nodes,
    edges,
  });
}

function taskNode(key, role, sequence) {
  return {
    key,
    role,
    title: `Task ${key}`,
    sequence,
    input: { key },
    maxAttempts: 1,
    retryDelayMs: 50,
    timeoutMs: 30_000,
  };
}

function expireAttempt(store, attemptId) {
  store.db
    .prepare("UPDATE task_attempts SET lease_expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1_000).toISOString(), attemptId);
}

function makeTaskAvailable(store, taskId) {
  store.db
    .prepare("UPDATE agent_tasks SET available_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1_000).toISOString(), taskId);
}

function workspaceState(title) {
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
