import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspaceStore, ApiError } from "./database.mjs";
import {
  createTestStore,
  createWorkflow,
  createWorkspace,
  expireAttempt,
  makeTaskAvailable,
  taskNode,
} from "./durable-runtime-test-support.mjs";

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
