import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspaceStore, ApiError } from "./database.mjs";
import { hashToken } from "./auth.mjs";
import { runDurableTaskWorkflow } from "./task-runtime.mjs";
import {
  createTestStore,
  createWorkflow,
  createWorkspace,
  expireAttempt,
  makeTaskAvailable,
  taskNode,
  workspaceState,
} from "./durable-runtime-test-support.mjs";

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
