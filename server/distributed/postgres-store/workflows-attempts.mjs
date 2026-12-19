import {
  DistributedStoreError,
  appendEvent,
  boundedJson,
  clampInteger,
  createDeadLetter,
  finalizeWorkflowIfTerminal,
  loadTask,
  loadWorkflow,
  mapAttempt,
  normalizeGraph,
  normalizeRoles,
  optionalText,
  previewJson,
  randomBytes,
  randomUUID,
  requireTask,
  requiredLeaseToken,
  requiredText,
  sha256,
  terminalEvent,
  toIso,
} from "./helpers.mjs";

export async function implCreateWorkflow(store, workspaceId, input) {
  const normalized = normalizeGraph(input);
  const workflowId = randomUUID();
  const now = store.now();
  return store.withTransaction(
    async (client) => {
      await client.query(
        `INSERT INTO agent_workflows
          (id, workspace_id, agent_run_id, graph_key, name, version, status,
           graph_json, checkpoint_json, max_concurrency, error,
           next_event_sequence, request_trace_id, created_at, started_at,
           completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'running', $7::jsonb, NULL, $8,
                 NULL, 1, $9, $10, $10, NULL)`,
        [
          workflowId,
          workspaceId,
          optionalText(input?.agentRunId, 120),
          normalized.key,
          normalized.name,
          normalized.version,
          JSON.stringify(normalized),
          normalized.maxConcurrency,
          optionalText(input?.traceId, 64),
          now,
        ],
      );
      const taskIds = new Map();
      for (const node of normalized.nodes) {
        const taskId = randomUUID();
        taskIds.set(node.key, taskId);
        await client.query(
          `INSERT INTO agent_tasks
            (id, workflow_id, workspace_id, node_key, role, title, sequence,
             status, input_json, output_json, error, max_attempts,
             retry_delay_ms, timeout_ms, available_at, attempt_count,
             created_at, started_at, completed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8::jsonb, NULL,
                   NULL, $9, $10, $11, $12, 0, $12, NULL, NULL)`,
          [
            taskId,
            workflowId,
            workspaceId,
            node.key,
            node.role,
            node.title,
            node.sequence,
            JSON.stringify(node.input),
            node.maxAttempts,
            node.retryDelayMs,
            node.timeoutMs,
            now,
          ],
        );
      }
      for (const edge of normalized.edges) {
        const fromTaskId = taskIds.get(edge.from);
        const toTaskId = taskIds.get(edge.to);
        if (!fromTaskId || !toTaskId) {
          throw new DistributedStoreError(
            400,
            "A task edge references an unknown node.",
          );
        }
        await client.query(
          `INSERT INTO agent_task_edges
            (workspace_id, workflow_id, from_task_id, to_task_id)
           VALUES ($1, $2, $3, $4)`,
          [workspaceId, workflowId, fromTaskId, toTaskId],
        );
      }
      await appendEvent(client, {
        workspaceId,
        workflowId,
        type: "workflow.started",
        payload: {
          graphKey: normalized.key,
          name: normalized.name,
          version: normalized.version,
          taskCount: normalized.nodes.length,
          maxConcurrency: normalized.maxConcurrency,
        },
        traceId: optionalText(input?.traceId, 64),
        now,
      });
      return loadWorkflow(client, workspaceId, workflowId);
    },
    { workspaceId },
  );
}

export async function implGetWorkflow(store, workspaceId, workflowId) {
  return store.withTransaction(
    (client) => loadWorkflow(client, workspaceId, workflowId),
    { workspaceId },
  );
}

export async function implListWorkflows(store, workspaceId, limit = 20) {
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT id FROM agent_workflows
         WHERE workspace_id = $1
         ORDER BY started_at DESC
         LIMIT $2`,
        [workspaceId, clampInteger(limit, 1, 100, 20)],
      );
      const workflows = [];
      for (const row of result.rows) {
        const workflow = await loadWorkflow(client, workspaceId, row.id);
        if (workflow) workflows.push(workflow);
      }
      return workflows;
    },
    { workspaceId },
  );
}

export async function implClaimReadyTask(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const workflowId = optionalText(input?.workflowId, 120);
  const workerId = requiredText(input?.workerId, "workerId", 120);
  const roles = normalizeRoles(input?.roles);
  const leaseSeconds = clampInteger(input?.leaseSeconds, 5, 900, 30);
  const rawLeaseToken = randomBytes(32).toString("hex");
  const leaseHash = sha256(rawLeaseToken);
  return store.withTransaction(
    async (client) => {
      const parameters = [roles, workflowId];
      parameters.push(workspaceId);
      const candidate = await client.query(
        `SELECT t.id AS task_id, w.id AS workflow_id
         FROM agent_tasks t
         JOIN agent_workflows w ON w.id = t.workflow_id
         WHERE w.status = 'running'
           AND t.status = 'queued'
           AND t.available_at <= clock_timestamp()
           AND t.attempt_count < t.max_attempts
           AND t.role = ANY($1::text[])
           AND ($2::text IS NULL OR t.workflow_id = $2)
           AND t.workspace_id = $3
           AND NOT EXISTS (
             SELECT 1
             FROM agent_task_edges e
             JOIN agent_tasks dependency ON dependency.id = e.from_task_id
             WHERE e.to_task_id = t.id
               AND dependency.status <> 'completed'
           )
         ORDER BY t.available_at, t.sequence
         FOR UPDATE OF w SKIP LOCKED
         LIMIT 1`,
        parameters,
      );
      const taskId = candidate.rows[0]?.task_id;
      if (!taskId) return null;
      const claimed = await client.query(
        `UPDATE agent_tasks
         SET status = 'running', attempt_count = attempt_count + 1,
             started_at = COALESCE(started_at, clock_timestamp()),
             completed_at = NULL, error = NULL
         WHERE id = $1 AND status = 'queued'
         RETURNING *`,
        [taskId],
      );
      const task = claimed.rows[0];
      if (!task) return null;
      const attemptId = randomUUID();
      const attempt = await client.query(
        `INSERT INTO task_attempts
          (id, workflow_id, workspace_id, task_id, attempt_number, worker_id,
           lease_token_hash, status, lease_expires_at, heartbeat_at,
           result_json, error, started_at, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'running',
                 clock_timestamp() + ($8::text || ' seconds')::interval,
                 clock_timestamp(), NULL, NULL, clock_timestamp(), NULL)
         RETURNING id, attempt_number, lease_expires_at`,
        [
          attemptId,
          task.workflow_id,
          task.workspace_id,
          task.id,
          task.attempt_count,
          workerId,
          leaseHash,
          leaseSeconds,
        ],
      );
      const dependencies = await client.query(
        `SELECT dependency.node_key, dependency.role,
                dependency.output_json, dependency.error
         FROM agent_task_edges e
         JOIN agent_tasks dependency ON dependency.id = e.from_task_id
         WHERE e.workflow_id = $1 AND e.to_task_id = $2
         ORDER BY dependency.sequence`,
        [task.workflow_id, task.id],
      );
      const event = await appendEvent(client, {
        workspaceId: task.workspace_id,
        workflowId: task.workflow_id,
        type: "task.started",
        payload: {
          taskId: task.id,
          key: task.node_key,
          role: task.role,
          attempt: Number(attempt.rows[0].attempt_number),
          workerId,
          leaseExpiresAt: toIso(attempt.rows[0].lease_expires_at),
        },
        attemptId,
        traceId: optionalText(input?.traceId, 64),
        now: store.now(),
      });
      return {
        workflowId: task.workflow_id,
        workspaceId: task.workspace_id,
        task: {
          id: task.id,
          key: task.node_key,
          role: task.role,
          title: task.title,
          sequence: Number(task.sequence),
          input: task.input_json || {},
          dependencies: dependencies.rows.map((row) => ({
            key: row.node_key,
            role: row.role,
            output: row.output_json,
            error: row.error || null,
          })),
          attemptCount: Number(task.attempt_count),
          maxAttempts: Number(task.max_attempts),
          retryDelayMs: Number(task.retry_delay_ms),
          timeoutMs: Number(task.timeout_ms),
        },
        attempt: {
          id: attemptId,
          number: Number(attempt.rows[0].attempt_number),
          workerId,
          leaseToken: rawLeaseToken,
          leaseExpiresAt: toIso(attempt.rows[0].lease_expires_at),
        },
        event,
      };
    },
    { workspaceId },
  );
}

export async function implHeartbeatAttempt(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `UPDATE task_attempts a
         SET heartbeat_at = clock_timestamp(),
             lease_expires_at = clock_timestamp() + ($6::text || ' seconds')::interval
         FROM agent_workflows w
         WHERE a.id = $1 AND a.workflow_id = $2 AND a.workspace_id = $3
           AND a.worker_id = $4 AND a.lease_token_hash = $5
           AND a.status = 'running'
           AND a.lease_expires_at > clock_timestamp()
           AND w.id = a.workflow_id AND w.workspace_id = a.workspace_id
         RETURNING a.id, a.lease_expires_at,
                   w.status AS workflow_status`,
        [
          requiredText(input?.attemptId, "attemptId", 120),
          requiredText(input?.workflowId, "workflowId", 120),
          workspaceId,
          requiredText(input?.workerId, "workerId", 120),
          sha256(requiredLeaseToken(input?.leaseToken)),
          clampInteger(input?.leaseSeconds, 5, 900, 30),
        ],
      );
      if (!result.rows[0]) {
        throw new DistributedStoreError(
          409,
          "The task lease is stale, expired, or fenced.",
        );
      }
      return {
        attemptId: result.rows[0].id,
        leaseExpiresAt: toIso(result.rows[0].lease_expires_at),
        cancelRequested: ["cancelling", "cancelled"].includes(
          result.rows[0].workflow_status,
        ),
      };
    },
    { workspaceId },
  );
}

export async function implCompleteAttempt(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const workflowId = requiredText(input?.workflowId, "workflowId", 120);
  const attemptId = requiredText(input?.attemptId, "attemptId", 120);
  const workerId = requiredText(input?.workerId, "workerId", 120);
  const leaseHash = sha256(requiredLeaseToken(input?.leaseToken));
  return store.withTransaction(
    async (client) => {
      const workflowLock = await client.query(
        `SELECT status FROM agent_workflows
         WHERE id = $1 AND workspace_id = $2
         FOR UPDATE`,
        [workflowId, workspaceId],
      );
      if (!workflowLock.rows[0]) {
        throw new DistributedStoreError(404, "Agent workflow not found.");
      }
      const current = await client.query(
        `SELECT a.*, t.max_attempts, w.status AS workflow_status,
                a.lease_expires_at > clock_timestamp() AS lease_live
         FROM task_attempts a
         JOIN agent_tasks t ON t.id = a.task_id
         JOIN agent_workflows w ON w.id = a.workflow_id
         WHERE a.id = $1 AND a.workflow_id = $2 AND a.workspace_id = $3
         FOR UPDATE OF a, t`,
        [attemptId, workflowId, workspaceId],
      );
      const attempt = current.rows[0];
      if (!attempt || attempt.worker_id !== workerId) {
        throw new DistributedStoreError(404, "Task attempt not found.");
      }
      if (attempt.lease_token_hash !== leaseHash) {
        throw new DistributedStoreError(409, "The task lease is fenced.");
      }
      if (attempt.status === "completed") {
        return {
          replayed: true,
          attempt: mapAttempt(attempt),
          task: await loadTask(client, attempt.task_id),
          workflow: await loadWorkflow(client, workspaceId, workflowId),
          event: await terminalEvent(client, attemptId),
        };
      }
      if (
        attempt.status !== "running" ||
        attempt.lease_live !== true
      ) {
        throw new DistributedStoreError(
          409,
          "The task lease is stale or expired.",
        );
      }
      if (["cancelling", "cancelled"].includes(attempt.workflow_status)) {
        throw new DistributedStoreError(409, "The workflow was cancelled.");
      }
      const output = boundedJson(input?.output ?? {});
      await client.query(
        `UPDATE task_attempts
         SET status = 'completed', result_json = $2::jsonb,
             completed_at = clock_timestamp()
         WHERE id = $1`,
        [attemptId, output],
      );
      await client.query(
        `UPDATE agent_tasks
         SET status = 'completed', output_json = $2::jsonb, error = NULL,
             completed_at = clock_timestamp()
         WHERE id = $1 AND status = 'running'`,
        [attempt.task_id, output],
      );
      const task = await requireTask(client, attempt.task_id, workspaceId);
      const event = await appendEvent(client, {
        workspaceId,
        workflowId,
        type: "task.completed",
        payload: {
          taskId: task.id,
          key: task.key,
          role: task.role,
          attempt: Number(attempt.attempt_number),
          outputPreview: previewJson(task.output),
        },
        attemptId,
        traceId: optionalText(input?.traceId, 64),
        now: store.now(),
      });
      const workflow = await finalizeWorkflowIfTerminal(
        client,
        workspaceId,
        workflowId,
        store.now(),
      );
      return {
        replayed: false,
        attempt: {
          ...mapAttempt(attempt),
          status: "completed",
        },
        task,
        event,
        workflow,
      };
    },
    { workspaceId },
  );
}

export async function implFailAttempt(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const workflowId = requiredText(input?.workflowId, "workflowId", 120);
  const attemptId = requiredText(input?.attemptId, "attemptId", 120);
  const workerId = requiredText(input?.workerId, "workerId", 120);
  const leaseHash = sha256(requiredLeaseToken(input?.leaseToken));
  const cancelled = input?.cancelled === true;
  const failure =
    optionalText(input?.error, 8_000) || "Task execution failed.";
  return store.withTransaction(
    async (client) => {
      const workflowLock = await client.query(
        `SELECT status FROM agent_workflows
         WHERE id = $1 AND workspace_id = $2
         FOR UPDATE`,
        [workflowId, workspaceId],
      );
      if (!workflowLock.rows[0]) {
        throw new DistributedStoreError(404, "Agent workflow not found.");
      }
      const current = await client.query(
        `SELECT a.*, t.max_attempts, t.retry_delay_ms,
                w.status AS workflow_status,
                a.lease_expires_at > clock_timestamp() AS lease_live
         FROM task_attempts a
         JOIN agent_tasks t ON t.id = a.task_id
         JOIN agent_workflows w ON w.id = a.workflow_id
         WHERE a.id = $1 AND a.workflow_id = $2 AND a.workspace_id = $3
         FOR UPDATE OF a, t`,
        [attemptId, workflowId, workspaceId],
      );
      const attempt = current.rows[0];
      if (!attempt || attempt.worker_id !== workerId) {
        throw new DistributedStoreError(404, "Task attempt not found.");
      }
      if (attempt.lease_token_hash !== leaseHash) {
        throw new DistributedStoreError(409, "The task lease is fenced.");
      }
      if (attempt.status !== "running") {
        return {
          replayed: true,
          task: await loadTask(client, attempt.task_id),
          attempt: mapAttempt(attempt),
          workflow: await loadWorkflow(client, workspaceId, workflowId),
          event: await terminalEvent(client, attemptId),
        };
      }
      if (attempt.lease_live !== true) {
        throw new DistributedStoreError(409, "The task lease has expired.");
      }
      const exhausted =
        cancelled ||
        Number(attempt.attempt_number) >= Number(attempt.max_attempts);
      const retryDelayMs = Math.min(
        60_000,
        Number(attempt.retry_delay_ms) *
          2 ** Math.max(0, Number(attempt.attempt_number) - 1),
      );
      await client.query(
        `UPDATE task_attempts
         SET status = $2, error = $3, completed_at = clock_timestamp()
         WHERE id = $1`,
        [attemptId, cancelled ? "cancelled" : "failed", failure],
      );
      await client.query(
        `UPDATE agent_tasks
         SET status = $2, error = $3,
             available_at = clock_timestamp() + ($4::text || ' milliseconds')::interval,
             completed_at = $5
         WHERE id = $1 AND status = 'running'`,
        [
          attempt.task_id,
          exhausted ? (cancelled ? "cancelled" : "failed") : "queued",
          failure,
          exhausted ? 0 : retryDelayMs,
          exhausted ? store.now() : null,
        ],
      );
      let deadLetter = null;
      if (exhausted && !cancelled) {
        deadLetter = await createDeadLetter(client, {
          workspaceId,
          workflowId,
          taskId: attempt.task_id,
          attemptId,
          failure,
          payload: {
            attemptNumber: Number(attempt.attempt_number),
            maxAttempts: Number(attempt.max_attempts),
          },
          now: store.now(),
        });
      }
      const task = await requireTask(client, attempt.task_id, workspaceId);
      const event = await appendEvent(client, {
        workspaceId,
        workflowId,
        type: cancelled ? "task.cancelled" : "task.failed",
        payload: {
          taskId: task.id,
          key: task.key,
          role: task.role,
          attempt: Number(attempt.attempt_number),
          exhausted,
          retryDelayMs: exhausted ? null : retryDelayMs,
          error: failure,
          deadLetterId: deadLetter?.id || null,
        },
        attemptId,
        traceId: optionalText(input?.traceId, 64),
        now: store.now(),
      });
      const workflow = await finalizeWorkflowIfTerminal(
        client,
        workspaceId,
        workflowId,
        store.now(),
      );
      return {
        replayed: false,
        exhausted,
        retryDelayMs: exhausted ? null : retryDelayMs,
        deadLetter,
        task,
        attempt: {
          ...mapAttempt(attempt),
          status: cancelled ? "cancelled" : "failed",
        },
        event,
        workflow,
      };
    },
    { workspaceId },
  );
}
