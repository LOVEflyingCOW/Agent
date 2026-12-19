import {
  ApiError,
  assertRunId,
  assertWorkspaceId,
  boundedJson,
  clampInteger,
  jsonPreview,
  normalizeWorkerCapabilities,
  optionalString,
  parseJson,
  randomBytes,
  randomUUID,
  requiredLeaseToken,
  requiredString,
  sha256,
  taskJson,
} from "./helpers.mjs";

export function implCreateAgentWorkflow(store, workspaceId, input) {
  assertWorkspaceId(workspaceId);
  const graphKey = requiredString(input?.key, "key", 120);
  const name = requiredString(input?.name, "name", 180);
  const version = clampInteger(input?.version, 1, 100_000, 1);
  const maxConcurrency = clampInteger(input?.maxConcurrency, 1, 32, 4);
  const agentRunId = optionalString(input?.agentRunId, 80);
  if (agentRunId) {
    assertRunId(agentRunId);
    store.requireAgentRun(workspaceId, agentRunId);
  }
  if (!Array.isArray(input?.nodes) || !input.nodes.length) {
    throw new ApiError(400, "A durable workflow requires at least one task.");
  }

  const workflowId = randomUUID();
  const createdAt = new Date().toISOString();
  const graphSnapshot = {
    ...input,
    nodes: input.nodes.map((node) => ({
      ...node,
      input: {},
    })),
  };
  const taskIds = new Map();
  const tasks = input.nodes.map((node) => {
    const id = randomUUID();
    taskIds.set(node.key, id);
    return {
      ...node,
      id,
    };
  });
  const edges = Array.isArray(input.edges) ? input.edges : [];

  store.withTransaction(() => {
    store.db
      .prepare(
        `INSERT INTO agent_workflows
          (id, workspace_id, agent_run_id, graph_key, name, version, status,
           graph_json, checkpoint_json, max_concurrency, error, created_at,
           started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, ?, NULL, ?, ?, NULL)`,
      )
      .run(
        workflowId,
        workspaceId,
        agentRunId,
        graphKey,
        name,
        version,
        boundedJson(graphSnapshot),
        maxConcurrency,
        createdAt,
        createdAt,
      );

    const insertTask = store.db.prepare(
      `INSERT INTO agent_tasks
        (id, workflow_id, workspace_id, node_key, role, title, sequence,
         status, input_json, output_json, error, max_attempts,
         retry_delay_ms, timeout_ms, available_at, attempt_count, created_at,
         started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, ?, ?, ?, ?,
               0, ?, NULL, NULL)`,
    );
    for (const task of tasks) {
      insertTask.run(
        task.id,
        workflowId,
        workspaceId,
        requiredString(task.key, "task key", 64),
        requiredString(task.role, "task role", 80),
        requiredString(task.title, "task title", 180),
        clampInteger(task.sequence, 1, 10_000, 1),
        taskJson(task.input || {}),
        clampInteger(task.maxAttempts, 1, 5, 1),
        clampInteger(task.retryDelayMs, 0, 60_000, 1_000),
        clampInteger(task.timeoutMs, 1_000, 600_000, 180_000),
        createdAt,
        createdAt,
      );
    }
    const insertEdge = store.db.prepare(
      `INSERT INTO agent_task_edges (workflow_id, from_task_id, to_task_id)
       VALUES (?, ?, ?)`,
    );
    for (const edge of edges) {
      const fromTaskId = taskIds.get(edge.from);
      const toTaskId = taskIds.get(edge.to);
      if (!fromTaskId || !toTaskId) {
        throw new ApiError(400, "A task edge references an unknown node.");
      }
      insertEdge.run(workflowId, fromTaskId, toTaskId);
    }
    store.appendAgentWorkflowEventInTransaction(workspaceId, workflowId, {
      type: "workflow.started",
      payload: {
        graphKey,
        name,
        version,
        taskCount: tasks.length,
        maxConcurrency,
      },
    });
  });

  return store.getAgentWorkflow(workspaceId, workflowId);
}

export function implGetAgentWorkflow(store, workspaceId, workflowId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, agent_run_id, graph_key, name, version, status,
              graph_json, checkpoint_json, max_concurrency, error, created_at,
              started_at, completed_at
       FROM agent_workflows
       WHERE id = ? AND workspace_id = ?`,
    )
    .get(id, workspaceId);
  if (!row) return null;
  return store.mapAgentWorkflow(row);
}

export function implGetAgentWorkflowByRun(store, workspaceId, agentRunId) {
  assertWorkspaceId(workspaceId);
  assertRunId(agentRunId);
  const row = store.db
    .prepare(
      `SELECT id
       FROM agent_workflows
       WHERE workspace_id = ? AND agent_run_id = ?
       ORDER BY started_at DESC
       LIMIT 1`,
    )
    .get(workspaceId, agentRunId);
  return row ? store.getAgentWorkflow(workspaceId, row.id) : null;
}

export function implListAgentWorkflows(store, workspaceId, limit = 20) {
  assertWorkspaceId(workspaceId);
  const rows = store.db
    .prepare(
      `SELECT id
       FROM agent_workflows
       WHERE workspace_id = ?
       ORDER BY started_at DESC
       LIMIT ?`,
    )
    .all(workspaceId, clampInteger(limit, 1, 100, 20));
  return rows
    .map((row) => store.getAgentWorkflow(workspaceId, row.id))
    .filter(Boolean);
}

export function implClaimReadyAgentTask(store, workspaceId, workflowId, input) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  return store.claimAgentTaskInTransaction(workspaceId, input, id);
}

export function implClaimNextReadyAgentTask(store, workspaceId, input) {
  assertWorkspaceId(workspaceId);
  return store.claimAgentTaskInTransaction(workspaceId, input, null);
}

/**
   * @param {string} workspaceId
   * @param {{ workerId?: string; leaseSeconds?: number; roles?: string[] }} input
   * @param {string | null} [workflowId]
   */
export function implClaimAgentTaskInTransaction(store, workspaceId, input, workflowId = null) {
  const workerId = requiredString(input?.workerId, "workerId", 120);
  const leaseSeconds = clampInteger(input?.leaseSeconds, 5, 900, 30);
  const roles = Array.isArray(input?.roles)
    ? normalizeWorkerCapabilities({ roles: input.roles }).roles
    : null;
  const roleClause = roles
    ? `AND t.role IN (${roles.map(() => "?").join(", ")})`
    : "";
  const workflowClause = workflowId ? "AND w.id = ?" : "";
  const rawLeaseToken = randomBytes(32).toString("hex");
  const leaseHash = sha256(rawLeaseToken);
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseExpiresAt = new Date(
    now.getTime() + leaseSeconds * 1_000,
  ).toISOString();

  return store.withTransaction(() => {
    const task = store.db
      .prepare(
        `SELECT t.id, t.workflow_id, t.node_key, t.role, t.title, t.sequence,
                t.input_json, t.max_attempts, t.retry_delay_ms, t.timeout_ms,
                t.attempt_count
         FROM agent_tasks t
         JOIN agent_workflows w ON w.id = t.workflow_id
         WHERE t.workspace_id = ?
           AND w.workspace_id = ?
           AND w.status = 'running'
           ${workflowClause}
           AND t.status = 'queued'
           AND t.available_at <= ?
           AND t.attempt_count < t.max_attempts
           ${roleClause}
           AND NOT EXISTS (
             SELECT 1
             FROM agent_task_edges e
             JOIN agent_tasks dependency ON dependency.id = e.from_task_id
             WHERE e.to_task_id = t.id
               AND dependency.status <> 'completed'
           )
         ORDER BY t.sequence ASC
         LIMIT 1`,
      )
      .get(
        workspaceId,
        workspaceId,
        ...(workflowId ? [workflowId] : []),
        nowIso,
        ...(roles || []),
      );
    if (!task) return null;
    const claimedWorkflowId = task.workflow_id;

    const dependencies = store.db
      .prepare(
        `SELECT dependency.node_key, dependency.role, dependency.output_json,
                dependency.error
         FROM agent_task_edges e
         JOIN agent_tasks dependency ON dependency.id = e.from_task_id
         WHERE e.workflow_id = ? AND e.to_task_id = ?
         ORDER BY dependency.sequence ASC`,
      )
      .all(claimedWorkflowId, task.id)
      .map((dependency) => ({
        key: dependency.node_key,
        role: dependency.role,
        output: dependency.output_json
          ? parseJson(dependency.output_json, null)
          : null,
        error: dependency.error || null,
      }));

    const attemptNumber = Number(task.attempt_count) + 1;
    const attemptId = randomUUID();
    const update = store.db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'running', attempt_count = ?, started_at = COALESCE(started_at, ?),
             completed_at = NULL, error = NULL
         WHERE id = ? AND workflow_id = ? AND workspace_id = ?
           AND status = 'queued'`,
      )
      .run(attemptNumber, nowIso, task.id, claimedWorkflowId, workspaceId);
    if (update.changes !== 1) return null;

    store.db
      .prepare(
        `INSERT INTO task_attempts
          (id, workflow_id, task_id, attempt_number, worker_id,
           lease_token_hash, status, lease_expires_at, heartbeat_at,
           result_json, error, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL, NULL, ?, NULL)`,
      )
      .run(
        attemptId,
        claimedWorkflowId,
        task.id,
        attemptNumber,
        workerId,
        leaseHash,
        leaseExpiresAt,
        nowIso,
        nowIso,
      );

    const event = store.appendAgentWorkflowEventInTransaction(
      workspaceId,
      claimedWorkflowId,
      {
        type: "task.started",
        payload: {
          taskId: task.id,
          key: task.node_key,
          role: task.role,
          attempt: attemptNumber,
          workerId,
          leaseExpiresAt,
        },
      },
    );

    return {
      workflowId: claimedWorkflowId,
      workspaceId,
      task: {
        id: task.id,
        key: task.node_key,
        role: task.role,
        title: task.title,
        sequence: Number(task.sequence),
        input: parseJson(task.input_json, {}),
        dependencies,
        attemptCount: attemptNumber,
        maxAttempts: Number(task.max_attempts),
        retryDelayMs: Number(task.retry_delay_ms),
        timeoutMs: Number(task.timeout_ms),
      },
      attempt: {
        id: attemptId,
        number: attemptNumber,
        workerId,
        leaseToken: rawLeaseToken,
        leaseExpiresAt,
      },
      event,
    };
  });
}

export function implHeartbeatAgentTaskLease(store, workspaceId, workflowId, attemptId, leaseToken, input = {}) {
  assertWorkspaceId(workspaceId);
  const workflow = requiredString(workflowId, "workflowId", 120);
  const attempt = requiredString(attemptId, "attemptId", 120);
  const leaseHash = requiredLeaseToken(leaseToken);
  const workerId = optionalString(input.workerId, 120);
  const leaseSeconds = clampInteger(input.leaseSeconds, 5, 900, 30);
  const now = new Date();
  const result = store.db
    .prepare(
      `UPDATE task_attempts
       SET heartbeat_at = ?, lease_expires_at = ?
       WHERE id = ? AND workflow_id = ? AND lease_token_hash = ?
         AND status = 'running' AND lease_expires_at > ?
         AND (? IS NULL OR worker_id = ?)
         AND EXISTS (
           SELECT 1
           FROM agent_workflows w
           WHERE w.id = task_attempts.workflow_id
             AND w.workspace_id = ?
         )`,
    )
    .run(
      now.toISOString(),
      new Date(now.getTime() + leaseSeconds * 1_000).toISOString(),
      attempt,
      workflow,
      leaseHash,
      now.toISOString(),
      workerId,
      workerId,
      workspaceId,
    );
  if (result.changes !== 1) {
    throw new ApiError(409, "The task lease is stale, expired, or fenced.");
  }
  return store.getTaskAttempt(workspaceId, workflow, attempt);
}

export function implCompleteAgentTaskAttempt(store, workspaceId, workflowId, attemptId, leaseToken, input = {}) {
  assertWorkspaceId(workspaceId);
  const workflow = requiredString(workflowId, "workflowId", 120);
  const attempt = requiredString(attemptId, "attemptId", 120);
  const leaseHash = requiredLeaseToken(leaseToken);
  const output = boundedJson(input.output ?? {});
  const error = optionalString(input.error, 8_000);
  if (error)
    throw new ApiError(400, "A completed task cannot include an error.");
  const now = new Date().toISOString();

  return store.withTransaction(() => {
    const active = store.getTaskAttemptForOutcomeInTransaction({
      workspaceId,
      workflowId: workflow,
      attemptId: attempt,
      leaseHash,
      workerId: optionalString(input.workerId, 120),
    });
    if (active.attempt_status !== "running") {
      return store.replayCompletedAgentTaskAttemptInTransaction({
        workspaceId,
        workflowId: workflow,
        attempt: active,
        output,
      });
    }
    store.assertAttemptLeaseActiveInTransaction(active);
    const attemptUpdate = store.db
      .prepare(
        `UPDATE task_attempts
         SET status = 'completed', result_json = ?, completed_at = ?
         WHERE id = ? AND lease_token_hash = ? AND status = 'running'`,
      )
      .run(output, now, attempt, leaseHash);
    if (attemptUpdate.changes !== 1) {
      throw new ApiError(409, "The task lease is stale, expired, or fenced.");
    }
    const taskUpdate = store.db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'completed', output_json = ?, error = NULL,
             completed_at = ?
         WHERE id = ? AND workflow_id = ? AND workspace_id = ?
           AND status = 'running'`,
      )
      .run(output, now, active.task_id, workflow, workspaceId);
    if (taskUpdate.changes !== 1) {
      throw new ApiError(409, "The task is not in a completable state.");
    }
    store.refreshAgentWorkflowCheckpointInTransaction(workspaceId, workflow);
    const task = store.getAgentTaskInTransaction(workflow, active.task_id);
    const completedAttempt = store.getTaskAttemptInTransaction(
      workflow,
      attempt,
    );
    const event = store.appendAgentWorkflowEventInTransaction(
      workspaceId,
      workflow,
      {
        type: "task.completed",
        payload: {
          taskId: task.id,
          key: task.key,
          role: task.role,
          attempt: completedAttempt.attemptNumber,
          outputPreview: jsonPreview(task.output),
        },
      },
    );
    return {
      task,
      attempt: completedAttempt,
      event,
      replayed: false,
    };
  });
}

export function implFailAgentTaskAttempt(store, workspaceId, workflowId, attemptId, leaseToken, input = {}) {
  assertWorkspaceId(workspaceId);
  const workflow = requiredString(workflowId, "workflowId", 120);
  const attempt = requiredString(attemptId, "attemptId", 120);
  const leaseHash = requiredLeaseToken(leaseToken);
  const failure =
    optionalString(input.error, 8_000) || "Task execution failed.";
  const cancelled = input.cancelled === true;
  const now = new Date();
  const nowIso = now.toISOString();

  return store.withTransaction(() => {
    const active = store.getTaskAttemptForOutcomeInTransaction({
      workspaceId,
      workflowId: workflow,
      attemptId: attempt,
      leaseHash,
      workerId: optionalString(input.workerId, 120),
    });
    if (active.attempt_status !== "running") {
      return store.replayFailedAgentTaskAttemptInTransaction({
        workspaceId,
        workflowId: workflow,
        attempt: active,
        failure,
        cancelled,
      });
    }
    store.assertAttemptLeaseActiveInTransaction(active);
    const exhausted =
      cancelled ||
      Number(active.attempt_number) >= Number(active.max_attempts);
    const retryDelayMs = Math.min(
      60_000,
      Number(active.retry_delay_ms) *
        2 ** Math.max(0, Number(active.attempt_number) - 1),
    );
    store.db
      .prepare(
        `UPDATE task_attempts
         SET status = ?, error = ?, completed_at = ?
         WHERE id = ? AND lease_token_hash = ? AND status = 'running'`,
      )
      .run(
        cancelled ? "cancelled" : "failed",
        failure,
        nowIso,
        attempt,
        leaseHash,
      );
    store.db
      .prepare(
        `UPDATE agent_tasks
         SET status = ?, error = ?, available_at = ?, completed_at = ?
         WHERE id = ? AND workflow_id = ? AND workspace_id = ?
           AND status = 'running'`,
      )
      .run(
        exhausted ? (cancelled ? "cancelled" : "failed") : "queued",
        failure,
        new Date(
          now.getTime() + (exhausted ? 0 : retryDelayMs),
        ).toISOString(),
        exhausted ? nowIso : null,
        active.task_id,
        workflow,
        workspaceId,
      );
    store.refreshAgentWorkflowCheckpointInTransaction(workspaceId, workflow);
    const task = store.getAgentTaskInTransaction(workflow, active.task_id);
    const failedAttempt = store.getTaskAttemptInTransaction(workflow, attempt);
    const deadLetter =
      exhausted && !cancelled
        ? store.createDeadLetterInTransaction(workspaceId, {
            workflowId: workflow,
            taskId: task.id,
            attemptId: failedAttempt.id,
            failureReason: failure,
            payload: {
              key: task.key,
              role: task.role,
              title: task.title,
              attemptNumber: failedAttempt.attemptNumber,
              maxAttempts: failedAttempt.maxAttempts,
              input: task.input,
            },
          })
        : null;
    const event = store.appendAgentWorkflowEventInTransaction(
      workspaceId,
      workflow,
      {
        type: cancelled ? "task.cancelled" : "task.failed",
        payload: {
          taskId: task.id,
          key: task.key,
          role: task.role,
          attempt: failedAttempt.attemptNumber,
          exhausted,
          retryDelayMs: exhausted ? null : retryDelayMs,
          error: failure,
          deadLetterId: deadLetter?.id || null,
        },
      },
    );
    return {
      exhausted,
      retryDelayMs: exhausted ? null : retryDelayMs,
      task,
      attempt: failedAttempt,
      deadLetter,
      event,
      replayed: false,
    };
  });
}

export function implFailBlockedAgentTasks(store, workspaceId, workflowId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workflowId, "workflowId", 120);
  return store.withTransaction(() =>
    store.failBlockedAgentTasksInTransaction(workspaceId, id),
  );
}

export function implListWorkspaceIdsWithExpiredAgentAttempts(store, limit = 100) {
  const maximum = clampInteger(limit, 1, 500, 100);
  const now = new Date().toISOString();
  return store.db
    .prepare(
      `SELECT DISTINCT task.workspace_id
       FROM task_attempts AS attempt
       JOIN agent_tasks AS task ON task.id = attempt.task_id
       WHERE attempt.status = 'running'
         AND attempt.lease_expires_at <= ?
       ORDER BY task.workspace_id
       LIMIT ?`,
    )
    .all(now, maximum)
    .map((row) => String(row.workspace_id));
}

export function implFailBlockedAgentTasksInTransaction(store, workspaceId, workflowId) {
  const now = new Date().toISOString();
  const workflow = store.db
    .prepare(
      `SELECT status
       FROM agent_workflows
       WHERE id = ? AND workspace_id = ?`,
    )
    .get(workflowId, workspaceId);
  if (!workflow) throw new ApiError(404, "Agent workflow not found.");
  const failed = [];
  for (let pass = 0; pass < 32; pass += 1) {
    const rows = store.db
      .prepare(
        `SELECT DISTINCT t.id, t.node_key, dependency.node_key AS dependency_key,
                dependency.status AS dependency_status
         FROM agent_tasks t
         JOIN agent_task_edges e ON e.to_task_id = t.id
         JOIN agent_tasks dependency ON dependency.id = e.from_task_id
         WHERE t.workflow_id = ?
           AND t.workspace_id = ?
           AND t.status = 'queued'
           AND dependency.status IN ('failed', 'cancelled', 'skipped')`,
      )
      .all(workflowId, workspaceId);
    if (!rows.length) break;
    const update = store.db.prepare(
      `UPDATE agent_tasks
       SET status = 'failed', error = ?, completed_at = ?
       WHERE id = ? AND workflow_id = ? AND workspace_id = ?
         AND status = 'queued'`,
    );
    for (const row of rows) {
      const reason = `Blocked by dependency "${row.dependency_key}" (${row.dependency_status}).`;
      const result = update.run(reason, now, row.id, workflowId, workspaceId);
      if (result.changes > 0) {
        const event = store.appendAgentWorkflowEventInTransaction(
          workspaceId,
          workflowId,
          {
            type: "task.blocked",
            payload: {
              taskId: row.id,
              key: row.node_key,
              dependencyKey: row.dependency_key,
              dependencyStatus: row.dependency_status,
              error: reason,
            },
          },
        );
        failed.push({
          taskId: row.id,
          key: row.node_key,
          error: reason,
          event,
        });
      }
    }
  }
  if (failed.length) {
    store.refreshAgentWorkflowCheckpointInTransaction(workspaceId, workflowId);
  }
  return failed;
}

/**
   * @param {string} workspaceId
   * @param {string | null} [workflowId]
   */
export function implExpireAgentTaskLeases(store, workspaceId, workflowId = null, limit = 500) {
  assertWorkspaceId(workspaceId);
  const workflow = workflowId
    ? requiredString(workflowId, "workflowId", 120)
    : null;
  return store.withTransaction(() =>
    store.expireAgentTaskLeasesInTransaction(workspaceId, workflow, limit),
  );
}
