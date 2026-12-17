import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import { PostgresWorkflowStore, normalizeGraph } from "./distributed/postgres-workflow-store.mjs";
import { applyDistributedSchema } from "./distributed/schema.mjs";
import { SqliteWorkflowStore } from "./distributed/sqlite-workflow-store.mjs";

const postgresUrl = process.env.TANDEM_TEST_POSTGRES_URL;

test("normalized graphs merge edge sources with node dependencies", () => {
  const graph = normalizeGraph({
    key: "dependency-merge",
    nodes: [
      { key: "plan", role: "researcher" },
      { key: "code", role: "coder", dependsOn: ["plan"] },
      { key: "review", role: "reviewer", dependsOn: ["plan", "code"] },
    ],
    edges: ["plan->code", { from: "code", to: "review" }],
  });
  assert.deepEqual(graph.edges, [
    { from: "plan", to: "code" },
    { from: "code", to: "review" },
    { from: "plan", to: "review" },
  ]);
});

test(
  "SQLite workflow store passes the durable workflow contract",
  async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "tandem-distributed-sqlite-"));
    const store = new SqliteWorkflowStore(path.join(root, "tandem.sqlite"));
    t.after(async () => {
      await store.close();
      rmSync(root, { recursive: true, force: true });
    });
    await assertWorkflowContract(store, "sqlite");
  },
);

test(
  "PostgreSQL workflow store passes the durable workflow contract",
  { skip: !postgresUrl },
  async (t) => {
    const schema = `tandem_dist_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    t.after(async () => {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    });
    const pool = new pg.Pool({
      connectionString: postgresUrl,
      options: `-c search_path=${schema},public`,
      max: 12,
    });
    t.after(async () => pool.end());
    await applyDistributedSchema(pool);
    const store = new PostgresWorkflowStore({ pool });
    await assertWorkflowContract(store, "postgres");
    await assertPostgresConcurrentClaimCompletion(store);
  },
);

async function assertWorkflowContract(store, label) {
  const workspaceId = `ws-${randomUUID()}`;
  const workerTokenHash = randomBytes(32).toString("hex");
  await store.createWorkspace({
    id: workspaceId,
    name: `${label} fixture`,
    repositoryKey: `repo-${label}`,
  });
  const worker = await store.createWorker({
    id: `worker-${randomUUID()}`,
    workspaceId,
    name: `${label} worker`,
    tokenHash: workerTokenHash,
    roles: ["researcher", "coder"],
    sandboxMode: "process-only",
    capacity: 4,
  });
  assert.deepEqual(worker.roles, ["researcher", "coder"]);
  assert.equal(worker.sandboxMode, "process-only");
  assert.equal(worker.capacity, 4);
  assert.equal(
    (await store.getWorkerByTokenHash(workerTokenHash))?.id,
    worker.id,
  );

  const workflow = await store.createWorkflow(workspaceId, {
    key: `${label}-contract`,
    name: "Contract workflow",
    maxConcurrency: 2,
    nodes: [
      {
        key: "research",
        role: "researcher",
        title: "Research",
        maxAttempts: 2,
      },
      {
        key: "implement",
        role: "coder",
        title: "Implement",
        dependsOn: ["research"],
        maxAttempts: 1,
      },
    ],
  });
  assert.equal(workflow.tasks.length, 2);
  assert.deepEqual(
    (await store.getWorkflow(workspaceId, workflow.id)).graph.edges,
    [{ from: "research", to: "implement" }],
  );

  const claims = await Promise.all(
    Array.from({ length: 5 }, () =>
      store.claimReadyTask({
        workspaceId,
        workerId: worker.id,
        roles: ["researcher", "coder"],
        leaseSeconds: 30,
      }),
    ),
  );
  const successfulClaims = claims.filter(Boolean);
  assert.equal(successfulClaims.length, 1, "one active claimer must win");
  const firstClaim = successfulClaims[0];
  assert.equal(firstClaim.task.key, "research");

  const heartbeat = await store.heartbeatAttempt({
    workspaceId,
    workflowId: workflow.id,
    attemptId: firstClaim.attempt.id,
    workerId: worker.id,
    leaseToken: firstClaim.attempt.leaseToken,
    leaseSeconds: 30,
  });
  assert.equal(heartbeat.cancelRequested, false);

  const completed = await store.completeAttempt({
    workspaceId,
    workflowId: workflow.id,
    attemptId: firstClaim.attempt.id,
    workerId: worker.id,
    leaseToken: firstClaim.attempt.leaseToken,
    output: { summary: "research complete" },
  });
  assert.equal(completed.replayed, false);
  assert.equal(completed.task.key, "research");

  const replay = await store.completeAttempt({
    workspaceId,
    workflowId: workflow.id,
    attemptId: firstClaim.attempt.id,
    workerId: worker.id,
    leaseToken: firstClaim.attempt.leaseToken,
    output: { summary: "research complete" },
  });
  assert.equal(replay.replayed, true);

  const secondClaim = await store.claimReadyTask({
    workspaceId,
    workerId: worker.id,
    roles: ["researcher", "coder"],
    leaseSeconds: 30,
  });
  assert.equal(secondClaim.task.key, "implement");
  await store.failAttempt({
    workspaceId,
    workflowId: workflow.id,
    attemptId: secondClaim.attempt.id,
    workerId: worker.id,
    leaseToken: secondClaim.attempt.leaseToken,
    error: "expected contract failure",
  });

  const failed = await store.getWorkflow(workspaceId, workflow.id);
  assert.equal(failed.status, "failed");
  const events = await store.listEventsAfter(workspaceId, workflow.id, 0, 500);
  assert.deepEqual(
    events.map((event) => event.sequence),
    events.map((_, index) => index + 1),
  );
  assert.ok(events.some((event) => event.type === "task.failed"));
  assert.ok(events.some((event) => event.type === "workflow.failed"));

  const cancellable = await store.createWorkflow(workspaceId, {
    key: `${label}-cancel`,
    nodes: [{ key: "wait", role: "researcher", title: "Wait" }],
  });
  const cancelled = await store.cancelWorkflow(
    workspaceId,
    cancellable.id,
    "contract cancellation",
  );
  assert.equal(cancelled.status, "cancelled");
  await assert.rejects(
    () => store.resumeWorkflow(workspaceId, cancellable.id),
    (error) => error.status === 409,
    "a cancelled workflow must not silently resume",
  );

  const resumed = await store.resumeWorkflow(workspaceId, workflow.id);
  assert.equal(resumed.status, "running");
  assert.equal(
    resumed.tasks.find((task) => task.key === "implement").status,
    "queued",
  );

  const firstKey = await store.claimIdempotencyKey({
    workspaceId,
    operationKey: `${label}-effect`,
    operationType: "contract.effect",
  });
  const duplicateKey = await store.claimIdempotencyKey({
    workspaceId,
    operationKey: `${label}-effect`,
    operationType: "contract.effect",
  });
  assert.equal(firstKey.owner, true);
  assert.equal(duplicateKey.owner, false);
  const completedKey = await store.completeIdempotencyKey({
    workspaceId,
    operationKey: `${label}-effect`,
    result: { accepted: 1 },
  });
  assert.equal(completedKey.status, "completed");
}

async function assertPostgresConcurrentClaimCompletion(store) {
  const workspaceId = `ws-concurrency-${randomUUID()}`;
  await store.createWorkspace({
    id: workspaceId,
    name: "PostgreSQL concurrency fixture",
    repositoryKey: `repo-concurrency-${randomUUID()}`,
  });
  const workers = await Promise.all(
    Array.from({ length: 3 }, (_, index) =>
      store.createWorker({
        id: `worker-concurrency-${index}-${randomUUID()}`,
        workspaceId,
        name: `Concurrency worker ${index}`,
        tokenHash: randomBytes(32).toString("hex"),
        roles: ["coder"],
        sandboxMode: "process-only",
        capacity: 8,
      }),
    ),
  );
  const workflow = await store.createWorkflow(workspaceId, {
    key: `concurrency-${randomUUID()}`,
    name: "PostgreSQL claim and completion race",
    maxConcurrency: 32,
    nodes: Array.from({ length: 24 }, (_, index) => ({
      key: `task-${index + 1}`,
      role: "coder",
      title: `Concurrent task ${index + 1}`,
      maxAttempts: 1,
    })),
  });

  const claims = [];
  let idleRounds = 0;
  while (claims.length < workflow.tasks.length && idleRounds < 100) {
    const batch = await Promise.all(
      workers.map((worker) =>
        store.claimReadyTask({
          workspaceId,
          workflowId: workflow.id,
          workerId: worker.id,
          roles: ["coder"],
          leaseSeconds: 30,
        }),
      ),
    );
    const claimed = batch.filter(Boolean);
    if (claimed.length === 0) {
      idleRounds += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      continue;
    }
    idleRounds = 0;
    claims.push(...claimed);
  }

  assert.equal(claims.length, workflow.tasks.length);
  assert.equal(
    new Set(claims.map((claim) => claim.task.id)).size,
    workflow.tasks.length,
    "a task must never be claimed twice",
  );

  const completed = await Promise.all(
    claims.map((claim) =>
      store.completeAttempt({
        workspaceId,
        workflowId: workflow.id,
        attemptId: claim.attempt.id,
        workerId: claim.attempt.workerId,
        leaseToken: claim.attempt.leaseToken,
        output: { taskId: claim.task.id },
      }),
    ),
  );
  assert.ok(completed.every((result) => result.replayed === false));
  assert.equal((await store.getWorkflow(workspaceId, workflow.id)).status, "completed");

  const events = await store.listEventsAfter(workspaceId, workflow.id, 0, 500);
  assert.deepEqual(
    events.map((event) => event.sequence),
    events.map((_, index) => index + 1),
  );
}
