import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  bootstrapDistributed,
  parseBootstrapWorkers,
} from "./bootstrap.mjs";
import { SqliteWorkflowStore } from "./sqlite-workflow-store.mjs";

test("distributed bootstrap is idempotent and stores only token hashes", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-bootstrap-"));
  const store = new SqliteWorkflowStore(path.join(root, "tandem.sqlite"));
  t.after(async () => {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const workspaceId = `ws-${randomUUID()}`;
  const workers = [
    worker("worker-a", "researcher"),
    worker("worker-b", "coder"),
  ];
  const first = await bootstrapDistributed({
    store,
    workspaceId,
    workspaceName: "Bootstrap test",
    repositoryKey: "bootstrap-test",
    workers,
  });
  const second = await bootstrapDistributed({
    store,
    workspaceId,
    workspaceName: "Bootstrap test",
    repositoryKey: "bootstrap-test",
    workers,
  });

  assert.equal(first.workspace.id, workspaceId);
  assert.deepEqual(
    second.workers.map((item) => item.id),
    ["worker-a", "worker-b"],
  );
  const persisted = await store.getWorkerByTokenHash(hash(workers[0].token));
  assert.equal(persisted.id, "worker-a");
  assert.equal(JSON.stringify(second).includes(workers[0].token), false);
});

test("distributed bootstrap rejects duplicate worker credentials", async () => {
  const token = randomBytes(32).toString("base64url");
  const store = createRejectingStore();
  await assert.rejects(
    () =>
      bootstrapDistributed({
        store,
        workspaceId: "ws-bootstrap-duplicate",
        workers: [
          {
            id: "worker-a",
            name: "A",
            token,
            roles: ["researcher"],
          },
          {
            id: "worker-b",
            name: "B",
            token,
            roles: ["coder"],
          },
        ],
      }),
    /tokens must be distinct/,
  );
});

test("bootstrap worker parser resolves environment-backed secrets", () => {
  const token = randomBytes(32).toString("base64url");
  const parsed = parseBootstrapWorkers(
    JSON.stringify([
      {
        id: "worker-env",
        name: "Environment worker",
        tokenEnv: "WORKER_TEST_TOKEN",
        roles: ["reviewer"],
      },
    ]),
    { WORKER_TEST_TOKEN: token },
  );
  assert.equal(parsed[0].token, token);
});

function worker(id, role) {
  return {
    id,
    name: id,
    token: randomBytes(32).toString("base64url"),
    roles: [role],
    capacity: 2,
    sandboxMode: "container",
  };
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function createRejectingStore() {
  return {
    async createWorkspace(input) {
      return input;
    },
    async createWorker() {
      throw new Error("Worker creation should not be reached.");
    },
  };
}
