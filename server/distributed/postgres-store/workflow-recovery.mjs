import {
  DistributedStoreError,
  appendEvent,
  boundedObject,
  clampInteger,
  createDeadLetter,
  finalizeWorkflowIfTerminal,
  loadWorkflow,
  mapAttempt,
  mapEvent,
  optionalText,
  requiredText,
} from "./helpers.mjs";

export async function implReclaimExpiredAttempts(store, workspaceId, limit = 50) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  const maximum = clampInteger(limit, 1, 500, 50);
  return store.withTransaction(
    async (client) => {
      const expiredWorkflows = await client.query(
        `SELECT w.id
         FROM agent_workflows w
         WHERE w.status = 'running'
           AND w.workspace_id = $2
           AND EXISTS (
             SELECT 1
             FROM task_attempts a
             WHERE a.workflow_id = w.id
               AND a.workspace_id = w.workspace_id
               AND a.status = 'running'
               AND a.lease_expires_at <= clock_timestamp()
           )
         ORDER BY w.id
         FOR UPDATE OF w SKIP LOCKED
         LIMIT $1`,
        [maximum, normalizedWorkspaceId],
      );
      const reclaimed = [];
      for (const workflowRow of expiredWorkflows.rows) {
        const remaining = maximum - reclaimed.length;
        if (remaining <= 0) break;
        const expired = await client.query(
          `SELECT a.id
           FROM task_attempts a
           WHERE a.workspace_id = $2
             AND a.workflow_id = $1
             AND a.status = 'running'
             AND a.lease_expires_at <= clock_timestamp()
           ORDER BY a.lease_expires_at
           FOR UPDATE OF a SKIP LOCKED
           LIMIT $3`,
          [workflowRow.id, normalizedWorkspaceId, remaining],
        );
        for (const row of expired.rows) {
          const current = await client.query(
            `SELECT a.*, t.max_attempts, t.retry_delay_ms
             FROM task_attempts a
             JOIN agent_tasks t ON t.id = a.task_id
             WHERE a.id = $1
               AND a.workspace_id = $2
             FOR UPDATE OF a, t`,
            [row.id, normalizedWorkspaceId],
          );
          const attempt = current.rows[0];
          if (!attempt || attempt.status !== "running") continue;
          const exhausted =
            Number(attempt.attempt_number) >= Number(attempt.max_attempts);
          const retryDelayMs = Math.min(
            60_000,
            Number(attempt.retry_delay_ms) *
              2 ** Math.max(0, Number(attempt.attempt_number) - 1),
          );
          await client.query(
            `UPDATE task_attempts
             SET status = 'expired', error = 'Task lease expired.',
                 completed_at = clock_timestamp()
             WHERE id = $1`,
            [attempt.id],
          );
          await client.query(
            `UPDATE agent_tasks
             SET status = $2, error = 'Task lease expired.',
                 available_at = clock_timestamp() + ($3::text || ' milliseconds')::interval,
                 completed_at = $4
             WHERE id = $1 AND status = 'running'`,
            [
              attempt.task_id,
              exhausted ? "failed" : "queued",
              exhausted ? 0 : retryDelayMs,
              exhausted ? store.now() : null,
            ],
          );
          const deadLetter = exhausted
            ? await createDeadLetter(client, {
                workspaceId: attempt.workspace_id,
                workflowId: attempt.workflow_id,
                taskId: attempt.task_id,
                attemptId: attempt.id,
                failure: "Task lease expired.",
                payload: {
                  attemptNumber: Number(attempt.attempt_number),
                  maxAttempts: Number(attempt.max_attempts),
                  source: "lease_expiry",
                },
                now: store.now(),
              })
            : null;
          const event = await appendEvent(client, {
            workspaceId: attempt.workspace_id,
            workflowId: attempt.workflow_id,
            type: "task.lease_expired",
            payload: {
              taskId: attempt.task_id,
              attemptId: attempt.id,
              exhausted,
              deadLetterId: deadLetter?.id || null,
            },
            attemptId: attempt.id,
            now: store.now(),
          });
          const workflow = await finalizeWorkflowIfTerminal(
            client,
            attempt.workspace_id,
            attempt.workflow_id,
            store.now(),
          );
          reclaimed.push({
            attemptId: attempt.id,
            workflowId: attempt.workflow_id,
            taskId: attempt.task_id,
            exhausted,
            deadLetter,
            event,
            workflow,
          });
        }
      }
      return reclaimed;
    },
    { workspaceId: normalizedWorkspaceId },
  );
}

export async function implListWorkspaceIdsWithExpiredAttempts(store, limit = 100) {
  const maximum = clampInteger(limit, 1, 500, 100);
  const result = await store.pool.query(
    `SELECT workspace_id
     FROM distributed_list_expired_lease_workspaces($1)`,
    [maximum],
  );
  return result.rows.map((row) => String(row.workspace_id));
}

export async function implCancelWorkflow(store, workspaceId, workflowId, reason = "Workflow cancelled.") {
  const failure = optionalText(reason, 8_000) || "Workflow cancelled.";
  return store.withTransaction(
    async (client) => {
      const workflow = await client.query(
        `SELECT id, status FROM agent_workflows
         WHERE id = $1 AND workspace_id = $2
         FOR UPDATE`,
        [workflowId, workspaceId],
      );
      if (!workflow.rows[0]) {
        throw new DistributedStoreError(404, "Agent workflow not found.");
      }
      if (["cancelled", "completed", "failed"].includes(workflow.rows[0].status)) {
        return loadWorkflow(client, workspaceId, workflowId);
      }
      await client.query(
        `UPDATE task_attempts
         SET status = 'cancelled', error = $3, completed_at = clock_timestamp()
         WHERE workflow_id = $1 AND workspace_id = $2 AND status = 'running'`,
        [workflowId, workspaceId, failure],
      );
      await client.query(
        `UPDATE agent_tasks
         SET status = CASE WHEN status = 'completed' THEN status ELSE 'cancelled' END,
             error = CASE WHEN status = 'completed' THEN error ELSE $3 END,
             completed_at = CASE WHEN status = 'completed' THEN completed_at ELSE clock_timestamp() END
         WHERE workflow_id = $1 AND workspace_id = $2
           AND status IN ('queued', 'running', 'failed')`,
        [workflowId, workspaceId, failure],
      );
      await client.query(
        `UPDATE agent_workflows
         SET status = 'cancelled', error = $3, completed_at = clock_timestamp()
         WHERE id = $1 AND workspace_id = $2`,
        [workflowId, workspaceId, failure],
      );
      await appendEvent(client, {
        workspaceId,
        workflowId,
        type: "workflow.cancelled",
        payload: { error: failure },
        now: store.now(),
      });
      return loadWorkflow(client, workspaceId, workflowId);
    },
    { workspaceId },
  );
}

export async function implResumeWorkflow(store, workspaceId, workflowId) {
  return store.withTransaction(
    async (client) => {
      const workflow = await client.query(
        `SELECT id, status FROM agent_workflows
         WHERE id = $1 AND workspace_id = $2
         FOR UPDATE`,
        [workflowId, workspaceId],
      );
      if (!workflow.rows[0]) {
        throw new DistributedStoreError(404, "Agent workflow not found.");
      }
      if (!["running", "interrupted", "failed"].includes(workflow.rows[0].status)) {
        throw new DistributedStoreError(
          409,
          "Only interrupted, failed, or running workflows can resume.",
        );
      }
      const live = await client.query(
        `SELECT 1 FROM task_attempts
         WHERE workflow_id = $1 AND workspace_id = $2
           AND status = 'running' AND lease_expires_at > clock_timestamp()
         LIMIT 1`,
        [workflowId, workspaceId],
      );
      if (live.rows[0]) {
        throw new DistributedStoreError(
          409,
          "The workflow still has a live lease and cannot be resumed concurrently.",
        );
      }
      await client.query(
        `UPDATE agent_workflows
         SET status = 'running', error = NULL, completed_at = NULL
         WHERE id = $1 AND workspace_id = $2`,
        [workflowId, workspaceId],
      );
      const reopened = await client.query(
        `UPDATE agent_tasks
         SET status = 'queued', error = NULL,
             available_at = clock_timestamp(), completed_at = NULL,
             max_attempts = CASE
               WHEN attempt_count >= max_attempts
                 THEN attempt_count + 1
               ELSE max_attempts
             END
         WHERE workflow_id = $1 AND workspace_id = $2
           AND status IN ('running', 'failed')
         RETURNING id`,
        [workflowId, workspaceId],
      );
      await appendEvent(client, {
        workspaceId,
        workflowId,
        type: "workflow.resumed",
        payload: { reopenedTasks: reopened.rowCount || 0 },
        now: store.now(),
      });
      return loadWorkflow(client, workspaceId, workflowId);
    },
    { workspaceId },
  );
}

export async function implAppendEvent(store, workspaceId, workflowId, input) {
  return store.withTransaction(
    (client) =>
      appendEvent(client, {
        workspaceId,
        workflowId,
        type: requiredText(input?.type, "eventType", 120),
        payload: boundedObject(input?.payload),
        traceId: optionalText(input?.traceId, 64),
        attemptId: optionalText(input?.attemptId, 120),
        now: store.now(),
      }),
    { workspaceId },
  );
}

export async function implListEventsAfter(store, workspaceId, workflowId, after = 0, limit = 500) {
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT sequence, event_type, payload_json, trace_id, attempt_id,
                created_at
         FROM run_events
         WHERE workspace_id = $1 AND workflow_id = $2 AND sequence > $3
         ORDER BY sequence
         LIMIT $4`,
        [
          workspaceId,
          workflowId,
          clampInteger(after, 0, Number.MAX_SAFE_INTEGER, 0),
          clampInteger(limit, 1, 2_000, 500),
        ],
      );
      return result.rows.map(mapEvent);
    },
    { workspaceId },
  );
}

export async function implListEventsForWorkspace(store, workspaceId, afterEventId = 0, limit = 250) {
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT id, workspace_id, workflow_id, sequence, event_type,
                payload_json, trace_id, attempt_id, created_at
         FROM run_events
         WHERE workspace_id = $1 AND id > $2
         ORDER BY id
         LIMIT $3`,
        [
          workspaceId,
          clampInteger(afterEventId, 0, Number.MAX_SAFE_INTEGER, 0),
          clampInteger(limit, 1, 1_000, 250),
        ],
      );
      return result.rows.map((row) => ({
        ...mapEvent(row),
        eventId: Number(row.id),
        workspaceId: row.workspace_id,
        workflowId: row.workflow_id,
      }));
    },
    { workspaceId },
  );
}

export async function implGetTaskAttempt(store, workspaceId, workflowId, attemptId) {
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT * FROM task_attempts
         WHERE workspace_id = $1 AND workflow_id = $2 AND id = $3`,
        [workspaceId, workflowId, attemptId],
      );
      return result.rows[0] ? mapAttempt(result.rows[0]) : null;
    },
    { workspaceId },
  );
}
