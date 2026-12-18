import { createHash, randomUUID } from "node:crypto";
import { WorkspaceStore } from "../database.mjs";
import { normalizeGraph } from "./postgres-workflow-store.mjs";

export class SqliteWorkflowStore {
  constructor(databasePath, options = {}) {
    this.store = options.store || new WorkspaceStore(databasePath, options);
    this.rateLimits = new Map();
    this.streamLeases = new Map();
    this.idempotency = new Map();
    this.effects = new Map();
    this.repositoryChangesets = new Map();
    this.repositoryOperationKeys = new Map();
    this.sandboxJobs = new Map();
    this.sandboxOperationKeys = new Map();
    this.modelAudits = new Map();
    this.ownsStore = !options.store;
  }

  async health() {
    return {
      ...this.store.getDatabaseHealth(),
      store: "sqlite",
    };
  }

  async createWorkspace(input) {
    const id = String(input?.id || "").trim();
    if (!id) throw new Error("workspaceId is required.");
    const existing = this.store.get(id);
    if (existing) return existing;
    const owner = this.ensureRuntimeOwner();
    return this.store.createWorkspace({
      id,
      name: input?.name || id,
      repositoryKey: input?.repositoryKey || id,
      ownerUserId: owner.id,
      state: {
        schemaVersion: 1,
        activeConversationId: "",
        conversations: [],
        agents: [],
        workflows: [],
        projects: [],
        library: [],
        settings: {},
      },
    });
  }

  async getWorkspace(workspaceId) {
    return this.store.get(workspaceId);
  }

  async createWorker(input) {
    const worker = this.store.createWorker(input.workspaceId, {
      id: input.id,
      name: input.name,
      tokenHash: input.tokenHash,
      capabilities: {
        roles: input.roles,
        maxConcurrency: input.capacity || 1,
        sandbox: input.sandboxMode || "container",
      },
    });
    return toDistributedWorker(worker);
  }

  async getWorkerByTokenHash(tokenHash) {
    const worker = this.store.getWorkerByTokenHashGlobal(tokenHash);
    return worker ? toDistributedWorker(worker) : null;
  }

  async heartbeatWorker(workerId, workspaceId) {
    return toDistributedWorker(
      this.store.heartbeatWorker(workspaceId, workerId, {}),
    );
  }

  async listWorkers(workspaceId) {
    return this.store.listWorkers(workspaceId).map(toDistributedWorker);
  }

  async disableWorker(workspaceId, workerId) {
    const disabled = this.store.disableWorker(workspaceId, workerId);
    if (!disabled) return null;
    return toDistributedWorker(
      this.store.getWorkerById(workspaceId, workerId),
    );
  }

  async createWorkflow(workspaceId, input) {
    const graph = normalizeGraph(input);
    return this.store.createAgentWorkflow(workspaceId, {
      ...graph,
      agentRunId: input?.agentRunId,
    });
  }

  async getWorkflow(workspaceId, workflowId) {
    return this.store.getAgentWorkflow(workspaceId, workflowId);
  }

  async listWorkflows(workspaceId, limit = 20) {
    return this.store.listAgentWorkflows(workspaceId, limit);
  }

  async claimReadyTask(input) {
    if (input?.workspaceId) {
      return input.workflowId
        ? this.store.claimReadyAgentTask(input.workspaceId, input.workflowId, {
            workerId: input.workerId,
            roles: input.roles,
            leaseSeconds: input.leaseSeconds,
          })
        : this.store.claimNextReadyAgentTask(input.workspaceId, input);
    }
    if (!input?.workspaceId) {
      throw new Error("SQLite claims require workspaceId.");
    }
    return null;
  }

  async heartbeatAttempt(input) {
    const attempt = this.store.heartbeatAgentTaskLease(
      input.workspaceId,
      input.workflowId,
      input.attemptId,
      input.leaseToken,
      {
        workerId: input.workerId,
        leaseSeconds: input.leaseSeconds,
      },
    );
    const workflow = this.store.getAgentWorkflow(
      input.workspaceId,
      input.workflowId,
    );
    return {
      attemptId: attempt.id,
      leaseExpiresAt: attempt.leaseExpiresAt,
      cancelRequested: workflow?.status === "cancelled",
    };
  }

  async completeAttempt(input) {
    const completed = this.store.completeAgentTaskAttempt(
      input.workspaceId,
      input.workflowId,
      input.attemptId,
      input.leaseToken,
      { output: input.output, workerId: input.workerId },
    );
    const workflow = this.store.reconcileAgentWorkflowStatus(
      input.workspaceId,
      input.workflowId,
    );
    return { ...completed, workflow };
  }

  async failAttempt(input) {
    const failed = this.store.failAgentTaskAttempt(
      input.workspaceId,
      input.workflowId,
      input.attemptId,
      input.leaseToken,
      {
        error: input.error,
        cancelled: input.cancelled,
        workerId: input.workerId,
      },
    );
    const workflow = this.store.reconcileAgentWorkflowStatus(
      input.workspaceId,
      input.workflowId,
    );
    return { ...failed, workflow };
  }

  async reclaimExpiredAttempts(workspaceId, limit = 50) {
    const normalizedWorkspaceId = String(workspaceId || "").trim();
    if (!normalizedWorkspaceId) {
      throw new Error("workspaceId is required.");
    }
    const expired = this.store.expireAgentTaskLeases(
      normalizedWorkspaceId,
      null,
      limit,
    );
    return expired.map((item) => ({
      ...item,
      workflow: this.store.reconcileAgentWorkflowStatus(
        normalizedWorkspaceId,
        item.workflowId,
      ),
    }));
  }

  async listWorkspaceIdsWithExpiredAttempts(limit = 100) {
    return this.store.listWorkspaceIdsWithExpiredAgentAttempts(limit);
  }

  async cancelWorkflow(workspaceId, workflowId, reason) {
    return this.store.cancelAgentWorkflow(workspaceId, workflowId, reason);
  }

  async resumeWorkflow(workspaceId, workflowId) {
    return this.store.resumeAgentWorkflow(workspaceId, workflowId);
  }

  async appendEvent(workspaceId, workflowId, input) {
    return this.store.appendAgentWorkflowEvent(workspaceId, workflowId, input);
  }

  async listEventsAfter(workspaceId, workflowId, after, limit) {
    return this.store.listAgentWorkflowEvents(
      workspaceId,
      workflowId,
      after,
      limit,
    );
  }

  async listEventsForWorkspace(workspaceId, afterEventId = 0, limit = 250) {
    const workflows = this.store.listAgentWorkflows(workspaceId, 100);
    const events = workflows.flatMap((workflow) =>
      this.store
        .listAgentWorkflowEvents(workspaceId, workflow.id, 0, 2_000)
        .map((event) => ({
          ...event,
          eventId: Number(event.sequence),
          workspaceId,
          workflowId: workflow.id,
        })),
    );
    return events
      .filter((event) => event.eventId > afterEventId)
      .sort((left, right) => left.eventId - right.eventId)
      .slice(0, limit);
  }

  async getTaskAttempt(workspaceId, workflowId, attemptId) {
    return this.store.getTaskAttempt(workspaceId, workflowId, attemptId);
  }

  async claimRepositoryChangeset(input) {
    const operationIndex = `${input.workspaceId}\0${input.operationKey}`;
    const existingId = this.repositoryOperationKeys.get(operationIndex);
    if (existingId) {
      const existing = this.repositoryChangesets.get(existingId);
      const sameChanges =
        JSON.stringify(existing.changes) === JSON.stringify(input.changes);
      if (
        !existing ||
        existing.baselineHash !== input.baselineHash ||
        !sameChanges
      ) {
        throw new Error(
          "The repository operation key was reused with a different request.",
        );
      }
      return { owner: false, changeset: structuredClone(existing) };
    }
    const id = String(input.id || randomUUID());
    const changeset = {
      id,
      workspaceId: input.workspaceId,
      operationKey: input.operationKey,
      baselineHash: input.baselineHash,
      changes: structuredClone(input.changes || []),
      status: "running",
      result: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    this.repositoryChangesets.set(id, changeset);
    this.repositoryOperationKeys.set(operationIndex, id);
    return { owner: true, changeset: structuredClone(changeset) };
  }

  async completeRepositoryChangeset(input) {
    const changeset = this.repositoryChangesets.get(input.id);
    if (!changeset || changeset.workspaceId !== input.workspaceId) {
      throw new Error("Repository changeset not found.");
    }
    changeset.status = String(input.status);
    changeset.result = structuredClone(input.result ?? {});
    changeset.completedAt = new Date().toISOString();
    return structuredClone(changeset);
  }

  async getRepositoryChangeset(workspaceId, id) {
    const changeset = this.repositoryChangesets.get(id);
    return changeset?.workspaceId === workspaceId
      ? structuredClone(changeset)
      : null;
  }

  async createSandboxJob(input) {
    const operationIndex = `${input.workspaceId}\0${input.operationKey}`;
    const existingId = this.sandboxOperationKeys.get(operationIndex);
    if (existingId) {
      const existing = this.sandboxJobs.get(existingId);
      if (
        !existing ||
        JSON.stringify(existing.command) !== JSON.stringify(input.command)
      ) {
        throw new Error(
          "The sandbox operation key was reused with a different request.",
        );
      }
      return { created: false, job: structuredClone(existing) };
    }
    const id = String(input.id || randomUUID());
    const job = {
      id,
      workspaceId: input.workspaceId,
      workerId: input.workerId,
      attemptId: input.attemptId,
      operationKey: input.operationKey,
      imageDigest: input.imageDigest,
      command: structuredClone(input.command || []),
      status: "queued",
      containerName: null,
      result: null,
      cleanup: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    this.sandboxJobs.set(id, job);
    this.sandboxOperationKeys.set(operationIndex, id);
    return { created: true, job: structuredClone(job) };
  }

  async updateSandboxJob(input) {
    const job = this.sandboxJobs.get(input.id);
    if (!job || job.workspaceId !== input.workspaceId) {
      throw new Error("Sandbox job not found.");
    }
    if (input.status !== undefined) job.status = String(input.status);
    if (input.containerName !== undefined) {
      job.containerName = input.containerName;
    }
    if (input.result !== undefined) job.result = structuredClone(input.result);
    if (input.cleanup !== undefined) job.cleanup = structuredClone(input.cleanup);
    if (["completed", "failed", "cancelled"].includes(job.status)) {
      job.completedAt = job.completedAt || new Date().toISOString();
    }
    return structuredClone(job);
  }

  async getSandboxJob(workspaceId, id) {
    const job = this.sandboxJobs.get(id);
    return job?.workspaceId === workspaceId ? structuredClone(job) : null;
  }

  async createModelAudit(input) {
    const audit = {
      id: String(input.id || randomUUID()),
      workspaceId: input.workspaceId,
      workerId: input.workerId,
      workflowId: input.workflowId,
      attemptId: input.attemptId,
      provider: input.provider,
      model: input.model,
      status: "running",
      traceId: input.traceId || null,
      inputChars: Number(input.inputChars || 0),
      outputChars: 0,
      usage: null,
      error: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    this.modelAudits.set(audit.id, audit);
    return structuredClone(audit);
  }

  async completeModelAudit(input) {
    const audit = this.modelAudits.get(input.id);
    if (!audit || audit.workspaceId !== input.workspaceId) {
      throw new Error("Model audit not found.");
    }
    audit.status = input.status === "failed" ? "failed" : "completed";
    audit.outputChars = Number(input.outputChars || 0);
    audit.usage = input.usage ?? null;
    audit.error = input.error || null;
    audit.completedAt = new Date().toISOString();
    return structuredClone(audit);
  }

  async listDeadLetters(workspaceId, limit = 100) {
    return this.store.listDeadLetters(workspaceId, limit);
  }

  async consumeRateLimit({ workspaceId, bucketKey, limit, windowMs }) {
    const now = Date.now();
    const scopedBucketKey = `${workspaceId || ""}\0${bucketKey}`;
    let bucket = this.rateLimits.get(scopedBucketKey);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      this.rateLimits.set(scopedBucketKey, bucket);
    }
    bucket.count += 1;
    return {
      allowed: bucket.count <= limit,
      limit,
      remaining: Math.max(0, limit - bucket.count),
      resetAt: new Date(bucket.resetAt).toISOString(),
    };
  }

  async acquireStreamLease({
    workspaceId,
    ownerId,
    workflowId = null,
    maxStreams = 1_000,
    ttlMs = 90_000,
  }) {
    const now = Date.now();
    for (const [id, lease] of this.streamLeases) {
      if (lease.expiresAt <= now) this.streamLeases.delete(id);
    }
    const active = [...this.streamLeases.values()].filter(
      (lease) => lease.workspaceId === workspaceId,
    );
    if (active.length >= maxStreams) {
      throw storeError(429, "The stream admission limit was reached.");
    }
    const id = randomUUID();
    const lease = {
      id,
      workspaceId,
      ownerId,
      workflowId,
      expiresAt: now + ttlMs,
    };
    this.streamLeases.set(id, lease);
    return {
      id,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(lease.expiresAt).toISOString(),
    };
  }

  async releaseStreamLease(workspaceId, leaseId) {
    const lease = this.streamLeases.get(leaseId);
    if (lease?.workspaceId === workspaceId) this.streamLeases.delete(leaseId);
  }

  async claimIdempotencyKey(input) {
    const operationKey = String(input?.operationKey || "").trim();
    const operationType = String(input?.operationType || "").trim();
    if (!operationKey || !operationType) {
      throw storeError(400, "Idempotency operation fields are required.");
    }
    const key = `${input.workspaceId}\0${operationKey}`;
    const requestHash = requiredIdempotencyHash(input.requestHash);
    if (this.idempotency.has(key)) {
      const record = this.idempotency.get(key);
      assertIdempotencyIdentity(
        record,
        operationType,
        requestHash,
      );
      return { owner: false, record };
    }
    const record = {
      workspaceId: input.workspaceId,
      operationKey,
      operationType,
      requestHash,
      status: "running",
      result: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    this.idempotency.set(key, record);
    return { owner: true, record };
  }

  async completeIdempotencyKey(input) {
    const key = `${input.workspaceId}\0${input.operationKey}`;
    const record = this.idempotency.get(key);
    if (!record) return null;
    if (input.operationType || input.requestHash) {
      assertIdempotencyIdentity(
        record,
        input.operationType || record.operationType,
        input.requestHash
          ? requiredIdempotencyHash(input.requestHash)
          : record.requestHash,
      );
    }
    record.status = input.status === "failed" ? "failed" : "completed";
    record.result = input.result ?? {};
    record.completedAt = new Date().toISOString();
    return record;
  }

  async claimEffect(input) {
    const operationKey = String(input?.operationKey || "").trim();
    const operationType = String(input?.operationType || "").trim();
    const requestHash = String(input?.requestHash || "").trim().toLowerCase();
    const ownerToken =
      String(input?.ownerToken || "").trim() || randomUUID();
    if (!operationKey || !operationType) {
      throw storeError(400, "Effect operation fields are required.");
    }
    if (!/^[a-f0-9]{64}$/.test(requestHash)) {
      throw storeError(400, "The effect request hash is invalid.");
    }
    const leaseMs = clampInteger(input?.leaseMs, 100, 900_000, 90_000);
    const key = `${input.workspaceId}\0${operationKey}`;
    const now = Date.now();
    const existing = this.effects.get(key);
    if (existing) {
      if (existing.operationType !== operationType) {
        throw storeError(
          409,
          "The effect operation key was reused with a different operation type.",
        );
      }
      if (existing.requestHash !== requestHash) {
        throw storeError(
          409,
          "The effect operation key was reused with a different request.",
        );
      }
      if (existing.status === "succeeded") {
        return { owner: false, record: structuredClone(existing) };
      }
      if (
        existing.status === "in_flight" &&
        Date.parse(existing.leaseExpiresAt || "") > now
      ) {
        return { owner: false, record: structuredClone(existing) };
      }
      existing.status = "in_flight";
      existing.ownerToken = ownerToken;
      existing.leaseExpiresAt = new Date(now + leaseMs).toISOString();
      existing.attemptCount += 1;
      existing.result = null;
      existing.error = null;
      existing.updatedAt = new Date(now).toISOString();
      existing.completedAt = null;
      return { owner: true, record: structuredClone(existing) };
    }
    const stamp = new Date(now).toISOString();
    const record = {
      workspaceId: input.workspaceId,
      operationKey,
      operationType,
      requestHash,
      status: "in_flight",
      ownerToken,
      leaseExpiresAt: new Date(now + leaseMs).toISOString(),
      attemptCount: 1,
      result: null,
      error: null,
      createdAt: stamp,
      updatedAt: stamp,
      completedAt: null,
    };
    this.effects.set(key, record);
    return { owner: true, record: structuredClone(record) };
  }

  async completeEffect(input) {
    const operationKey = String(input?.operationKey || "").trim();
    const key = `${input.workspaceId}\0${operationKey}`;
    const record = this.effects.get(key);
    if (!record) {
      throw storeError(409, "The effect record was not found.");
    }
    if (record.status === "succeeded") {
      return structuredClone(record);
    }
    if (
      record.status !== "in_flight" ||
      record.ownerToken !== input.ownerToken
    ) {
      throw storeError(
        409,
        "The effect lease is no longer owned by this request.",
      );
    }
    const stamp = new Date().toISOString();
    record.status = "succeeded";
    record.result = structuredClone(input.result ?? {});
    record.ownerToken = null;
    record.leaseExpiresAt = null;
    record.error = null;
    record.updatedAt = stamp;
    record.completedAt = stamp;
    return structuredClone(record);
  }

  async failEffect(input) {
    const operationKey = String(input?.operationKey || "").trim();
    const key = `${input.workspaceId}\0${operationKey}`;
    const record = this.effects.get(key);
    if (!record) {
      throw storeError(409, "The effect record was not found.");
    }
    if (record.status === "succeeded") {
      return structuredClone(record);
    }
    if (
      record.status !== "in_flight" ||
      record.ownerToken !== input.ownerToken
    ) {
      throw storeError(
        409,
        "The effect lease is no longer owned by this request.",
      );
    }
    const stamp = new Date().toISOString();
    record.status = "failed";
    record.error = input.error ? String(input.error).slice(0, 8_000) : null;
    record.ownerToken = null;
    record.leaseExpiresAt = null;
    record.updatedAt = stamp;
    record.completedAt = stamp;
    return structuredClone(record);
  }

  async getEffect(workspaceId, operationKey) {
    const record = this.effects.get(`${workspaceId}\0${operationKey}`);
    return record ? structuredClone(record) : null;
  }

  async close() {
    if (this.ownsStore) this.store.close();
  }

  ensureRuntimeOwner() {
    const email = "distributed-runtime@local.invalid";
    const existing = this.store.getUserCredentials(email);
    if (existing) return existing;
    return this.store.createUser({
      email,
      displayName: "Distributed Runtime",
      passwordHash: "disabled-local-runtime-account",
    });
  }
}

export function hashWorkerToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

function toDistributedWorker(worker) {
  if (!worker) return null;
  const capabilities =
    worker.capabilities && typeof worker.capabilities === "object"
      ? worker.capabilities
      : {};
  return {
    id: worker.id,
    workspaceId: worker.workspaceId,
    name: worker.name,
    roles: Array.isArray(capabilities.roles) ? [...capabilities.roles] : [],
    sandboxMode:
      capabilities.sandbox === "container" ? "container" : "process-only",
    capacity: Number(capabilities.maxConcurrency || 1),
    lastHeartbeatAt: worker.lastHeartbeatAt,
    createdAt: worker.createdAt,
    disabledAt: worker.disabledAt,
  };
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function storeError(status, message) {
  return Object.assign(new Error(message), { status });
}

function requiredIdempotencyHash(value) {
  const hash = String(value || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw storeError(400, "The idempotency request hash is invalid.");
  }
  return hash;
}

function assertIdempotencyIdentity(record, operationType, requestHash) {
  if (!record) {
    throw storeError(404, "The idempotency record was not found.");
  }
  if (record.operationType !== operationType) {
    throw storeError(
      409,
      "The idempotency key was reused with a different operation type.",
    );
  }
  if (record.requestHash !== requestHash) {
    throw storeError(
      409,
      "The idempotency key was reused with a different request.",
    );
  }
}
