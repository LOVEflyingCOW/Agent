import {
  ApiError,
  assertWorkspaceId,
  boundedJson,
  clampInteger,
  optionalString,
  parseJson,
  requiredString,
  sqliteText,
} from "./helpers.mjs";

/**
   * @param {string} workspaceId
   * @param {string | null} [workflowId]
   */
export function implExpireAgentTaskLeasesInTransaction(store, workspaceId, workflowId = null, limit = 500) {
  const now = new Date().toISOString();
  const maximum = clampInteger(limit, 1, 500, 500);
  const rows = store.db
    .prepare(
      `SELECT a.id, a.workflow_id, a.task_id, a.attempt_number,
              t.max_attempts, t.retry_delay_ms
       FROM task_attempts a
       JOIN agent_tasks t ON t.id = a.task_id AND t.workspace_id = ?
       JOIN agent_workflows w ON w.id = a.workflow_id AND w.workspace_id = ?
       WHERE a.status = 'running'
         AND a.lease_expires_at <= ?
         AND (? IS NULL OR a.workflow_id = ?)
       ORDER BY a.lease_expires_at
       LIMIT ?`,
    )
    .all(workspaceId, workspaceId, now, workflowId, workflowId, maximum);
  const expired = [];
  for (const row of rows) {
    const attemptUpdate = store.db
      .prepare(
        `UPDATE task_attempts
         SET status = 'expired', error = 'Task lease expired.',
             completed_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(now, row.id);
    if (!attemptUpdate.changes) continue;
    const exhausted = Number(row.attempt_number) >= Number(row.max_attempts);
    const retryDelayMs = Math.min(
      60_000,
      Number(row.retry_delay_ms) *
        2 ** Math.max(0, Number(row.attempt_number) - 1),
    );
    store.db
      .prepare(
        `UPDATE agent_tasks
         SET status = ?, error = 'Task lease expired.',
             available_at = ?, completed_at = ?
         WHERE id = ? AND workflow_id = ? AND workspace_id = ?
           AND status = 'running'`,
      )
      .run(
        exhausted ? "failed" : "queued",
        new Date(Date.now() + (exhausted ? 0 : retryDelayMs)).toISOString(),
        exhausted ? now : null,
        row.task_id,
        row.workflow_id,
        workspaceId,
      );
    const event = store.appendAgentWorkflowEventInTransaction(
      workspaceId,
      row.workflow_id,
      {
        type: "task.lease_expired",
        payload: {
          taskId: row.task_id,
          attemptId: row.id,
          exhausted,
        },
      },
    );
    const deadLetter = exhausted
      ? store.createDeadLetterInTransaction(workspaceId, {
          workflowId: row.workflow_id,
          taskId: row.task_id,
          attemptId: row.id,
          failureReason: "Task lease expired.",
          payload: {
            attemptNumber: Number(row.attempt_number),
            maxAttempts: Number(row.max_attempts),
            source: "lease_expiry",
          },
        })
      : null;
    expired.push({
      attemptId: row.id,
      workflowId: row.workflow_id,
      taskId: row.task_id,
      exhausted,
      deadLetter,
      event,
    });
  }
  return expired;
}

export function implFinishAgentWorkflow(store, workspaceId, workflowId, input = {}) {
  return store.finishAgentWorkflowWithEvent(workspaceId, workflowId, input)
    .workflow;
}

export function implFinishAgentWorkflowWithEvent(store, workspaceId, workflowId, input = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  const status = ["failed", "cancelled"].includes(input.status)
    ? input.status
    : "completed";
  const error = optionalString(input.error, 8_000);
  const now = new Date().toISOString();
  let event = null;
  store.withTransaction(() => {
    const result = store.db
      .prepare(
        `UPDATE agent_workflows
         SET status = ?, error = ?, completed_at = ?,
             checkpoint_json = COALESCE(checkpoint_json, ?)
         WHERE id = ? AND workspace_id = ?
           AND status IN ('running', 'interrupted')`,
      )
      .run(status, error, now, boundedJson({}), id, workspaceId);
    if (!result.changes) {
      const existing = store.getAgentWorkflow(workspaceId, id);
      if (!existing) throw new ApiError(404, "Agent workflow not found.");
      return;
    }
    event = store.appendAgentWorkflowEventInTransaction(workspaceId, id, {
      type: `workflow.${status}`,
      payload: { error: error || null },
    });
  });
  return {
    workflow: store.getAgentWorkflow(workspaceId, id),
    event,
  };
}

export function implCancelAgentWorkflow(store, workspaceId, workflowId, reason = "Workflow cancelled.") {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  const failure = optionalString(reason, 8_000) || "Workflow cancelled.";
  const now = new Date().toISOString();
  store.withTransaction(() => {
    const workflow = store.db
      .prepare(
        `SELECT status
         FROM agent_workflows
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    if (!workflow) throw new ApiError(404, "Agent workflow not found.");
    if (
      !["running", "interrupted"].includes(
        sqliteText(workflow.status, "agent workflow status"),
      )
    ) {
      return;
    }

    store.db
      .prepare(
        `UPDATE task_attempts
         SET status = 'cancelled', error = ?, completed_at = ?
         WHERE workflow_id = ? AND status = 'running'
           AND EXISTS (
             SELECT 1 FROM agent_workflows w
             WHERE w.id = task_attempts.workflow_id
               AND w.workspace_id = ?
           )`,
      )
      .run(failure, now, id, workspaceId);
    store.db
      .prepare(
        `UPDATE agent_tasks
         SET status = CASE
               WHEN status = 'completed' THEN status
               ELSE 'cancelled'
             END,
             error = CASE WHEN status = 'completed' THEN error ELSE ? END,
             completed_at = CASE WHEN status = 'completed' THEN completed_at ELSE ? END
         WHERE workflow_id = ? AND workspace_id = ?
           AND status IN ('queued', 'running', 'failed')`,
      )
      .run(failure, now, id, workspaceId);
    store.db
      .prepare(
        `UPDATE agent_workflows
         SET status = 'cancelled', error = ?, completed_at = ?
         WHERE id = ? AND workspace_id = ?
           AND status IN ('running', 'interrupted')`,
      )
      .run(failure, now, id, workspaceId);
    store.appendAgentWorkflowEventInTransaction(workspaceId, id, {
      type: "workflow.cancelled",
      payload: { error: failure },
    });
  });
  return store.getAgentWorkflow(workspaceId, id);
}

export function implResumeAgentWorkflow(store, workspaceId, workflowId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  const now = new Date().toISOString();
  store.withTransaction(() => {
    const workflow = store.db
      .prepare(
        `SELECT id
         FROM agent_workflows
         WHERE id = ? AND workspace_id = ? AND status IN ('running', 'interrupted', 'failed')`,
      )
      .get(id, workspaceId);
    if (!workflow) {
      throw new ApiError(
        409,
        "Only interrupted, failed, or running workflows can resume.",
      );
    }
    store.expireAgentTaskLeasesInTransaction(workspaceId, id);
    const live = store.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM task_attempts a
         JOIN agent_workflows w ON w.id = a.workflow_id
         WHERE a.workflow_id = ? AND w.workspace_id = ?
           AND a.status = 'running' AND a.lease_expires_at > ?`,
      )
      .get(id, workspaceId, new Date().toISOString());
    if (Number(live?.count || 0) > 0) {
      throw new ApiError(
        409,
        "The workflow still has a live lease and cannot be resumed concurrently.",
      );
    }
    store.db
      .prepare(
        `UPDATE agent_workflows
         SET status = 'running', error = NULL, completed_at = NULL
         WHERE id = ? AND workspace_id = ?`,
      )
      .run(id, workspaceId);
    const reopened = store.db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'queued', error = NULL, available_at = ?,
             max_attempts = CASE
               WHEN attempt_count >= max_attempts
                 THEN attempt_count + 1
               ELSE max_attempts
             END,
             completed_at = NULL
         WHERE workflow_id = ? AND workspace_id = ?
           AND status IN ('running', 'failed')`,
      )
      .run(now, id, workspaceId);
    store.appendAgentWorkflowEventInTransaction(workspaceId, id, {
      type: "workflow.resumed",
      payload: { reopenedTasks: reopened.changes },
    });
  });
  return store.getAgentWorkflow(workspaceId, id);
}

export function implReconcileAgentWorkflowStatus(store, workspaceId, workflowId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  store.withTransaction(() => {
    const workflow = store.db
      .prepare(
        `SELECT status
         FROM agent_workflows
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    if (!workflow) throw new ApiError(404, "Agent workflow not found.");
    if (workflow.status !== "running") return;

    store.failBlockedAgentTasksInTransaction(workspaceId, id);
    const progress = store.getAgentWorkflowProgress(workspaceId, id);
    let status = null;
    let error = null;
    if (progress.total > 0 && progress.completed === progress.total) {
      status = "completed";
    } else if (
      progress.running === 0 &&
      progress.queued === 0 &&
      progress.failed > 0
    ) {
      status = "failed";
      error = "One or more required tasks failed.";
    } else if (
      progress.running === 0 &&
      progress.queued === 0 &&
      progress.cancelled > 0
    ) {
      status = "cancelled";
      error = "Workflow cancelled.";
    }
    if (!status) {
      store.refreshAgentWorkflowCheckpointInTransaction(workspaceId, id);
      return;
    }
    const now = new Date().toISOString();
    store.db
      .prepare(
        `UPDATE agent_workflows
         SET status = ?, error = ?, completed_at = ?,
             checkpoint_json = COALESCE(checkpoint_json, ?)
         WHERE id = ? AND workspace_id = ? AND status = 'running'`,
      )
      .run(status, error, now, boundedJson({}), id, workspaceId);
    store.refreshAgentWorkflowCheckpointInTransaction(workspaceId, id);
    store.appendAgentWorkflowEventInTransaction(workspaceId, id, {
      type: `workflow.${status}`,
      payload: { error },
    });
  });
  return store.getAgentWorkflow(workspaceId, id);
}

export function implAppendAgentWorkflowEvent(store, workspaceId, workflowId, input) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  return store.withTransaction(() =>
    store.appendAgentWorkflowEventInTransaction(workspaceId, id, input),
  );
}

export function implListAgentWorkflowEvents(store, workspaceId, workflowId, afterSequence = 0, limit = 500) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  const after = clampInteger(afterSequence, 0, Number.MAX_SAFE_INTEGER, 0);
  const rows = store.db
    .prepare(
      `SELECT sequence, event_type, payload_json, created_at
       FROM run_events
       WHERE workspace_id = ? AND workflow_id = ? AND sequence > ?
       ORDER BY sequence ASC
       LIMIT ?`,
    )
    .all(workspaceId, id, after, clampInteger(limit, 1, 2_000, 500));
  return rows.map((row) => ({
    sequence: Number(row.sequence),
    type: row.event_type,
    payload: parseJson(row.payload_json, {}),
    createdAt: row.created_at,
  }));
}
