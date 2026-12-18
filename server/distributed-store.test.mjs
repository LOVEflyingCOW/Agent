import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import { PostgresWorkflowStore, normalizeGraph } from "./distributed/postgres-workflow-store.mjs";
import {
  DISTRIBUTED_SCHEMA_VERSION,
  applyDistributedSchema,
} from "./distributed/schema.mjs";
import { SqliteWorkflowStore } from "./distributed/sqlite-workflow-store.mjs";
import { createWorkflowStore } from "./distributed/store-factory.mjs";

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
    await assertExpiredLeaseReclaim(store, "sqlite");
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
    await assertExpiredLeaseReclaim(store, "postgres");
    await assertPostgresConcurrentClaimCompletion(store);
  },
);

test(
  "PostgreSQL runtime role enforces tenant isolation and token resolution",
  { skip: !postgresUrl },
  async (t) => {
    const schema = `tandem_rls_${randomBytes(6).toString("hex")}`;
    const runtimeRole = `tandem_runtime_${randomBytes(6).toString("hex")}`;
    const runtimePassword = randomBytes(24).toString("base64url");
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);

    const migrationPool = new pg.Pool({
      connectionString: postgresUrl,
      options: `-c search_path=${schema},public`,
      max: 4,
    });
    let runtimePool;
    t.after(async () => {
      await runtimePool?.end();
      await migrationPool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${runtimeRole}"`);
      await admin.end();
    });

    await applyDistributedSchema(migrationPool, {
      runtimeRole,
      runtimeRolePassword: runtimePassword,
    });
    const runtimeUrl = new URL(postgresUrl);
    runtimeUrl.username = runtimeRole;
    runtimeUrl.password = runtimePassword;
    runtimePool = new pg.Pool({
      connectionString: runtimeUrl.toString(),
      options: `-c search_path=${schema},public`,
      max: 4,
    });
    const store = new PostgresWorkflowStore({ pool: runtimePool });
    const alphaId = `ws-runtime-alpha-${randomUUID()}`;
    const betaId = `ws-runtime-beta-${randomUUID()}`;
    await store.createWorkspace({ id: alphaId, name: "Runtime alpha" });
    await store.createWorkspace({ id: betaId, name: "Runtime beta" });

    const alphaHash = randomBytes(32).toString("hex");
    const betaHash = randomBytes(32).toString("hex");
    const alphaWorker = await store.createWorker({
      id: `worker-alpha-${randomUUID()}`,
      workspaceId: alphaId,
      name: "Alpha worker",
      tokenHash: alphaHash,
      roles: ["coder"],
      sandboxMode: "process-only",
      capacity: 1,
    });
    const betaWorker = await store.createWorker({
      id: `worker-beta-${randomUUID()}`,
      workspaceId: betaId,
      name: "Beta worker",
      tokenHash: betaHash,
      roles: ["reviewer"],
      sandboxMode: "process-only",
      capacity: 1,
    });

    const role = await admin.query(
      `SELECT rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolbypassrls
       FROM pg_roles WHERE rolname = $1`,
      [runtimeRole],
    );
    assert.deepEqual(
      {
        superuser: role.rows[0].rolsuper,
        createDatabase: role.rows[0].rolcreatedb,
        createRole: role.rows[0].rolcreaterole,
        inherit: role.rows[0].rolinherit,
        bypassRls: role.rows[0].rolbypassrls,
      },
      {
        superuser: false,
        createDatabase: false,
        createRole: false,
        inherit: false,
        bypassRls: false,
      },
    );

    const visibleAsAlpha = await runtimeTransaction(
      runtimePool,
      alphaId,
      (client) =>
        client.query(
          "SELECT id FROM distributed_workspaces ORDER BY id",
        ),
    );
    assert.deepEqual(
      visibleAsAlpha.rows.map((row) => row.id),
      [alphaId],
    );

    const crossTenantRead = await runtimeTransaction(
      runtimePool,
      alphaId,
      (client) =>
        client.query(
          "SELECT id FROM distributed_workspaces WHERE id = $1",
          [betaId],
        ),
    );
    assert.equal(crossTenantRead.rows.length, 0);

    await assert.rejects(
      () =>
        runtimeTransaction(runtimePool, alphaId, (client) =>
          client.query(
            `INSERT INTO distributed_workspaces
              (id, name, repository_key, created_at, updated_at)
             VALUES ($1, 'Cross tenant', 'cross-tenant', clock_timestamp(), clock_timestamp())`,
            [`ws-runtime-cross-${randomUUID()}`],
          ),
        ),
      (error) => error.code === "42501",
    );

    assert.equal(
      (await store.getWorkerByTokenHash(alphaHash))?.id,
      alphaWorker.id,
    );
    assert.equal(
      (await store.getWorkerByTokenHash(betaHash))?.id,
      betaWorker.id,
    );
    assert.equal(
      (await store.getWorkerByTokenHash(randomBytes(32).toString("hex"))),
      null,
    );

    const alphaRate = await store.consumeRateLimit({
      workspaceId: alphaId,
      bucketKey: "public:reads",
      limit: 2,
      windowMs: 60_000,
    });
    const betaRate = await store.consumeRateLimit({
      workspaceId: betaId,
      bucketKey: "public:reads",
      limit: 2,
      windowMs: 60_000,
    });
    assert.equal(alphaRate.remaining, 1);
    assert.equal(betaRate.remaining, 1);
    const visibleRates = await runtimeTransaction(
      runtimePool,
      alphaId,
      (client) =>
        client.query(
          "SELECT workspace_id FROM distributed_rate_limits ORDER BY workspace_id",
        ),
    );
    assert.deepEqual(
      visibleRates.rows.map((row) => row.workspace_id),
      [alphaId],
    );
  },
);

test(
  "PostgreSQL lease ownership uses database time despite application clock skew",
  { skip: !postgresUrl },
  async (t) => {
    const schema = `tandem_clock_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const pool = new pg.Pool({
      connectionString: postgresUrl,
      options: `-c search_path=${schema},public`,
      max: 6,
    });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    });
    await applyDistributedSchema(pool);

    const store = new PostgresWorkflowStore({ pool });
    const workspaceId = `ws-clock-${randomUUID()}`;
    await store.createWorkspace({
      id: workspaceId,
      name: "Clock skew fixture",
      repositoryKey: `clock-${randomUUID()}`,
    });
    const workerId = `worker-clock-${randomUUID()}`;
    await store.createWorker({
      id: workerId,
      workspaceId,
      name: "Clock skew worker",
      tokenHash: randomBytes(32).toString("hex"),
      roles: ["coder"],
      sandboxMode: "process-only",
      capacity: 1,
    });

    const completedWorkflow = await store.createWorkflow(workspaceId, {
      key: `complete-${randomUUID()}`,
      nodes: [{ key: "complete", role: "coder" }],
    });
    const completedClaim = await store.claimReadyTask({
      workspaceId,
      workflowId: completedWorkflow.id,
      workerId,
      roles: ["coder"],
      leaseSeconds: 30,
    });
    const failedWorkflow = await store.createWorkflow(workspaceId, {
      key: `fail-${randomUUID()}`,
      nodes: [{ key: "fail", role: "coder", maxAttempts: 1 }],
    });
    const failedClaim = await store.claimReadyTask({
      workspaceId,
      workflowId: failedWorkflow.id,
      workerId,
      roles: ["coder"],
      leaseSeconds: 30,
    });

    store.now = () => new Date("2099-01-01T00:00:00.000Z");
    const completed = await store.completeAttempt({
      workspaceId,
      workflowId: completedWorkflow.id,
      attemptId: completedClaim.attempt.id,
      workerId,
      leaseToken: completedClaim.attempt.leaseToken,
      output: { ok: true },
    });
    assert.equal(completed.replayed, false);

    await pool.query(
      `UPDATE task_attempts
       SET lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE id = $1`,
      [completedClaim.attempt.id],
    );
    const terminalReplay = await store.completeAttempt({
      workspaceId,
      workflowId: completedWorkflow.id,
      attemptId: completedClaim.attempt.id,
      workerId,
      leaseToken: completedClaim.attempt.leaseToken,
      output: { ok: true },
    });
    assert.equal(terminalReplay.replayed, true);

    const failed = await store.failAttempt({
      workspaceId,
      workflowId: failedWorkflow.id,
      attemptId: failedClaim.attempt.id,
      workerId,
      leaseToken: failedClaim.attempt.leaseToken,
      error: "clock skew contract failure",
    });
    assert.equal(failed.replayed, false);
    assert.equal(failed.exhausted, true);

    const repositoryInput = {
      workspaceId,
      operationKey: `repository-${randomUUID()}`,
      baselineHash: randomBytes(32).toString("hex"),
      changes: [{ path: "README.md", content: "# Clock\n" }],
      operationLeaseMs: 30_000,
    };
    const repositoryFirst =
      await store.claimRepositoryChangeset(repositoryInput);
    const repositoryDuplicate =
      await store.claimRepositoryChangeset(repositoryInput);
    assert.equal(repositoryFirst.owner, true);
    assert.equal(repositoryDuplicate.owner, false);
    assert.equal(repositoryDuplicate.recovered, false);

    const sandboxInput = {
      workspaceId,
      workerId,
      attemptId: `attempt-${randomUUID()}`,
      operationKey: `sandbox-${randomUUID()}`,
      imageDigest: "node:24-slim",
      command: ["node", "--version"],
      operationLeaseMs: 30_000,
    };
    const sandboxFirst = await store.createSandboxJob(sandboxInput);
    const sandboxDuplicate = await store.createSandboxJob(sandboxInput);
    assert.equal(sandboxFirst.created, true);
    assert.equal(sandboxDuplicate.created, false);
    assert.equal(sandboxDuplicate.recovered, false);
  },
);

test(
  "PostgreSQL bootstrap and runtime store factories enforce credential separation",
  { skip: !postgresUrl },
  async (t) => {
    const schema = `tandem_factory_${randomBytes(6).toString("hex")}`;
    const runtimeRole = `tandem_factory_${randomBytes(6).toString("hex")}`;
    const runtimePassword = randomBytes(32).toString("base64url");
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);

    let bootstrapStore;
    let runtimeStore;
    t.after(async () => {
      await runtimeStore?.close();
      await bootstrapStore?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${runtimeRole}"`);
      await admin.end();
    });

    const migrationUrl = postgresUrlWithSchema(postgresUrl, schema);
    const bootstrap = await createWorkflowStore({
      mode: "bootstrap",
      component: "store",
      env: {
        TANDEM_STORE: "postgres",
        TANDEM_PG_MIGRATION_URL: migrationUrl,
        TANDEM_PG_RUNTIME_ROLE: runtimeRole,
        TANDEM_PG_RUNTIME_PASSWORD: runtimePassword,
        TANDEM_PG_POOL_MAX: "4",
      },
    });
    bootstrapStore = { close: bootstrap.close };
    const workspaceId = `ws-factory-${randomUUID()}`;
    await bootstrap.store.createWorkspace({
      id: workspaceId,
      name: "Factory workspace",
    });

    const runtimeUrl = new URL(migrationUrl);
    runtimeUrl.username = runtimeRole;
    runtimeUrl.password = runtimePassword;
    const runtime = await createWorkflowStore({
      mode: "runtime",
      component: "store",
      env: {
        TANDEM_STORE: "postgres",
        TANDEM_PG_RUNTIME_URL: runtimeUrl.toString(),
        TANDEM_PG_RUNTIME_ROLE: runtimeRole,
        TANDEM_PG_POOL_MAX: "4",
      },
    });
    runtimeStore = { close: runtime.close };
    assert.equal(
      (await runtime.store.health()).schemaVersion,
      DISTRIBUTED_SCHEMA_VERSION,
    );
    assert.equal(
      (await runtime.store.getWorkspace(workspaceId))?.id,
      workspaceId,
    );
    await assert.rejects(
      () =>
        runtime.store.pool.query(
          `CREATE TABLE "${schema}".runtime_must_not_ddl (id int)`,
        ),
      (error) => error.code === "42501",
    );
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
    requestHash: randomBytes(32).toString("hex"),
  });
  const requestHash = randomBytes(32).toString("hex");
  const idempotencyKey = `${label}-request-bound`;
  const firstRequest = await store.claimIdempotencyKey({
    workspaceId,
    operationKey: idempotencyKey,
    operationType: "contract.request",
    requestHash,
  });
  const duplicateKey = await store.claimIdempotencyKey({
    workspaceId,
    operationKey: idempotencyKey,
    operationType: "contract.request",
    requestHash,
  });
  assert.equal(firstKey.owner, true);
  assert.equal(firstRequest.owner, true);
  assert.equal(duplicateKey.owner, false);
  const completedKey = await store.completeIdempotencyKey({
    workspaceId,
    operationKey: idempotencyKey,
    operationType: "contract.request",
    requestHash,
    result: { accepted: 1 },
  });
  assert.equal(completedKey.status, "completed");
  await assert.rejects(
    () =>
      store.claimIdempotencyKey({
        workspaceId,
        operationKey: idempotencyKey,
        operationType: "contract.request",
        requestHash: randomBytes(32).toString("hex"),
      }),
    (error) => error.status === 409,
    "one idempotency key must not replay a different request",
  );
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

async function assertExpiredLeaseReclaim(store, label) {
  const workspaceId = `ws-reclaim-${randomUUID()}`;
  await store.createWorkspace({
    id: workspaceId,
    name: `${label} lease reclamation`,
    repositoryKey: `repo-reclaim-${randomUUID()}`,
  });
  const worker = await store.createWorker({
    id: `worker-reclaim-${randomUUID()}`,
    workspaceId,
    name: `${label} reclaim worker`,
    tokenHash: randomBytes(32).toString("hex"),
    roles: ["coder"],
    sandboxMode: "process-only",
    capacity: 2,
  });
  const expiredWorkflow = await store.createWorkflow(workspaceId, {
    key: `${label}-expired-lease`,
    nodes: [
      {
        key: "expired",
        role: "coder",
        title: "Expired attempt",
        maxAttempts: 2,
        retryDelayMs: 0,
      },
    ],
  });
  const liveWorkflow = await store.createWorkflow(workspaceId, {
    key: `${label}-live-lease`,
    nodes: [
      {
        key: "live",
        role: "coder",
        title: "Live attempt",
        maxAttempts: 2,
        retryDelayMs: 0,
      },
    ],
  });
  const expiredClaim = await store.claimReadyTask({
    workspaceId,
    workflowId: expiredWorkflow.id,
    workerId: worker.id,
    roles: ["coder"],
    leaseSeconds: 30,
  });
  const liveClaim = await store.claimReadyTask({
    workspaceId,
    workflowId: liveWorkflow.id,
    workerId: worker.id,
    roles: ["coder"],
    leaseSeconds: 30,
  });
  assert.ok(expiredClaim?.attempt?.id);
  assert.ok(liveClaim?.attempt?.id);
  await forceExpiredLease(store, expiredClaim.attempt.id);

  const discovered = await store.listWorkspaceIdsWithExpiredAttempts(100);
  assert.ok(discovered.includes(workspaceId));
  const reclaimed = await store.reclaimExpiredAttempts(workspaceId, 10);
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].attemptId, expiredClaim.attempt.id);

  const liveAttempt = await store.getTaskAttempt(
    workspaceId,
    liveWorkflow.id,
    liveClaim.attempt.id,
  );
  assert.equal(liveAttempt.status, "running");
  const reclaimedWorkflow = await store.getWorkflow(
    workspaceId,
    expiredWorkflow.id,
  );
  assert.equal(reclaimedWorkflow.tasks[0].status, "queued");
  const events = await store.listEventsAfter(
    workspaceId,
    expiredWorkflow.id,
    0,
    100,
  );
  assert.ok(events.some((event) => event.type === "task.lease_expired"));

  await store.completeAttempt({
    workspaceId,
    workflowId: liveWorkflow.id,
    attemptId: liveClaim.attempt.id,
    workerId: worker.id,
    leaseToken: liveClaim.attempt.leaseToken,
    output: { status: "live lease completed" },
  });
  const retry = await store.claimReadyTask({
    workspaceId,
    workflowId: expiredWorkflow.id,
    workerId: worker.id,
    roles: ["coder"],
    leaseSeconds: 30,
  });
  assert.equal(retry.attempt.number, 2);
  await store.completeAttempt({
    workspaceId,
    workflowId: expiredWorkflow.id,
    attemptId: retry.attempt.id,
    workerId: worker.id,
    leaseToken: retry.attempt.leaseToken,
    output: { status: "retried after expiry" },
  });
}

async function forceExpiredLease(store, attemptId) {
  if (store.pool?.query) {
    await store.pool.query(
      `UPDATE task_attempts
       SET lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE id = $1`,
      [attemptId],
    );
    return;
  }
  if (store.store?.db?.prepare) {
    store.store.db
      .prepare(
        `UPDATE task_attempts
         SET lease_expires_at = ?
         WHERE id = ?`,
      )
      .run(new Date(Date.now() - 1_000).toISOString(), attemptId);
    return;
  }
  throw new Error("The test store does not expose lease state.");
}

function postgresUrlWithSchema(connectionString, schema) {
  const url = new URL(connectionString);
  url.searchParams.set("options", `-c search_path=${schema},public`);
  return url.toString();
}

async function runtimeTransaction(pool, workspaceId, operation) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('tandem.workspace_id', $1, true)",
      [workspaceId],
    );
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
