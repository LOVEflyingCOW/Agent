import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import {
  executeModelEffect,
  modelEffectOperationKey,
  modelEffectRequestHash,
} from "./distributed/model-effect.mjs";
import {
  PostgresWorkflowStore,
} from "./distributed/postgres-workflow-store.mjs";
import { applyDistributedSchema } from "./distributed/schema.mjs";
import { SqliteWorkflowStore } from "./distributed/sqlite-workflow-store.mjs";
import {
  requestChatCompletion,
  resolveProviderConfig,
} from "./provider.mjs";

const postgresUrl = process.env.TANDEM_TEST_POSTGRES_URL;

test("SQLite effect outbox survives lease recovery", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tandem-effect-sqlite-"));
  const store = new SqliteWorkflowStore(path.join(root, "tandem.sqlite"));
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  await assertEffectContract(store, "sqlite");
});

test(
  "PostgreSQL effect outbox survives lease recovery",
  { skip: !postgresUrl },
  async (t) => {
    const schema = `tandem_effect_${randomBytes(6).toString("hex")}`;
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
      max: 6,
    });
    t.after(async () => pool.end());
    await applyDistributedSchema(pool);
    await assertEffectContract(new PostgresWorkflowStore({ pool }), "postgres");
  },
);

async function assertEffectContract(store, label) {
  const workspaceId = `ws-effect-${randomUUID()}`;
  await store.createWorkspace({
    id: workspaceId,
    name: `${label} effect fixture`,
    repositoryKey: `effect-${label}`,
  });
  const workflowId = `workflow-${randomUUID()}`;
  const taskId = `task-${randomUUID()}`;
  const operationKey = modelEffectOperationKey(workflowId, taskId);
  const messages = [
    { role: "system", content: "Return a short smoke result." },
    { role: "user", content: `Effect contract ${label}.` },
  ];
  const receiver = await startIdempotentReceiver();
  try {
    const provider = resolveProviderConfig({
      TANDEM_MODEL_PROVIDER: "compatible",
      TANDEM_MODEL: `effect-${label}`,
      TANDEM_MODEL_BASE_URL: receiver.baseUrl,
    });
    const requestHash = modelEffectRequestHash(provider, messages);
    const first = await store.claimEffect({
      workspaceId,
      operationKey,
      operationType: "model.chat",
      requestHash,
      ownerToken: "first-owner",
      leaseMs: 120,
    });
    assert.equal(first.owner, true);
    assert.equal(first.record.attemptCount, 1);

    const duplicate = await store.claimEffect({
      workspaceId,
      operationKey,
      operationType: "model.chat",
      requestHash,
      ownerToken: "duplicate-owner",
      leaseMs: 120,
    });
    assert.equal(duplicate.owner, false);
    assert.equal(duplicate.record.status, "in_flight");

    await assert.rejects(
      () =>
        store.claimEffect({
          workspaceId,
          operationKey,
          operationType: "model.chat",
          requestHash: "f".repeat(64),
          ownerToken: "conflict-owner",
          leaseMs: 120,
        }),
      (error) => error.status === 409 && /different request/i.test(error.message),
    );
    await assert.rejects(
      () =>
        store.claimEffect({
          workspaceId,
          operationKey,
          operationType: "model.embedding",
          requestHash,
          ownerToken: "type-conflict-owner",
          leaseMs: 120,
        }),
      (error) =>
        error.status === 409 && /different operation type/i.test(error.message),
    );

    const firstExternal = await requestChatCompletion({
      config: provider,
      messages,
      idempotencyKey: operationKey,
    });
    assert.match(firstExternal.message.content, /accepted/u);
    assert.equal(receiver.acceptedCount(), 1);
    assert.deepEqual(receiver.requestKeys(), [operationKey]);

    // Simulate a process crash after the receiver committed but before the
    // completion record was written. No completeEffect call is made here.
    await sleep(220);
    const recovered = await executeModelEffect({
      store,
      workspaceId,
      workflowId,
      taskId,
      provider,
      messages,
      leaseMs: 500,
    });
    assert.equal(recovered.replayed, false);
    assert.equal(recovered.effect.attemptCount, 2);
    assert.match(recovered.response.message.content, /accepted/u);
    assert.equal(receiver.acceptedCount(), 1);
    assert.equal(receiver.requestCount(), 2);

    const cached = await executeModelEffect({
      store,
      workspaceId,
      workflowId,
      taskId,
      provider,
      messages,
      leaseMs: 500,
    });
    assert.equal(cached.replayed, true);
    assert.deepEqual(cached.response, recovered.response);
    assert.equal(receiver.acceptedCount(), 1);
    assert.equal(receiver.requestCount(), 2);

    const persisted = await store.getEffect(workspaceId, operationKey);
    assert.equal(persisted.status, "succeeded");
    assert.equal(persisted.attemptCount, 2);

    const retryableKey = `${operationKey}:retryable`;
    const retryHash = "a".repeat(64);
    const retryClaim = await store.claimEffect({
      workspaceId,
      operationKey: retryableKey,
      operationType: "model.chat",
      requestHash: retryHash,
      ownerToken: "retry-owner-1",
      leaseMs: 500,
    });
    assert.equal(retryClaim.owner, true);
    await store.failEffect({
      workspaceId,
      operationKey: retryableKey,
      ownerToken: "retry-owner-1",
      error: "provider unavailable",
    });
    const retryClaimAgain = await store.claimEffect({
      workspaceId,
      operationKey: retryableKey,
      operationType: "model.chat",
      requestHash: retryHash,
      ownerToken: "retry-owner-2",
      leaseMs: 500,
    });
    assert.equal(retryClaimAgain.owner, true);
    assert.equal(retryClaimAgain.record.attemptCount, 2);
  } finally {
    await receiver.close();
  }
}

async function startIdempotentReceiver() {
  const accepted = new Map();
  const requests = [];
  const server = createServer((request, response) => {
    const key = String(request.headers["idempotency-key"] || "").trim();
    requests.push(key);
    request.resume();
    request.once("end", () => {
      if (!key) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "missing key" } }));
        return;
      }
      if (!accepted.has(key)) {
        accepted.set(key, {
          id: `chatcmpl-${accepted.size + 1}`,
          object: "chat.completion",
          model: "effect-receiver",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: `accepted once for ${key}`,
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 8,
            completion_tokens: 5,
            total_tokens: 13,
          },
        });
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(accepted.get(key)));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The idempotent receiver did not bind to a TCP port.");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    acceptedCount: () => accepted.size,
    requestCount: () => requests.length,
    requestKeys: () => [...requests],
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
