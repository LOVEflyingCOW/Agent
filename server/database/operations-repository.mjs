import {
  ApiError,
  assertWorkspaceId,
  boundedJson,
  clampInteger,
  mapDeadLetter,
  mapExternalMetricSnapshot,
  mapProviderTransition,
  mapToolTrace,
  mapWorkspaceProviderState,
  optionalString,
  parseJson,
  randomUUID,
  requiredIsoDate,
  requiredString,
  roundMetric,
  walkMetricValues,
} from "./helpers.mjs";

export function implCreateDeadLetterInTransaction(store, workspaceId, input = {}) {
  const workflowId = requiredString(input.workflowId, "workflowId", 120);
  const taskId = requiredString(input.taskId, "taskId", 120);
  const attemptId = requiredString(input.attemptId, "attemptId", 120);
  const failureReason = requiredString(
    input.failureReason,
    "failureReason",
    8_000,
  );
  const payloadJson = boundedJson(input.payload || {});
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO dead_letters
        (id, workspace_id, workflow_id, task_id, attempt_id, failure_reason,
         payload_json, replay_status, retry_count, created_at, replayed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL)
       ON CONFLICT(workspace_id, attempt_id) DO NOTHING`,
    )
    .run(
      randomUUID(),
      workspaceId,
      workflowId,
      taskId,
      attemptId,
      failureReason,
      payloadJson,
      now,
    );
  return store.getDeadLetterByAttemptInTransaction(workspaceId, attemptId);
}

export function implGetDeadLetterByAttemptInTransaction(store, workspaceId, attemptId) {
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, workflow_id, task_id, attempt_id,
              failure_reason, payload_json, replay_status, retry_count,
              created_at, replayed_at
       FROM dead_letters
       WHERE workspace_id = ? AND attempt_id = ?`,
    )
    .get(workspaceId, attemptId);
  return row ? mapDeadLetter(row) : null;
}

export function implListDeadLetters(store, workspaceId, options = {}) {
  assertWorkspaceId(workspaceId);
  const status = options.status
    ? requiredString(options.status, "status", 20)
    : null;
  if (status && !["pending", "replayed", "ignored"].includes(status)) {
    throw new ApiError(400, "The dead-letter status is invalid.");
  }
  return store.db
    .prepare(
      `SELECT id, workspace_id, workflow_id, task_id, attempt_id,
              failure_reason, payload_json, replay_status, retry_count,
              created_at, replayed_at
       FROM dead_letters
       WHERE workspace_id = ?
         ${status ? "AND replay_status = ?" : ""}
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(
      workspaceId,
      ...(status ? [status] : []),
      clampInteger(options.limit, 1, 100, 50),
    )
    .map(mapDeadLetter);
}

export function implMarkDeadLetterReplay(store, workspaceId, deadLetterId, input = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(deadLetterId, "deadLetterId", 120);
  const status = input.status === "ignored" ? "ignored" : "replayed";
  return store.withTransaction(() => {
    const deadLetter = store.getDeadLetterInTransaction(workspaceId, id);
    if (!deadLetter) throw new ApiError(404, "Dead letter not found.");
    if (deadLetter.replayStatus !== "pending") {
      if (deadLetter.replayStatus === status) return deadLetter;
      throw new ApiError(409, "The dead letter has already been resolved.");
    }

    const now = new Date().toISOString();
    if (status === "replayed") {
      const workflow = store.db
        .prepare(
          `SELECT status
           FROM agent_workflows
           WHERE id = ? AND workspace_id = ?`,
        )
        .get(deadLetter.workflowId, workspaceId);
      if (!workflow) throw new ApiError(404, "Agent workflow not found.");
      if (["completed", "cancelled"].includes(String(workflow.status))) {
        throw new ApiError(
          409,
          "A completed or cancelled workflow cannot replay its dead letter.",
        );
      }
      const task = store.db
        .prepare(
          `SELECT id, attempt_count, max_attempts
           FROM agent_tasks
           WHERE id = ? AND workflow_id = ? AND workspace_id = ?`,
        )
        .get(deadLetter.taskId, deadLetter.workflowId, workspaceId);
      if (!task) throw new ApiError(404, "Agent task not found.");
      store.db
        .prepare(
          `UPDATE agent_workflows
           SET status = 'running', error = NULL, completed_at = NULL
           WHERE id = ? AND workspace_id = ?`,
        )
        .run(deadLetter.workflowId, workspaceId);
      store.db
        .prepare(
          `UPDATE agent_tasks
           SET status = 'queued', error = NULL, available_at = ?,
               max_attempts = CASE
                 WHEN attempt_count >= max_attempts
                   THEN attempt_count + 1
                 ELSE max_attempts
               END,
               completed_at = NULL
           WHERE id = ? AND workflow_id = ? AND workspace_id = ?`,
        )
        .run(now, task.id, deadLetter.workflowId, workspaceId);
      store.appendAgentWorkflowEventInTransaction(
        workspaceId,
        deadLetter.workflowId,
        {
          type: "dead_letter.replayed",
          payload: {
            deadLetterId: deadLetter.id,
            taskId: deadLetter.taskId,
            attemptId: deadLetter.attemptId,
            retryCount: deadLetter.retryCount + 1,
          },
        },
      );
      store.refreshAgentWorkflowCheckpointInTransaction(
        workspaceId,
        deadLetter.workflowId,
      );
    } else {
      store.appendAgentWorkflowEventInTransaction(
        workspaceId,
        deadLetter.workflowId,
        {
          type: "dead_letter.ignored",
          payload: {
            deadLetterId: deadLetter.id,
            taskId: deadLetter.taskId,
            attemptId: deadLetter.attemptId,
          },
        },
      );
    }

    store.db
      .prepare(
        `UPDATE dead_letters
         SET replay_status = ?, replayed_at = ?, retry_count = retry_count + ?
         WHERE id = ? AND workspace_id = ? AND replay_status = 'pending'`,
      )
      .run(
        status,
        now,
        status === "replayed" ? 1 : 0,
        id,
        workspaceId,
      );
    return store.getDeadLetterInTransaction(workspaceId, id);
  });
}

export function implGetDeadLetter(store, workspaceId, deadLetterId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(deadLetterId, "deadLetterId", 120);
  return store.getDeadLetterInTransaction(workspaceId, id);
}

export function implGetDeadLetterInTransaction(store, workspaceId, deadLetterId) {
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, workflow_id, task_id, attempt_id,
              failure_reason, payload_json, replay_status, retry_count,
              created_at, replayed_at
       FROM dead_letters
       WHERE id = ? AND workspace_id = ?`,
    )
    .get(deadLetterId, workspaceId);
  return row ? mapDeadLetter(row) : null;
}

export function implGetWorkspaceProviderState(store, workspaceId) {
  assertWorkspaceId(workspaceId);
  const row = store.db
    .prepare(
      `SELECT workspace_id, mode, provider, model, reason, revision,
              updated_by, updated_at
       FROM workspace_provider_state
       WHERE workspace_id = ?`,
    )
    .get(workspaceId);
  return row ? mapWorkspaceProviderState(row) : null;
}

export function implSetWorkspaceProviderState(store, workspaceId, input = {}) {
  assertWorkspaceId(workspaceId);
  const mode = input.mode === "live" ? "live" : "demo";
  const provider = requiredString(input.provider, "provider", 80);
  const model = requiredString(input.model, "model", 160);
  const reason = requiredString(input.reason, "reason", 1_000);
  const updatedBy = optionalString(input.updatedBy, 80);
  const updatedAt = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO workspace_provider_state
        (workspace_id, mode, provider, model, reason, revision, updated_by,
         updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         mode = excluded.mode,
         provider = excluded.provider,
         model = excluded.model,
         reason = excluded.reason,
         revision = workspace_provider_state.revision + 1,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .run(workspaceId, mode, provider, model, reason, updatedBy, updatedAt);
  return store.getWorkspaceProviderState(workspaceId);
}

export function implClearWorkspaceProviderState(store, workspaceId) {
  assertWorkspaceId(workspaceId);
  const state = store.getWorkspaceProviderState(workspaceId);
  if (!state) return null;
  store.db
    .prepare("DELETE FROM workspace_provider_state WHERE workspace_id = ?")
    .run(workspaceId);
  return state;
}

export function implRecordProviderTransition(store, workspaceId, input = {}) {
  assertWorkspaceId(workspaceId);
  const result = ["applied", "rejected", "rolled_back"].includes(input.result)
    ? input.result
    : "applied";
  const id = randomUUID();
  store.db
    .prepare(
      `INSERT INTO provider_transitions
        (id, workspace_id, from_provider, from_model, to_provider, to_model,
         reason, rollback_target_json, actor_user_id, result,
         rollback_of_transition_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      workspaceId,
      optionalString(input.fromProvider, 80),
      optionalString(input.fromModel, 160),
      requiredString(input.toProvider, "toProvider", 80),
      requiredString(input.toModel, "toModel", 160),
      requiredString(input.reason, "reason", 1_000),
      boundedJson(input.rollbackTarget || {}),
      optionalString(input.actorUserId, 80),
      result,
      optionalString(input.rollbackOfTransitionId, 120),
      new Date().toISOString(),
    );
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, from_provider, from_model, to_provider,
              to_model, reason, rollback_target_json, actor_user_id, result,
              rollback_of_transition_id, created_at
       FROM provider_transitions
       WHERE id = ? AND workspace_id = ?`,
    )
    .get(id, workspaceId);
  return row ? mapProviderTransition(row) : null;
}

export function implGetProviderTransition(store, workspaceId, transitionId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(transitionId, "transitionId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, from_provider, from_model, to_provider,
              to_model, reason, rollback_target_json, actor_user_id, result,
              rollback_of_transition_id, created_at
       FROM provider_transitions
       WHERE id = ? AND workspace_id = ?`,
    )
    .get(id, workspaceId);
  return row ? mapProviderTransition(row) : null;
}

export function implGetProviderRollbackForTransition(store, workspaceId, transitionId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(transitionId, "transitionId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, from_provider, from_model, to_provider,
              to_model, reason, rollback_target_json, actor_user_id, result,
              rollback_of_transition_id, created_at
       FROM provider_transitions
       WHERE workspace_id = ? AND rollback_of_transition_id = ?
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .get(workspaceId, id);
  return row ? mapProviderTransition(row) : null;
}

export function implListProviderTransitions(store, workspaceId, limit = 50) {
  assertWorkspaceId(workspaceId);
  return store.db
    .prepare(
      `SELECT id, workspace_id, from_provider, from_model, to_provider,
              to_model, reason, rollback_target_json, actor_user_id, result,
              rollback_of_transition_id, created_at
       FROM provider_transitions
       WHERE workspace_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(workspaceId, clampInteger(limit, 1, 100, 50))
    .map(mapProviderTransition);
}

export function implRecordExternalMetricSnapshot(store, workspaceId, input = {}) {
  assertWorkspaceId(workspaceId);
  const collectorId = requiredString(input.collectorId, "collectorId", 120);
  const observedProcess = requiredString(
    input.observedProcess,
    "observedProcess",
    240,
  );
  const metricsJson = boundedJson(input.metrics || {});
  if (metricsJson.length > 512_000) {
    throw new ApiError(413, "The external metric snapshot is too large.");
  }
  const observedAt = requiredIsoDate(
    input.observedAt || new Date(),
    "observedAt",
  ).toISOString();
  const receivedAt = new Date().toISOString();
  const id = randomUUID();
  store.db
    .prepare(
      `INSERT INTO external_metric_snapshots
        (id, workspace_id, collector_id, observed_process, metrics_json,
         observed_at, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, collector_id, observed_process, observed_at)
       DO UPDATE SET metrics_json = excluded.metrics_json,
                     received_at = excluded.received_at`,
    )
    .run(
      id,
      workspaceId,
      collectorId,
      observedProcess,
      metricsJson,
      observedAt,
      receivedAt,
    );
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, collector_id, observed_process, metrics_json,
              observed_at, received_at
       FROM external_metric_snapshots
       WHERE workspace_id = ? AND collector_id = ? AND observed_process = ?
         AND observed_at = ?`,
    )
    .get(workspaceId, collectorId, observedProcess, observedAt);
  return row ? mapExternalMetricSnapshot(row) : null;
}

export function implListExternalMetricSnapshots(store, workspaceId, options = {}) {
  assertWorkspaceId(workspaceId);
  const since = options.since
    ? requiredIsoDate(options.since, "since").toISOString()
    : null;
  return store.db
    .prepare(
      `SELECT id, workspace_id, collector_id, observed_process, metrics_json,
              observed_at, received_at
       FROM external_metric_snapshots
       WHERE workspace_id = ?
         ${since ? "AND observed_at >= ?" : ""}
       ORDER BY observed_at DESC
       LIMIT ?`,
    )
    .all(
      workspaceId,
      ...(since ? [since] : []),
      clampInteger(options.limit, 1, 500, 100),
    )
    .map(mapExternalMetricSnapshot);
}

export function implAggregateExternalMetrics(store, workspaceId, options = {}) {
  assertWorkspaceId(workspaceId);
  const snapshots = store.listExternalMetricSnapshots(workspaceId, options);
  const grouped = new Map();
  // The store returns newest-first for display. Aggregate oldest-first so
  // first/last have stable chronological meanings.
  for (const snapshot of [...snapshots].reverse()) {
    walkMetricValues(snapshot.metrics, (key, value) => {
      const bucket = grouped.get(key) || {
        key,
        samples: 0,
        sum: 0,
        first: value,
        min: value,
        max: value,
        last: value,
      };
      bucket.samples += 1;
      bucket.sum += value;
      bucket.min = Math.min(bucket.min, value);
      bucket.max = Math.max(bucket.max, value);
      bucket.last = value;
      grouped.set(key, bucket);
    });
  }
  return {
    snapshotCount: snapshots.length,
    collectors: [...new Set(snapshots.map((item) => item.collectorId))],
    metrics: [...grouped.values()]
      .map((bucket) => ({
        ...bucket,
        sum: roundMetric(bucket.sum),
        min: roundMetric(bucket.min),
        max: roundMetric(bucket.max),
        last: roundMetric(bucket.last),
        first: roundMetric(bucket.first),
      }))
      .sort((left, right) => left.key.localeCompare(right.key)),
  };
}

export function implRequireAgentRun(store, workspaceId, runId) {
  const row = store.db
    .prepare(
      `SELECT id
       FROM agent_runs
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .get(runId, workspaceId);
  if (!row) throw new ApiError(404, "Agent run not found.");
  return row;
}

export function implGetToolTrace(store, workspaceId, runId, callId) {
  const row = store.db
    .prepare(
      `SELECT execution_id, call_id, sequence, name, status, arguments_json,
              result_json, error, started_at, completed_at
       FROM tool_traces
       WHERE workspace_id = ? AND run_id = ? AND call_id = ?`,
    )
    .get(workspaceId, runId, callId);
  return row ? mapToolTrace(row) : null;
}

export function implExpireRepositoryProposalsInTransaction(store, options = {}) {
  const now = requiredIsoDate(
    options.now || new Date().toISOString(),
    "expiration time",
  ).toISOString();
  const workspaceId = options.workspaceId
    ? assertWorkspaceId(options.workspaceId)
    : null;
  const proposalId = options.proposalId
    ? requiredString(options.proposalId, "proposal id", 120)
    : null;
  const conditions = [
    "status = 'pending'",
    "expires_at IS NOT NULL",
    "expires_at <= ?",
    "deleted_at IS NULL",
  ];
  const parameters = [now];
  if (workspaceId) {
    conditions.push("workspace_id = ?");
    parameters.push(workspaceId);
  }
  if (proposalId) {
    conditions.push("id = ?");
    parameters.push(proposalId);
  }
  const candidates = store.db
    .prepare(
      `SELECT id, workspace_id, expires_at
       FROM repository_proposals
       WHERE ${conditions.join(" AND ")}`,
    )
    .all(...parameters);
  let expired = 0;
  for (const candidate of candidates) {
    const result = store.db
      .prepare(
        `UPDATE repository_proposals
         SET status = 'expired'
         WHERE id = ? AND workspace_id = ? AND status = 'pending'
           AND deleted_at IS NULL`,
      )
      .run(candidate.id, candidate.workspace_id);
    if (!result.changes) continue;
    expired += 1;
    store.recordAuditEvent({
      workspaceId: candidate.workspace_id,
      actorUserId: options.actorUserId,
      action: "repository.proposal_expired",
      resourceType: "repository_proposal",
      resourceId: candidate.id,
      metadata: {
        expiresAt: candidate.expires_at,
        source: options.source || "lazy_read",
      },
      requestId: options.requestId,
    });
  }
  return expired;
}

export function implSaveRepositoryProposal(store, workspaceId, proposal) {
  assertWorkspaceId(workspaceId);
  if (!proposal || typeof proposal !== "object") {
    throw new ApiError(400, "A repository proposal is required.");
  }
  const id = requiredString(proposal.id, "proposal id", 120);
  const createdAt = requiredString(proposal.createdAt, "createdAt", 80);
  const expiresAt = requiredIsoDate(
    proposal.expiresAt ||
      new Date(Date.parse(createdAt) + 24 * 60 * 60 * 1000),
    "expiresAt",
  ).toISOString();
  const stored = {
    ...proposal,
    status: proposal.status || "pending",
    expiresAt,
  };
  const serialized = JSON.stringify(stored);
  store.db
    .prepare(
      `INSERT INTO repository_proposals
        (id, workspace_id, proposal_json, created_at, status, expires_at,
         approved_by, approved_at, applied_at, deleted_at)
       VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL)
       ON CONFLICT(id) DO UPDATE SET
         proposal_json = excluded.proposal_json,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at
       WHERE repository_proposals.workspace_id = excluded.workspace_id
         AND repository_proposals.status = 'pending'`,
    )
    .run(id, workspaceId, serialized, createdAt, expiresAt);
  return store.getRepositoryProposal(workspaceId, id);
}

export function implGetRepositoryProposal(store, workspaceId, proposalId, options = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(proposalId, "proposal id", 120);
  return store.withTransaction(() => {
    store.expireRepositoryProposalsInTransaction({
      workspaceId,
      proposalId: id,
      source: "proposal_read",
      requestId: options.requestId,
    });
    return store.selectRepositoryProposal(workspaceId, id);
  });
}

export function implListRepositoryProposals(store, workspaceId, limit = 50, options = {}) {
  assertWorkspaceId(workspaceId);
  return store.withTransaction(() => {
    store.expireRepositoryProposalsInTransaction({
      workspaceId,
      source: "proposal_list",
      requestId: options.requestId,
    });
    return store.db
      .prepare(
        `SELECT id, proposal_json, status, created_at, expires_at, approved_by,
                approved_at, applied_at
         FROM repository_proposals
         WHERE workspace_id = ? AND deleted_at IS NULL
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(workspaceId, clampInteger(limit, 1, 200, 50))
      .map((row) => {
        const proposal = parseJson(row.proposal_json, {});
        return {
          id: row.id,
          workspaceId,
          status: row.status,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          approvedBy: row.approved_by,
          approvedAt: row.approved_at,
          appliedAt: row.applied_at,
          fileCount: Array.isArray(proposal.files)
            ? proposal.files.length
            : 0,
          files: Array.isArray(proposal.files)
            ? proposal.files.map((file) => ({
                path: file.path,
                additions: file.additions,
                deletions: file.deletions,
              }))
            : [],
        };
      });
  });
}

export function implMarkRepositoryProposal(store, workspaceId, proposalId, input) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(proposalId, "proposal id", 120);
  const allowed = new Set([
    "pending",
    "approved",
    "applying",
    "applied",
    "rejected",
    "expired",
    "failed",
  ]);
  const status = requiredString(input?.status, "status", 30);
  if (!allowed.has(status)) {
    throw new ApiError(400, "The repository proposal status is invalid.");
  }
  const now = new Date().toISOString();
  const allowedCurrent = Array.isArray(input?.fromStatuses)
    ? input.fromStatuses.filter((status) => allowed.has(status))
    : [];
  const statusClause = allowedCurrent.length
    ? `AND status IN (${allowedCurrent.map(() => "?").join(", ")})`
    : "";
  store.withTransaction(() => {
    const result = store.db
      .prepare(
        `UPDATE repository_proposals
         SET status = ?,
             approved_by = COALESCE(?, approved_by),
             approved_at = CASE
               WHEN ? IN ('approved', 'applying') THEN COALESCE(approved_at, ?)
               ELSE approved_at
             END,
             applied_at = CASE WHEN ? = 'applied' THEN ? ELSE applied_at END
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL
           ${statusClause}`,
      )
      .run(
        status,
        optionalString(input?.approvedBy, 80),
        status,
        now,
        status,
        now,
        id,
        workspaceId,
        ...allowedCurrent,
      );
    if (!result.changes) {
      throw new ApiError(
        409,
        "The repository proposal is no longer available for this action.",
      );
    }
    if (input?.audit) {
      store.recordAuditEvent({
        workspaceId,
        actorUserId: input.audit.actorUserId,
        action: requiredString(input.audit.action, "action", 120),
        resourceType: "repository_proposal",
        resourceId: id,
        metadata: input.audit.metadata || {},
        requestId: input.audit.requestId,
      });
    }
  });
  return store.selectRepositoryProposal(workspaceId, id);
}

export function implSelectRepositoryProposal(store, workspaceId, proposalId) {
  const row = store.db
    .prepare(
      `SELECT proposal_json, status, expires_at, approved_by, approved_at,
              applied_at, deleted_at
       FROM repository_proposals
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .get(proposalId, workspaceId);
  if (!row) return null;
  const proposal = parseJson(row.proposal_json, null);
  if (!proposal) return null;
  return {
    ...proposal,
    status: row.status,
    expiresAt: row.expires_at,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    appliedAt: row.applied_at,
  };
}

export function implDeleteRepositoryProposal(store, workspaceId, proposalId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(proposalId, "proposal id", 120);
  const result = store.db
    .prepare(
      `UPDATE repository_proposals
       SET status = 'rejected'
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .run(id, workspaceId);
  return result.changes > 0;
}

export function implCheckHealth(store) {
  if (store.closed) return false;
  try {
    return store.db.prepare("SELECT 1 AS ok").get()?.ok === 1;
  } catch {
    return false;
  }
}

export function implClose(store) {
  if (store.closed) return;
  store.closed = true;
  store.db.close();
}
