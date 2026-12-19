import {
  ApiError,
  assertWorkspaceId,
  assertWorkspaceState,
  boundedJson,
  getSchemaInfo,
  jsonValuesEqual,
  mapAgentTask,
  mapTaskAttempt,
  normalizedWorkspaceId,
  parseJson,
  parseStoredTimestamp,
  requiredString,
  retentionCutoff,
  sqliteText,
  taskAttemptOutcomeConflict,
} from "./helpers.mjs";

export function implReconcileInterruptedAgentWorkflows(store, workspaceId = null) {
  const normalizedWorkspaceId = String(workspaceId || "").trim() || null;
  return store.withTransaction(() => {
    const now = new Date().toISOString();
    const workflows = store.db
      .prepare(
        `SELECT id, workspace_id
         FROM agent_workflows
         WHERE status = 'running'
           AND (? IS NULL OR workspace_id = ?)`,
      )
      .all(normalizedWorkspaceId, normalizedWorkspaceId);
    for (const workflow of workflows) {
      store.db
        .prepare(
          `UPDATE task_attempts
           SET status = 'expired', error = 'Worker interrupted by a runtime restart.',
               completed_at = ?
           WHERE workflow_id = ? AND status = 'running'`,
        )
        .run(now, workflow.id);
      store.db
        .prepare(
          `UPDATE agent_tasks
           SET status = CASE
                 WHEN attempt_count >= max_attempts THEN 'failed'
                 ELSE 'queued'
               END,
               error = CASE
                 WHEN attempt_count >= max_attempts
                   THEN 'Interrupted after the final allowed attempt.'
                 ELSE NULL
               END,
               available_at = ?,
               completed_at = CASE
                 WHEN attempt_count >= max_attempts THEN ?
                 ELSE NULL
               END
           WHERE workflow_id = ? AND status = 'running'`,
        )
        .run(now, now, workflow.id);
      store.failBlockedAgentTasksInTransaction(
        workflow.workspace_id,
        workflow.id,
      );
      const progress = store.getAgentWorkflowProgress(
        workflow.workspace_id,
        workflow.id,
      );
      const terminalStatus =
        progress.completed === progress.total ? "completed" : "interrupted";
      store.db
        .prepare(
          `UPDATE agent_workflows
           SET status = ?,
               error = ?,
               completed_at = ?,
               checkpoint_json = COALESCE(checkpoint_json, ?)
           WHERE id = ? AND status = 'running'`,
        )
        .run(
          terminalStatus,
          terminalStatus === "completed"
            ? null
            : "Interrupted by a runtime restart.",
          terminalStatus === "completed" ? now : null,
          boundedJson({
            version: 1,
            capturedAt: now,
            reason: "runtime-restart",
          }),
          workflow.id,
        );
      store.refreshAgentWorkflowCheckpointInTransaction(
        workflow.workspace_id,
        workflow.id,
      );
      store.appendAgentWorkflowEventInTransaction(
        workflow.workspace_id,
        workflow.id,
        {
          type: `workflow.${terminalStatus}`,
          payload: {
            recoverable: terminalStatus !== "completed",
            reason: "runtime-restart",
          },
        },
      );
    }
    return workflows.length;
  });
}

export function implGetAgentWorkflowProgress(store, workspaceId, workflowId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  const rows = store.db
    .prepare(
      `SELECT status, COUNT(*) AS count
       FROM agent_tasks
       WHERE workflow_id = ? AND workspace_id = ?
       GROUP BY status`,
    )
    .all(id, workspaceId);
  const counts = Object.fromEntries(
    rows.map((row) => [row.status, Number(row.count)]),
  );
  return {
    queued: counts.queued || 0,
    running: counts.running || 0,
    completed: counts.completed || 0,
    failed: counts.failed || 0,
    cancelled: counts.cancelled || 0,
    total: Object.values(counts).reduce((sum, count) => sum + count, 0),
  };
}

export function implMapAgentWorkflow(store, row) {
  const tasks = store.db
    .prepare(
      `SELECT id, workflow_id, workspace_id, node_key, role, title, sequence,
              status, input_json, output_json, error, max_attempts,
              retry_delay_ms, timeout_ms, available_at, attempt_count,
              created_at, started_at, completed_at
       FROM agent_tasks
       WHERE workflow_id = ? AND workspace_id = ?
       ORDER BY sequence ASC`,
    )
    .all(row.id, row.workspace_id)
    .map((task) =>
      mapAgentTask(task, store.loadTaskDependencies(row.id, task.id)),
    );
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentRunId: row.agent_run_id || null,
    key: row.graph_key,
    name: row.name,
    version: Number(row.version),
    status: row.status,
    graph: parseJson(row.graph_json, {}),
    checkpoint: row.checkpoint_json
      ? parseJson(row.checkpoint_json, null)
      : null,
    maxConcurrency: Number(row.max_concurrency),
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    tasks,
    progress: store.getAgentWorkflowProgress(row.workspace_id, row.id),
  };
}

export function implLoadTaskDependencies(store, workflowId, taskId) {
  return store.db
    .prepare(
      `SELECT dependency.node_key
       FROM agent_task_edges e
       JOIN agent_tasks dependency ON dependency.id = e.from_task_id
       WHERE e.workflow_id = ? AND e.to_task_id = ?
       ORDER BY dependency.sequence ASC`,
    )
    .all(workflowId, taskId)
    .map((row) => row.node_key);
}

export function implGetTaskAttempt(store, workspaceId, workflowId, attemptId) {
  const row = store.db
    .prepare(
      `SELECT a.id, a.workflow_id, a.task_id, a.attempt_number, a.worker_id,
              a.status, a.lease_expires_at, a.heartbeat_at, a.result_json,
              a.error, a.started_at, a.completed_at
       FROM task_attempts a
       JOIN agent_workflows w ON w.id = a.workflow_id
       WHERE a.id = ? AND a.workflow_id = ? AND w.workspace_id = ?`,
    )
    .get(attemptId, workflowId, workspaceId);
  return row ? mapTaskAttempt(row) : null;
}

export function implGetTaskAttemptForOutcomeInTransaction(store, {
    workspaceId,
    workflowId: workflow,
    attemptId,
    leaseHash,
    workerId = null,
  }) {
  const row = store.db
    .prepare(
      `SELECT a.id, a.task_id, a.attempt_number, a.status AS attempt_status,
              a.lease_expires_at, a.result_json, a.error,
              t.max_attempts, t.retry_delay_ms
       FROM task_attempts a
       JOIN agent_tasks t ON t.id = a.task_id
       JOIN agent_workflows w ON w.id = a.workflow_id
       WHERE a.id = ? AND a.workflow_id = ? AND w.workspace_id = ?
         AND a.lease_token_hash = ?
         AND (? IS NULL OR a.worker_id = ?)`,
    )
    .get(attemptId, workflow, workspaceId, leaseHash, workerId, workerId);
  if (!row) throw new ApiError(404, "Task attempt not found.");
  return row;
}

export function implAssertAttemptLeaseActiveInTransaction(store, attempt) {
  if (
    parseStoredTimestamp(attempt.lease_expires_at, "task lease_expires_at") <=
    Date.now()
  ) {
    throw new ApiError(409, "The task lease has expired.");
  }
}

export function implReplayCompletedAgentTaskAttemptInTransaction(store, {
    workspaceId,
    workflowId,
    attempt,
    output,
  }) {
  const storedOutput = parseJson(attempt.result_json, undefined);
  const requestedOutput = parseJson(output, undefined);
  if (
    attempt.attempt_status !== "completed" ||
    !jsonValuesEqual(storedOutput, requestedOutput)
  ) {
    throw taskAttemptOutcomeConflict();
  }
  return store.replayTaskAttemptEventInTransaction({
    workspaceId,
    workflowId,
    attempt,
    eventType: "task.completed",
  });
}

export function implReplayFailedAgentTaskAttemptInTransaction(store, {
    workspaceId,
    workflowId,
    attempt,
    failure,
    cancelled,
  }) {
  const expectedStatus = cancelled ? "cancelled" : "failed";
  if (
    attempt.attempt_status !== expectedStatus ||
    attempt.error !== failure
  ) {
    throw taskAttemptOutcomeConflict();
  }
  return store.replayTaskAttemptEventInTransaction({
    workspaceId,
    workflowId,
    attempt,
    eventType: cancelled ? "task.cancelled" : "task.failed",
  });
}

export function implReplayTaskAttemptEventInTransaction(store, {
    workspaceId,
    workflowId,
    attempt,
    eventType,
  }) {
  const task = store.getAgentTaskInTransaction(workflowId, attempt.task_id);
  const record = store.getTaskAttemptInTransaction(workflowId, attempt.id);
  const event = store.getTaskAttemptTerminalEventInTransaction({
    workspaceId,
    workflowId,
    taskId: attempt.task_id,
    attemptNumber: record.attemptNumber,
    eventType,
  });
  return {
    task,
    attempt: record,
    event,
    replayed: true,
  };
}

export function implGetTaskAttemptTerminalEventInTransaction(store, {
    workspaceId,
    workflowId,
    taskId,
    attemptNumber,
    eventType,
  }) {
  const rows = store.db
    .prepare(
      `SELECT sequence, event_type, payload_json, created_at
       FROM run_events
       WHERE workspace_id = ? AND workflow_id = ?
         AND event_type IN ('task.completed', 'task.failed', 'task.cancelled')
       ORDER BY sequence DESC`,
    )
    .all(workspaceId, workflowId);
  const event = rows
    .map((row) => ({
      sequence: Number(row.sequence),
      type: row.event_type,
      payload: parseJson(row.payload_json, {}),
      createdAt: row.created_at,
    }))
    .find(
      (candidate) =>
        candidate.type === eventType &&
        candidate.payload?.taskId === taskId &&
        Number(candidate.payload?.attempt) === Number(attemptNumber),
    );
  if (!event) {
    throw new ApiError(500, "The committed task attempt event is missing.", {
      code: "task_attempt_event_missing",
    });
  }
  return event;
}

export function implGetAgentTaskInTransaction(store, workflowId, taskId) {
  const row = store.db
    .prepare(
      `SELECT id, workflow_id, workspace_id, node_key, role, title, sequence,
              status, input_json, output_json, error, max_attempts,
              retry_delay_ms, timeout_ms, available_at, attempt_count,
              created_at, started_at, completed_at
       FROM agent_tasks
       WHERE workflow_id = ? AND id = ?`,
    )
    .get(workflowId, taskId);
  if (!row) throw new ApiError(404, "Agent task not found.");
  return mapAgentTask(row, store.loadTaskDependencies(workflowId, taskId));
}

export function implGetTaskAttemptInTransaction(store, workflowId, attemptId) {
  const row = store.db
    .prepare(
      `SELECT id, workflow_id, task_id, attempt_number, worker_id, status,
              lease_expires_at, heartbeat_at, result_json, error, started_at,
              completed_at
       FROM task_attempts
       WHERE workflow_id = ? AND id = ?`,
    )
    .get(workflowId, attemptId);
  if (!row) throw new ApiError(404, "Task attempt not found.");
  return mapTaskAttempt(row);
}

export function implAppendAgentWorkflowEventInTransaction(store, workspaceId, workflowId, input) {
  const type = requiredString(input?.type, "event type", 120);
  const row = store.db
    .prepare(
      `SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
       FROM run_events
       WHERE workflow_id = ?`,
    )
    .get(workflowId);
  const sequence = Number(row?.sequence || 1);
  const createdAt = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO run_events
        (workflow_id, workspace_id, sequence, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      workflowId,
      workspaceId,
      sequence,
      type,
      boundedJson(input?.payload ?? {}),
      createdAt,
    );
  return { sequence, type, payload: input?.payload ?? {}, createdAt };
}

export function implRefreshAgentWorkflowCheckpointInTransaction(store, workspaceId, workflowId) {
  const tasks = store.db
    .prepare(
      `SELECT node_key, role, status, output_json, error, completed_at
       FROM agent_tasks
       WHERE workflow_id = ? AND workspace_id = ?
       ORDER BY sequence ASC`,
    )
    .all(workflowId, workspaceId);
  const checkpoint = {
    version: 1,
    capturedAt: new Date().toISOString(),
    completedTasks: Object.fromEntries(
      tasks
        .filter((task) => task.status === "completed")
        .map((task) => [
          task.node_key,
          {
            role: task.role,
            output: parseJson(task.output_json, {}),
            completedAt: task.completed_at,
          },
        ]),
    ),
    failedTasks: Object.fromEntries(
      tasks
        .filter((task) => task.status === "failed")
        .map((task) => [
          task.node_key,
          { error: task.error, completedAt: task.completed_at },
        ]),
    ),
  };
  store.db
    .prepare(
      "UPDATE agent_workflows SET checkpoint_json = ? WHERE id = ? AND workspace_id = ?",
    )
    .run(boundedJson(checkpoint), workflowId, workspaceId);
}

export function implRunHousekeeping(store, options = {}) {
  const now = Date.now();
  const currentTime = new Date(now).toISOString();
  const cutoffs = {
    workflowRuns: retentionCutoff(now, options.workflowRetentionDays, 90),
    agentRuns: retentionCutoff(now, options.agentRetentionDays, 90),
    knowledge: retentionCutoff(now, options.knowledgeRetentionDays, 30),
    proposals: retentionCutoff(now, options.proposalRetentionDays, 90),
    audit: retentionCutoff(now, options.auditRetentionDays, 365),
    usage: retentionCutoff(now, options.usageRetentionDays, 365),
  };
  return store.withTransaction(() => {
    const expiredProposals = store.expireRepositoryProposalsInTransaction({
      now: currentTime,
      source: "housekeeping",
    });
    const sessions = store.cleanupExpiredSessions();
    const mfaChallenges = store.cleanupExpiredMfaChallenges();
    const workflowRuns = store.db
      .prepare(
        `UPDATE workflow_runs
         SET deleted_at = ?
         WHERE deleted_at IS NULL
           AND status NOT IN ('running', 'queued')
           AND started_at < ?`,
      )
      .run(new Date().toISOString(), cutoffs.workflowRuns).changes;
    const agentRuns = store.db
      .prepare(
        `UPDATE agent_runs
         SET deleted_at = ?
         WHERE deleted_at IS NULL
           AND status NOT IN ('running', 'queued')
           AND started_at < ?`,
      )
      .run(new Date().toISOString(), cutoffs.agentRuns).changes;
    const knowledge = store.db
      .prepare(
        `UPDATE knowledge_chunks
         SET deleted_at = ?
         WHERE deleted_at IS NULL AND created_at < ?`,
      )
      .run(new Date().toISOString(), cutoffs.knowledge).changes;
    const proposals = store.db
      .prepare(
        `UPDATE repository_proposals
         SET deleted_at = ?
         WHERE deleted_at IS NULL
           AND status IN ('expired', 'rejected', 'failed', 'applied')
           AND created_at < ?`,
      )
      .run(new Date().toISOString(), cutoffs.proposals).changes;
    const audit = store.db
      .prepare("DELETE FROM audit_log WHERE created_at < ?")
      .run(cutoffs.audit).changes;
    const usage = store.db
      .prepare("DELETE FROM usage_events WHERE created_at < ?")
      .run(cutoffs.usage).changes;
    return {
      expiredProposals,
      sessions,
      mfaChallenges,
      workflowRuns,
      agentRuns,
      knowledge,
      proposals,
      audit,
      usage,
      cutoffs,
    };
  });
}

export function implGetDatabaseHealth(store) {
  if (store.closed) {
    return {
      ok: false,
      schema: store.schemaInfo || null,
      error: "The database connection is closed.",
    };
  }
  try {
    const ok = store.db.prepare("SELECT 1 AS ok").get()?.ok === 1;
    return {
      ok,
      schema: getSchemaInfo(store.db),
      journalMode: store.db.prepare("PRAGMA journal_mode").get()?.journal_mode,
      foreignKeys:
        store.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys === 1,
    };
  } catch (error) {
    return {
      ok: false,
      schema: store.schemaInfo || null,
      error:
        error instanceof Error
          ? error.message
          : "Database health check failed.",
    };
  }
}

export function implGet(store, workspaceId) {
  assertWorkspaceId(workspaceId);
  const row = store.db
    .prepare(
      `SELECT id, name, state_json, revision, created_at, updated_at,
              repository_key
       FROM workspaces
       WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(workspaceId);

  if (!row) return null;

  return {
    id: row.id,
    name: row.name,
    state: JSON.parse(sqliteText(row.state_json, "workspace state_json")),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    repositoryKey: row.repository_key,
  };
}

export function implSave(store, workspaceId, state, expectedRevision = 0) {
  assertWorkspaceId(workspaceId);
  assertWorkspaceState(state);
  const revision = Number(expectedRevision);
  if (!Number.isInteger(revision) || revision < 0) {
    throw new ApiError(400, "The workspace revision is invalid.");
  }

  const now = new Date().toISOString();
  const serialized = JSON.stringify(state);

  return store.withTransaction(() => {
    const current = store.db
      .prepare(
        "SELECT revision FROM workspaces WHERE id = ? AND deleted_at IS NULL",
      )
      .get(workspaceId);

    if (!current) {
      throw new ApiError(404, "Workspace not found.");
    }

    if (current.revision !== revision) {
      throw new ApiError(409, "The workspace changed in another session.", {
        revision: current.revision,
      });
    }

    store.db
      .prepare(
        `UPDATE workspaces
         SET state_json = ?, revision = ?, updated_at = ?
         WHERE id = ? AND revision = ?`,
      )
      .run(serialized, revision + 1, now, workspaceId, revision);
    return {
      id: workspaceId,
      state: JSON.parse(serialized),
      revision: revision + 1,
      updatedAt: now,
    };
  });
}

export function implDelete(store, workspaceId) {
  assertWorkspaceId(workspaceId);
  return store.withTransaction(() => {
    const now = new Date().toISOString();
    const workspace = store.db
      .prepare(
        `UPDATE workspaces
         SET deleted_at = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(now, now, workspaceId);
    if (!workspace.changes) return false;
    for (const table of [
      "workflow_runs",
      "knowledge_chunks",
      "agent_runs",
      "repository_proposals",
    ]) {
      store.db
        .prepare(
          `UPDATE ${table}
           SET deleted_at = ?
           WHERE workspace_id = ? AND deleted_at IS NULL`,
        )
        .run(now, workspaceId);
    }
    return true;
  });
}
