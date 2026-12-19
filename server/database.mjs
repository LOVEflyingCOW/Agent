import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations } from "./migrations.mjs";
import { clampInteger, isBusyError, sleepSync } from "./database/helpers.mjs";
import {
  implActivateUserMfaTotp,
  implAddWorkspaceMember,
  implClaimLegacyWorkspaces,
  implCleanupExpiredMfaChallenges,
  implCleanupExpiredSessions,
  implConsumeMfaRecoveryCode,
  implConsumeMfaTotpStep,
  implCountUsers,
  implCreateMfaLoginChallenge,
  implCreateSession,
  implCreateUser,
  implCreateWorkspace,
  implDisableUserMfaTotp,
  implGetSession,
  implGetUsageSummary,
  implGetUser,
  implGetUserCredentials,
  implGetUserMfaTotp,
  implGetWorkspaceMembership,
  implListAuditEvents,
  implListAuditEventsForUser,
  implListUsageEvents,
  implListWorkspaceMembers,
  implListWorkspacesForUser,
  implMarkSessionReauthenticated,
  implReconcileInterruptedRuns,
  implRecordAuditEvent,
  implRecordUsageEvent,
  implRemoveWorkspaceMember,
  implReplaceMfaRecoveryCodes,
  implRevokeAllUserSessions,
  implRevokeOtherSessions,
  implRevokeSession,
  implSavePendingUserMfaTotp,
  implVerifyMfaLoginChallenge,
} from "./database/auth-workspace.mjs";
import {
  implClaimAgentTaskInTransaction,
  implClaimNextReadyAgentTask,
  implClaimReadyAgentTask,
  implCompleteAgentTaskAttempt,
  implCreateAgentWorkflow,
  implExpireAgentTaskLeases,
  implFailAgentTaskAttempt,
  implFailBlockedAgentTasks,
  implFailBlockedAgentTasksInTransaction,
  implGetAgentWorkflow,
  implGetAgentWorkflowByRun,
  implHeartbeatAgentTaskLease,
  implListAgentWorkflows,
  implListWorkspaceIdsWithExpiredAgentAttempts,
} from "./database/workflows.mjs";
import {
  implAppendAgentWorkflowEvent,
  implCancelAgentWorkflow,
  implExpireAgentTaskLeasesInTransaction,
  implFinishAgentWorkflow,
  implFinishAgentWorkflowWithEvent,
  implListAgentWorkflowEvents,
  implReconcileAgentWorkflowStatus,
  implResumeAgentWorkflow,
} from "./database/workflow-lifecycle.mjs";
import {
  implAcquireAdmissionLease,
  implCountAdmissionLeases,
  implCreateWorker,
  implCreateWorkerAttestationChallenge,
  implDisableWorker,
  implGetActiveWorkerSigningKey,
  implGetAdmissionSnapshot,
  implGetCurrentWorkerAttestation,
  implGetRuntimeMetricsSnapshot,
  implGetWorkerAttestation,
  implGetWorkerAttestationChallenge,
  implGetWorkerById,
  implGetWorkerByTokenHash,
  implGetWorkerByTokenHashGlobal,
  implGetWorkerSigningKey,
  implHeartbeatWorker,
  implListWorkerSigningKeys,
  implListWorkers,
  implRecordWorkerAttestation,
  implRegisterWorkerSigningKey,
  implReleaseAdmissionLease,
  implRenewAdmissionLease,
  implRevokeWorkerSigningKey,
} from "./database/workers.mjs";
import {
  implAppendAgentWorkflowEventInTransaction,
  implAssertAttemptLeaseActiveInTransaction,
  implDelete,
  implGet,
  implGetAgentTaskInTransaction,
  implGetAgentWorkflowProgress,
  implGetDatabaseHealth,
  implGetTaskAttempt,
  implGetTaskAttemptForOutcomeInTransaction,
  implGetTaskAttemptInTransaction,
  implGetTaskAttemptTerminalEventInTransaction,
  implLoadTaskDependencies,
  implMapAgentWorkflow,
  implReconcileInterruptedAgentWorkflows,
  implRefreshAgentWorkflowCheckpointInTransaction,
  implReplayCompletedAgentTaskAttemptInTransaction,
  implReplayFailedAgentTaskAttemptInTransaction,
  implReplayTaskAttemptEventInTransaction,
  implRunHousekeeping,
  implSave,
} from "./database/database-state.mjs";
import {
  implCompleteWorkflowRun,
  implCreateAgentRun,
  implCreateSpecialistExecution,
  implCreateWorkflowRun,
  implDeleteKnowledge,
  implFinishAgentRun,
  implFinishSpecialistExecution,
  implGetAgentRun,
  implGetSpecialistExecution,
  implGetWorkflowRun,
  implIngestKnowledge,
  implListAgentRuns,
  implListHandoffs,
  implListSpecialistExecutions,
  implListWorkflowRuns,
  implRecordHandoff,
  implRecordToolEnd,
  implRecordToolStart,
  implSearchKnowledge,
  implUpdateWorkflowStep,
} from "./database/runs-knowledge.mjs";
import {
  implAppendConversationMessage,
  implCreatePlannerRun,
  implEnsureConversation,
  implFinishPlannerRun,
  implGetConversation,
  implGetConversationHistory,
  implGetConversationMemory,
  implGetConversationMessage,
  implGetPlannerRun,
  implListConversationMessages,
  implListConversations,
  implListPlannerRuns,
  implUpdateConversation,
  implUpdateConversationMessage,
} from "./database/conversations.mjs";
import {
  implAggregateExternalMetrics,
  implCheckHealth,
  implClearWorkspaceProviderState,
  implClose,
  implCreateDeadLetterInTransaction,
  implDeleteRepositoryProposal,
  implExpireRepositoryProposalsInTransaction,
  implGetDeadLetter,
  implGetDeadLetterByAttemptInTransaction,
  implGetDeadLetterInTransaction,
  implGetProviderRollbackForTransition,
  implGetProviderTransition,
  implGetRepositoryProposal,
  implGetToolTrace,
  implGetWorkspaceProviderState,
  implListDeadLetters,
  implListExternalMetricSnapshots,
  implListProviderTransitions,
  implListRepositoryProposals,
  implMarkDeadLetterReplay,
  implMarkRepositoryProposal,
  implRecordExternalMetricSnapshot,
  implRecordProviderTransition,
  implRequireAgentRun,
  implSaveRepositoryProposal,
  implSelectRepositoryProposal,
  implSetWorkspaceProviderState,
} from "./database/operations-repository.mjs";

export {
  ApiError,
  assertWorkspaceId,
  assertWorkspaceState,
} from "./database/helpers.mjs";

export class WorkspaceStore {
  constructor(dbPath, options = {}) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.closed = false;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
    `);
    this.schemaInfo = applyMigrations(this.db);
    this.busyRetry = {
      attempts: clampInteger(options.busyRetryAttempts, 1, 20, 5),
      delayMs: clampInteger(options.busyRetryDelayMs, 1, 2_000, 40),
    };
  }

  withTransaction(operation) {
    const { attempts, delayMs } = this.busyRetry;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        this.db.exec("BEGIN IMMEDIATE");
        const result = operation();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // BEGIN may itself have failed, so there is nothing to roll back.
        }
        lastError = error;
        if (!isBusyError(error) || attempt === attempts - 1) break;
        sleepSync(delayMs * (attempt + 1));
      }
    }
    throw lastError;
  }

  countUsers() {
    return implCountUsers(this);
  }

  createUser(input) {
    return implCreateUser(this, input);
  }

  getUser(userId) {
    return implGetUser(this, userId);
  }

  getUserCredentials(email) {
    return implGetUserCredentials(this, email);
  }

  createSession(input) {
    return implCreateSession(this, input);
  }

  getSession(sessionHash) {
    return implGetSession(this, sessionHash);
  }

  revokeSession(sessionHash) {
    return implRevokeSession(this, sessionHash);
  }

  markSessionReauthenticated(sessionHash, mfaVerified = false) {
    return implMarkSessionReauthenticated(this, sessionHash, mfaVerified);
  }

  revokeOtherSessions(userId, currentSessionHash) {
    return implRevokeOtherSessions(this, userId, currentSessionHash);
  }

  revokeAllUserSessions(userId, exceptSessionHash = null) {
    return implRevokeAllUserSessions(this, userId, exceptSessionHash);
  }

  getUserMfaTotp(userId) {
    return implGetUserMfaTotp(this, userId);
  }

  savePendingUserMfaTotp(userId, secretCiphertext, pendingExpiresAt) {
    return implSavePendingUserMfaTotp(this, userId, secretCiphertext, pendingExpiresAt);
  }

  activateUserMfaTotp(userId, lastUsedStep, recoveryCodeHashes) {
    return implActivateUserMfaTotp(this, userId, lastUsedStep, recoveryCodeHashes);
  }

  replaceMfaRecoveryCodes(userId, recoveryCodeHashes) {
    return implReplaceMfaRecoveryCodes(this, userId, recoveryCodeHashes);
  }

  disableUserMfaTotp(userId) {
    return implDisableUserMfaTotp(this, userId);
  }

  consumeMfaTotpStep(userId, step) {
    return implConsumeMfaTotpStep(this, userId, step);
  }

  consumeMfaRecoveryCode(userId, codeHash) {
    return implConsumeMfaRecoveryCode(this, userId, codeHash);
  }

  createMfaLoginChallenge(userId, tokenHash, expiresAt) {
    return implCreateMfaLoginChallenge(this, userId, tokenHash, expiresAt);
  }

  verifyMfaLoginChallenge(tokenHash, verifier) {
    return implVerifyMfaLoginChallenge(this, tokenHash, verifier);
  }

  cleanupExpiredMfaChallenges() {
    return implCleanupExpiredMfaChallenges(this);
  }

  cleanupExpiredSessions() {
    return implCleanupExpiredSessions(this);
  }

  listWorkspacesForUser(userId) {
    return implListWorkspacesForUser(this, userId);
  }

  getWorkspaceMembership(workspaceId, userId) {
    return implGetWorkspaceMembership(this, workspaceId, userId);
  }

  listWorkspaceMembers(workspaceId) {
    return implListWorkspaceMembers(this, workspaceId);
  }

  addWorkspaceMember(workspaceId, userId, role) {
    return implAddWorkspaceMember(this, workspaceId, userId, role);
  }

  removeWorkspaceMember(workspaceId, userId) {
    return implRemoveWorkspaceMember(this, workspaceId, userId);
  }

  claimLegacyWorkspaces(userId) {
    return implClaimLegacyWorkspaces(this, userId);
  }

  createWorkspace(input) {
    return implCreateWorkspace(this, input);
  }

  recordAuditEvent(input) {
    return implRecordAuditEvent(this, input);
  }

  listAuditEvents(workspaceId, limit = 50) {
    return implListAuditEvents(this, workspaceId, limit);
  }

  listAuditEventsForUser(userId, limit = 50) {
    return implListAuditEventsForUser(this, userId, limit);
  }

  recordUsageEvent(input) {
    return implRecordUsageEvent(this, input);
  }

  listUsageEvents(workspaceId, limit = 50) {
    return implListUsageEvents(this, workspaceId, limit);
  }

  getUsageSummary(workspaceId) {
    return implGetUsageSummary(this, workspaceId);
  }

  reconcileInterruptedRuns() {
    return implReconcileInterruptedRuns(this);
  }

  createAgentWorkflow(workspaceId, input) {
    return implCreateAgentWorkflow(this, workspaceId, input);
  }

  getAgentWorkflow(workspaceId, workflowId) {
    return implGetAgentWorkflow(this, workspaceId, workflowId);
  }

  getAgentWorkflowByRun(workspaceId, agentRunId) {
    return implGetAgentWorkflowByRun(this, workspaceId, agentRunId);
  }

  listAgentWorkflows(workspaceId, limit = 20) {
    return implListAgentWorkflows(this, workspaceId, limit);
  }

  claimReadyAgentTask(workspaceId, workflowId, input) {
    return implClaimReadyAgentTask(this, workspaceId, workflowId, input);
  }

  claimNextReadyAgentTask(workspaceId, input) {
    return implClaimNextReadyAgentTask(this, workspaceId, input);
  }

/**
   * @param {string} workspaceId
   * @param {{ workerId?: string; leaseSeconds?: number; roles?: string[] }} input
   * @param {string | null} [workflowId]
   */
  claimAgentTaskInTransaction(workspaceId, input, workflowId = null) {
    return implClaimAgentTaskInTransaction(this, workspaceId, input, workflowId);
  }

  heartbeatAgentTaskLease(workspaceId, workflowId, attemptId, leaseToken, input = {}) {
    return implHeartbeatAgentTaskLease(this, workspaceId, workflowId, attemptId, leaseToken, input);
  }

  completeAgentTaskAttempt(workspaceId, workflowId, attemptId, leaseToken, input = {}) {
    return implCompleteAgentTaskAttempt(this, workspaceId, workflowId, attemptId, leaseToken, input);
  }

  failAgentTaskAttempt(workspaceId, workflowId, attemptId, leaseToken, input = {}) {
    return implFailAgentTaskAttempt(this, workspaceId, workflowId, attemptId, leaseToken, input);
  }

  failBlockedAgentTasks(workspaceId, workflowId) {
    return implFailBlockedAgentTasks(this, workspaceId, workflowId);
  }

  listWorkspaceIdsWithExpiredAgentAttempts(limit = 100) {
    return implListWorkspaceIdsWithExpiredAgentAttempts(this, limit);
  }

  failBlockedAgentTasksInTransaction(workspaceId, workflowId) {
    return implFailBlockedAgentTasksInTransaction(this, workspaceId, workflowId);
  }

/**
   * @param {string} workspaceId
   * @param {string | null} [workflowId]
   */
  expireAgentTaskLeases(workspaceId, workflowId = null, limit = 500) {
    return implExpireAgentTaskLeases(this, workspaceId, workflowId, limit);
  }

/**
   * @param {string} workspaceId
   * @param {string | null} [workflowId]
   */
  expireAgentTaskLeasesInTransaction(workspaceId, workflowId = null, limit = 500) {
    return implExpireAgentTaskLeasesInTransaction(this, workspaceId, workflowId, limit);
  }

  finishAgentWorkflow(workspaceId, workflowId, input = {}) {
    return implFinishAgentWorkflow(this, workspaceId, workflowId, input);
  }

  finishAgentWorkflowWithEvent(workspaceId, workflowId, input = {}) {
    return implFinishAgentWorkflowWithEvent(this, workspaceId, workflowId, input);
  }

  cancelAgentWorkflow(workspaceId, workflowId, reason = "Workflow cancelled.") {
    return implCancelAgentWorkflow(this, workspaceId, workflowId, reason);
  }

  resumeAgentWorkflow(workspaceId, workflowId) {
    return implResumeAgentWorkflow(this, workspaceId, workflowId);
  }

  reconcileAgentWorkflowStatus(workspaceId, workflowId) {
    return implReconcileAgentWorkflowStatus(this, workspaceId, workflowId);
  }

  appendAgentWorkflowEvent(workspaceId, workflowId, input) {
    return implAppendAgentWorkflowEvent(this, workspaceId, workflowId, input);
  }

  listAgentWorkflowEvents(workspaceId, workflowId, afterSequence = 0, limit = 500) {
    return implListAgentWorkflowEvents(this, workspaceId, workflowId, afterSequence, limit);
  }

  createWorker(workspaceId, input) {
    return implCreateWorker(this, workspaceId, input);
  }

  getWorkerById(workspaceId, workerId) {
    return implGetWorkerById(this, workspaceId, workerId);
  }

  getWorkerByTokenHash(workspaceId, tokenHash) {
    return implGetWorkerByTokenHash(this, workspaceId, tokenHash);
  }

  getWorkerByTokenHashGlobal(tokenHash) {
    return implGetWorkerByTokenHashGlobal(this, tokenHash);
  }

  listWorkers(workspaceId) {
    return implListWorkers(this, workspaceId);
  }

  heartbeatWorker(workspaceId, workerId, input = {}) {
    return implHeartbeatWorker(this, workspaceId, workerId, input);
  }

  registerWorkerSigningKey(workspaceId, workerId, input) {
    return implRegisterWorkerSigningKey(this, workspaceId, workerId, input);
  }

  getWorkerSigningKey(workspaceId, workerId, keyId) {
    return implGetWorkerSigningKey(this, workspaceId, workerId, keyId);
  }

  getActiveWorkerSigningKey(workspaceId, workerId, keyId) {
    return implGetActiveWorkerSigningKey(this, workspaceId, workerId, keyId);
  }

  listWorkerSigningKeys(workspaceId, workerId) {
    return implListWorkerSigningKeys(this, workspaceId, workerId);
  }

  revokeWorkerSigningKey(workspaceId, workerId, keyId) {
    return implRevokeWorkerSigningKey(this, workspaceId, workerId, keyId);
  }

  createWorkerAttestationChallenge(workspaceId, workerId, input) {
    return implCreateWorkerAttestationChallenge(this, workspaceId, workerId, input);
  }

  getWorkerAttestationChallenge(workspaceId, workerId, challengeId) {
    return implGetWorkerAttestationChallenge(this, workspaceId, workerId, challengeId);
  }

  recordWorkerAttestation(workspaceId, workerId, input) {
    return implRecordWorkerAttestation(this, workspaceId, workerId, input);
  }

  getWorkerAttestation(workspaceId, workerId, attestationId) {
    return implGetWorkerAttestation(this, workspaceId, workerId, attestationId);
  }

  getCurrentWorkerAttestation(workspaceId, workerId, now = new Date()) {
    return implGetCurrentWorkerAttestation(this, workspaceId, workerId, now);
  }

  acquireAdmissionLease(input) {
    return implAcquireAdmissionLease(this, input);
  }

  renewAdmissionLease(leaseId, ownerId, ttlMs) {
    return implRenewAdmissionLease(this, leaseId, ownerId, ttlMs);
  }

  releaseAdmissionLease(leaseId, ownerId) {
    return implReleaseAdmissionLease(this, leaseId, ownerId);
  }

  getAdmissionSnapshot(now = new Date()) {
    return implGetAdmissionSnapshot(this, now);
  }

  getRuntimeMetricsSnapshot(now = new Date()) {
    return implGetRuntimeMetricsSnapshot(this, now);
  }

  countAdmissionLeases(scope, nowIso) {
    return implCountAdmissionLeases(this, scope, nowIso);
  }

  disableWorker(workspaceId, workerId) {
    return implDisableWorker(this, workspaceId, workerId);
  }

  reconcileInterruptedAgentWorkflows(workspaceId = null) {
    return implReconcileInterruptedAgentWorkflows(this, workspaceId);
  }

  getAgentWorkflowProgress(workspaceId, workflowId) {
    return implGetAgentWorkflowProgress(this, workspaceId, workflowId);
  }

  mapAgentWorkflow(row) {
    return implMapAgentWorkflow(this, row);
  }

  loadTaskDependencies(workflowId, taskId) {
    return implLoadTaskDependencies(this, workflowId, taskId);
  }

  getTaskAttempt(workspaceId, workflowId, attemptId) {
    return implGetTaskAttempt(this, workspaceId, workflowId, attemptId);
  }

/**
   * @param {{
   *   workspaceId: string,
   *   workflowId: string,
   *   attemptId: string,
   *   leaseHash: string,
   *   workerId?: string | null
   * }} input
   */
  getTaskAttemptForOutcomeInTransaction({
    workspaceId,
    workflowId: workflow,
    attemptId,
    leaseHash,
    workerId = null,
  }) {
    return implGetTaskAttemptForOutcomeInTransaction(this, arguments[0]);
  }

  assertAttemptLeaseActiveInTransaction(attempt) {
    return implAssertAttemptLeaseActiveInTransaction(this, attempt);
  }

  replayCompletedAgentTaskAttemptInTransaction({
    workspaceId,
    workflowId,
    attempt,
    output,
  }) {
    return implReplayCompletedAgentTaskAttemptInTransaction(this, arguments[0]);
  }

  replayFailedAgentTaskAttemptInTransaction({
    workspaceId,
    workflowId,
    attempt,
    failure,
    cancelled,
  }) {
    return implReplayFailedAgentTaskAttemptInTransaction(this, arguments[0]);
  }

  replayTaskAttemptEventInTransaction({
    workspaceId,
    workflowId,
    attempt,
    eventType,
  }) {
    return implReplayTaskAttemptEventInTransaction(this, arguments[0]);
  }

  getTaskAttemptTerminalEventInTransaction({
    workspaceId,
    workflowId,
    taskId,
    attemptNumber,
    eventType,
  }) {
    return implGetTaskAttemptTerminalEventInTransaction(this, arguments[0]);
  }

  getAgentTaskInTransaction(workflowId, taskId) {
    return implGetAgentTaskInTransaction(this, workflowId, taskId);
  }

  getTaskAttemptInTransaction(workflowId, attemptId) {
    return implGetTaskAttemptInTransaction(this, workflowId, attemptId);
  }

  appendAgentWorkflowEventInTransaction(workspaceId, workflowId, input) {
    return implAppendAgentWorkflowEventInTransaction(this, workspaceId, workflowId, input);
  }

  refreshAgentWorkflowCheckpointInTransaction(workspaceId, workflowId) {
    return implRefreshAgentWorkflowCheckpointInTransaction(this, workspaceId, workflowId);
  }

  runHousekeeping(options = {}) {
    return implRunHousekeeping(this, options);
  }

  getDatabaseHealth() {
    return implGetDatabaseHealth(this);
  }

  get(workspaceId) {
    return implGet(this, workspaceId);
  }

  save(workspaceId, state, expectedRevision = 0) {
    return implSave(this, workspaceId, state, expectedRevision);
  }

  delete(workspaceId) {
    return implDelete(this, workspaceId);
  }

  createWorkflowRun(workspaceId, input) {
    return implCreateWorkflowRun(this, workspaceId, input);
  }

  updateWorkflowStep(workspaceId, runId, index, status) {
    return implUpdateWorkflowStep(this, workspaceId, runId, index, status);
  }

  completeWorkflowRun(workspaceId, runId, input) {
    return implCompleteWorkflowRun(this, workspaceId, runId, input);
  }

  getWorkflowRun(workspaceId, runId) {
    return implGetWorkflowRun(this, workspaceId, runId);
  }

  listWorkflowRuns(workspaceId, workflowId = null, limit = 20) {
    return implListWorkflowRuns(this, workspaceId, workflowId, limit);
  }

/**
   * @param {string} workspaceId
   * @param {any} input
   * @param {any} [index]
   */
  ingestKnowledge(workspaceId, input, index = null) {
    return implIngestKnowledge(this, workspaceId, input, index);
  }

/**
   * @param {string} workspaceId
   * @param {string} query
   * @param {number} [limit]
   * @param {any} [retrieval]
   */
  searchKnowledge(workspaceId, query, limit = 6, retrieval = null) {
    return implSearchKnowledge(this, workspaceId, query, limit, retrieval);
  }

  deleteKnowledge(workspaceId, itemId) {
    return implDeleteKnowledge(this, workspaceId, itemId);
  }

  createAgentRun(workspaceId, input) {
    return implCreateAgentRun(this, workspaceId, input);
  }

  createSpecialistExecution(workspaceId, runId, input) {
    return implCreateSpecialistExecution(this, workspaceId, runId, input);
  }

  finishSpecialistExecution(workspaceId, runId, executionId, input = {}) {
    return implFinishSpecialistExecution(this, workspaceId, runId, executionId, input);
  }

  recordHandoff(workspaceId, runId, input) {
    return implRecordHandoff(this, workspaceId, runId, input);
  }

  finishAgentRun(workspaceId, runId, input = {}) {
    return implFinishAgentRun(this, workspaceId, runId, input);
  }

  recordToolStart(workspaceId, runId, input) {
    return implRecordToolStart(this, workspaceId, runId, input);
  }

  recordToolEnd(workspaceId, runId, input) {
    return implRecordToolEnd(this, workspaceId, runId, input);
  }

  getAgentRun(workspaceId, runId) {
    return implGetAgentRun(this, workspaceId, runId);
  }

  getSpecialistExecution(workspaceId, runId, executionId) {
    return implGetSpecialistExecution(this, workspaceId, runId, executionId);
  }

  listSpecialistExecutions(workspaceId, runId) {
    return implListSpecialistExecutions(this, workspaceId, runId);
  }

  listHandoffs(workspaceId, runId) {
    return implListHandoffs(this, workspaceId, runId);
  }

  listAgentRuns(workspaceId, conversationId = null, limit = 20) {
    return implListAgentRuns(this, workspaceId, conversationId, limit);
  }

  listConversations(workspaceId, options = {}) {
    return implListConversations(this, workspaceId, options);
  }

  getConversation(workspaceId, conversationId) {
    return implGetConversation(this, workspaceId, conversationId);
  }

  ensureConversation(workspaceId, input = {}) {
    return implEnsureConversation(this, workspaceId, input);
  }

  updateConversation(workspaceId, conversationId, input = {}) {
    return implUpdateConversation(this, workspaceId, conversationId, input);
  }

  appendConversationMessage(workspaceId, conversationId, input = {}) {
    return implAppendConversationMessage(this, workspaceId, conversationId, input);
  }

  getConversationMessage(workspaceId, messageId) {
    return implGetConversationMessage(this, workspaceId, messageId);
  }

  updateConversationMessage(workspaceId, messageId, input = {}) {
    return implUpdateConversationMessage(this, workspaceId, messageId, input);
  }

  listConversationMessages(workspaceId, conversationId, options = {}) {
    return implListConversationMessages(this, workspaceId, conversationId, options);
  }

  getConversationHistory(workspaceId, conversationId, limit = 24) {
    return implGetConversationHistory(this, workspaceId, conversationId, limit);
  }

  getConversationMemory(workspaceId, conversationId, query, options = {}) {
    return implGetConversationMemory(this, workspaceId, conversationId, query, options);
  }

  createPlannerRun(workspaceId, input = {}) {
    return implCreatePlannerRun(this, workspaceId, input);
  }

  finishPlannerRun(workspaceId, plannerRunId, input = {}) {
    return implFinishPlannerRun(this, workspaceId, plannerRunId, input);
  }

  getPlannerRun(workspaceId, plannerRunId) {
    return implGetPlannerRun(this, workspaceId, plannerRunId);
  }

  listPlannerRuns(workspaceId, limit = 20) {
    return implListPlannerRuns(this, workspaceId, limit);
  }

  createDeadLetterInTransaction(workspaceId, input = {}) {
    return implCreateDeadLetterInTransaction(this, workspaceId, input);
  }

  getDeadLetterByAttemptInTransaction(workspaceId, attemptId) {
    return implGetDeadLetterByAttemptInTransaction(this, workspaceId, attemptId);
  }

  listDeadLetters(workspaceId, options = {}) {
    return implListDeadLetters(this, workspaceId, options);
  }

  markDeadLetterReplay(workspaceId, deadLetterId, input = {}) {
    return implMarkDeadLetterReplay(this, workspaceId, deadLetterId, input);
  }

  getDeadLetter(workspaceId, deadLetterId) {
    return implGetDeadLetter(this, workspaceId, deadLetterId);
  }

  getDeadLetterInTransaction(workspaceId, deadLetterId) {
    return implGetDeadLetterInTransaction(this, workspaceId, deadLetterId);
  }

  getWorkspaceProviderState(workspaceId) {
    return implGetWorkspaceProviderState(this, workspaceId);
  }

  setWorkspaceProviderState(workspaceId, input = {}) {
    return implSetWorkspaceProviderState(this, workspaceId, input);
  }

  clearWorkspaceProviderState(workspaceId) {
    return implClearWorkspaceProviderState(this, workspaceId);
  }

  recordProviderTransition(workspaceId, input = {}) {
    return implRecordProviderTransition(this, workspaceId, input);
  }

  getProviderTransition(workspaceId, transitionId) {
    return implGetProviderTransition(this, workspaceId, transitionId);
  }

  getProviderRollbackForTransition(workspaceId, transitionId) {
    return implGetProviderRollbackForTransition(this, workspaceId, transitionId);
  }

  listProviderTransitions(workspaceId, limit = 50) {
    return implListProviderTransitions(this, workspaceId, limit);
  }

  recordExternalMetricSnapshot(workspaceId, input = {}) {
    return implRecordExternalMetricSnapshot(this, workspaceId, input);
  }

  listExternalMetricSnapshots(workspaceId, options = {}) {
    return implListExternalMetricSnapshots(this, workspaceId, options);
  }

  aggregateExternalMetrics(workspaceId, options = {}) {
    return implAggregateExternalMetrics(this, workspaceId, options);
  }

  requireAgentRun(workspaceId, runId) {
    return implRequireAgentRun(this, workspaceId, runId);
  }

  getToolTrace(workspaceId, runId, callId) {
    return implGetToolTrace(this, workspaceId, runId, callId);
  }

  expireRepositoryProposalsInTransaction(options = {}) {
    return implExpireRepositoryProposalsInTransaction(this, options);
  }

  saveRepositoryProposal(workspaceId, proposal) {
    return implSaveRepositoryProposal(this, workspaceId, proposal);
  }

  getRepositoryProposal(workspaceId, proposalId, options = {}) {
    return implGetRepositoryProposal(this, workspaceId, proposalId, options);
  }

  listRepositoryProposals(workspaceId, limit = 50, options = {}) {
    return implListRepositoryProposals(this, workspaceId, limit, options);
  }

  markRepositoryProposal(workspaceId, proposalId, input) {
    return implMarkRepositoryProposal(this, workspaceId, proposalId, input);
  }

  selectRepositoryProposal(workspaceId, proposalId) {
    return implSelectRepositoryProposal(this, workspaceId, proposalId);
  }

  deleteRepositoryProposal(workspaceId, proposalId) {
    return implDeleteRepositoryProposal(this, workspaceId, proposalId);
  }

  checkHealth() {
    return implCheckHealth(this);
  }

  close() {
    return implClose(this);
  }
}
