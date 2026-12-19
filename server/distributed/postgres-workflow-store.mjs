import {
  implCreateWorker,
  implCreateWorkspace,
  implDisableWorker,
  implGetWorkerByTokenHash,
  implGetWorkspace,
  implHealth,
  implHeartbeatWorker,
  implListWorkers,
} from "./postgres-store/workspaces-workers.mjs";
import {
  implClaimReadyTask,
  implCompleteAttempt,
  implCreateWorkflow,
  implFailAttempt,
  implGetWorkflow,
  implHeartbeatAttempt,
  implListWorkflows,
} from "./postgres-store/workflows-attempts.mjs";
import {
  implAppendEvent,
  implCancelWorkflow,
  implGetTaskAttempt,
  implListEventsAfter,
  implListEventsForWorkspace,
  implListWorkspaceIdsWithExpiredAttempts,
  implReclaimExpiredAttempts,
  implResumeWorkflow,
} from "./postgres-store/workflow-recovery.mjs";
import {
  implClaimRepositoryChangeset,
  implCompleteModelAudit,
  implCompleteRepositoryChangeset,
  implCreateModelAudit,
  implCreateSandboxJob,
  implGetRepositoryChangeset,
  implGetSandboxJob,
  implUpdateSandboxJob,
} from "./postgres-store/repository-sandbox.mjs";
import {
  implAcquireStreamLease,
  implClaimEffect,
  implClaimIdempotencyKey,
  implCompleteEffect,
  implCompleteIdempotencyKey,
  implConsumeRateLimit,
  implFailEffect,
  implGetEffect,
  implListDeadLetters,
  implReleaseStreamLease,
} from "./postgres-store/coordination.mjs";

export {
  DistributedStoreError,
  normalizeGraph,
  sha256,
} from "./postgres-store/helpers.mjs";

export class PostgresWorkflowStore {
  constructor({ pool, now = () => new Date() }) {
    if (!pool || typeof pool.connect !== "function") {
      throw new Error("The PostgreSQL workflow store requires a connection pool.");
    }
    this.pool = pool;
    this.now = now;
  }

  async withTransaction(operation, options = {}) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (options.workspaceId) {
        await client.query(
          "SELECT set_config('tandem.workspace_id', $1, true)",
          [options.workspaceId],
        );
      }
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

  async health() {
    return implHealth(this);
  }

  async createWorkspace(input) {
    return implCreateWorkspace(this, input);
  }

  async getWorkspace(workspaceId) {
    return implGetWorkspace(this, workspaceId);
  }

  async createWorker(input) {
    return implCreateWorker(this, input);
  }

  async getWorkerByTokenHash(tokenHash) {
    return implGetWorkerByTokenHash(this, tokenHash);
  }

  async heartbeatWorker(workerId, workspaceId) {
    return implHeartbeatWorker(this, workerId, workspaceId);
  }

  async listWorkers(workspaceId) {
    return implListWorkers(this, workspaceId);
  }

  async disableWorker(workspaceId, workerId) {
    return implDisableWorker(this, workspaceId, workerId);
  }

  async createWorkflow(workspaceId, input) {
    return implCreateWorkflow(this, workspaceId, input);
  }

  async getWorkflow(workspaceId, workflowId) {
    return implGetWorkflow(this, workspaceId, workflowId);
  }

  async listWorkflows(workspaceId, limit = 20) {
    return implListWorkflows(this, workspaceId, limit);
  }

  async claimReadyTask(input) {
    return implClaimReadyTask(this, input);
  }

  async heartbeatAttempt(input) {
    return implHeartbeatAttempt(this, input);
  }

  async completeAttempt(input) {
    return implCompleteAttempt(this, input);
  }

  async failAttempt(input) {
    return implFailAttempt(this, input);
  }

  async reclaimExpiredAttempts(workspaceId, limit = 50) {
    return implReclaimExpiredAttempts(this, workspaceId, limit);
  }

  async listWorkspaceIdsWithExpiredAttempts(limit = 100) {
    return implListWorkspaceIdsWithExpiredAttempts(this, limit);
  }

  async cancelWorkflow(workspaceId, workflowId, reason = "Workflow cancelled.") {
    return implCancelWorkflow(this, workspaceId, workflowId, reason);
  }

  async resumeWorkflow(workspaceId, workflowId) {
    return implResumeWorkflow(this, workspaceId, workflowId);
  }

  async appendEvent(workspaceId, workflowId, input) {
    return implAppendEvent(this, workspaceId, workflowId, input);
  }

  async listEventsAfter(workspaceId, workflowId, after = 0, limit = 500) {
    return implListEventsAfter(this, workspaceId, workflowId, after, limit);
  }

  async listEventsForWorkspace(workspaceId, afterEventId = 0, limit = 250) {
    return implListEventsForWorkspace(this, workspaceId, afterEventId, limit);
  }

  async getTaskAttempt(workspaceId, workflowId, attemptId) {
    return implGetTaskAttempt(this, workspaceId, workflowId, attemptId);
  }

  async claimRepositoryChangeset(input) {
    return implClaimRepositoryChangeset(this, input);
  }

  async completeRepositoryChangeset(input) {
    return implCompleteRepositoryChangeset(this, input);
  }

  async getRepositoryChangeset(workspaceId, id) {
    return implGetRepositoryChangeset(this, workspaceId, id);
  }

  async createSandboxJob(input) {
    return implCreateSandboxJob(this, input);
  }

  async updateSandboxJob(input) {
    return implUpdateSandboxJob(this, input);
  }

  async getSandboxJob(workspaceId, id) {
    return implGetSandboxJob(this, workspaceId, id);
  }

  async createModelAudit(input) {
    return implCreateModelAudit(this, input);
  }

  async completeModelAudit(input) {
    return implCompleteModelAudit(this, input);
  }

  async listDeadLetters(workspaceId, limit = 100) {
    return implListDeadLetters(this, workspaceId, limit);
  }

  async consumeRateLimit({
    workspaceId,
    bucketKey,
    limit,
    windowMs,
  }) {
    return implConsumeRateLimit(this, arguments[0]);
  }

  async acquireStreamLease({
    workspaceId,
    ownerId,
    workflowId = null,
    maxStreams = 1000,
    ttlMs = 90_000,
  }) {
    return implAcquireStreamLease(this, arguments[0]);
  }

  async releaseStreamLease(workspaceId, leaseId) {
    return implReleaseStreamLease(this, workspaceId, leaseId);
  }

  async claimIdempotencyKey({
    workspaceId,
    operationKey,
    operationType,
    requestHash,
  }) {
    return implClaimIdempotencyKey(this, arguments[0]);
  }

  async completeIdempotencyKey({
    workspaceId,
    operationKey,
    operationType,
    requestHash,
    result,
    status = "completed",
  }) {
    return implCompleteIdempotencyKey(this, arguments[0]);
  }

  async claimEffect(input) {
    return implClaimEffect(this, input);
  }

  async completeEffect(input) {
    return implCompleteEffect(this, input);
  }

  async failEffect(input) {
    return implFailEffect(this, input);
  }

  async getEffect(workspaceId, operationKey) {
    return implGetEffect(this, workspaceId, operationKey);
  }
}
