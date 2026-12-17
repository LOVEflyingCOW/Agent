import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSandboxBroker } from "./distributed/sandbox-broker.mjs";

test("sandbox broker preserves its ownership token across job updates", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-sandbox-broker-"));
  const calls = {
    create: null,
    update: null,
  };
  const job = {
    id: "sandbox-job-1",
    workspaceId: "workspace-1",
    status: "queued",
  };
  const store = {
    async health() {
      return { ok: true, store: "fixture" };
    },
    async createSandboxJob(input) {
      calls.create = input;
      return { created: true, recovered: false, job };
    },
    async heartbeatAttempt() {
      return { cancelRequested: true };
    },
    async updateSandboxJob(input) {
      calls.update = input;
      assert.equal(input.ownerToken, calls.create.ownerToken);
      return { ...job, status: input.status, result: input.result };
    },
  };
  const broker = createSandboxBroker({
    store,
    internalToken: "broker-test-token",
    snapshotRoot: path.join(root, "snapshots"),
    workRoot: path.join(root, "work"),
    allowedImages: [
      "node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8",
    ],
    runtime: "fixture-runtime",
    logger: { error() {} },
  });
  const server = broker.app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  t.after(async () => {
    await broker.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const address = server.address();
  assert.equal(typeof address, "object");
  const response = await fetch(
    `http://127.0.0.1:${address.port}/internal/sandbox/jobs`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer broker-test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        workspaceId: "workspace-1",
        workerId: "worker-1",
        workflowId: "workflow-1",
        attemptId: "attempt-1",
        leaseToken: "lease-token-1",
        operationKey: "sandbox-operation-1",
        imageDigest:
          "node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8",
        command: ["node", "-e", "process.exit(0)"],
      }),
    },
  );

  assert.equal(response.status, 409);
  assert.ok(calls.create?.ownerToken);
  assert.equal(calls.update?.ownerToken, calls.create.ownerToken);
  assert.equal(calls.update?.status, "cancelled");
});
