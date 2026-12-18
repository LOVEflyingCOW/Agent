import { createHash, randomBytes, randomUUID } from "node:crypto";

const WORKFLOW_STATUSES = new Set([
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export class DistributedStoreError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = "DistributedStoreError";
    this.status = status;
    this.details = details;
  }
}

export class PostgresWorkflowStore {
  /**
   * @param {{ pool: any; now?: () => Date }} options
   */
  constructor({ pool, now = () => new Date() }) {
    if (!pool || typeof pool.connect !== "function") {
      throw new Error("The PostgreSQL workflow store requires a connection pool.");
    }
    this.pool = pool;
    this.now = now;
  }

  async health() {
    const result = await this.pool.query(
      `SELECT 1 AS ok,
              COALESCE(MAX(version), 0) AS schema_version
       FROM distributed_schema_migrations`,
    );
    return {
      ok: Number(result.rows[0]?.ok || 0) === 1,
      schemaVersion: Number(result.rows[0]?.schema_version || 0),
      store: "postgres",
    };
  }

  async createWorkspace(input) {
    const id = requiredText(input?.id, "workspaceId", 120);
    const name = requiredText(input?.name || id, "name", 180);
    const repositoryKey = requiredText(
      input?.repositoryKey || id,
      "repositoryKey",
      128,
    );
    const now = this.now();
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `INSERT INTO distributed_workspaces(id, name, repository_key, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $4)
           ON CONFLICT (id) DO UPDATE
           SET name = EXCLUDED.name, repository_key = EXCLUDED.repository_key,
               updated_at = EXCLUDED.updated_at
           RETURNING id, name, repository_key, created_at, updated_at`,
          [id, name, repositoryKey, now],
        );
        return mapWorkspace(result.rows[0]);
      },
      { workspaceId: id },
    );
  }

  async getWorkspace(workspaceId) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `SELECT id, name, repository_key, created_at, updated_at
           FROM distributed_workspaces WHERE id = $1`,
          [normalizedWorkspaceId],
        );
        return result.rows[0] ? mapWorkspace(result.rows[0]) : null;
      },
      { workspaceId: normalizedWorkspaceId },
    );
  }

  async createWorker(input) {
    const id = requiredText(input?.id || randomUUID(), "workerId", 120);
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const name = requiredText(input?.name, "name", 180);
    const tokenHash = requiredHash(input?.tokenHash);
    const roles = normalizeRoles(input?.roles);
    const sandboxMode =
      input?.sandboxMode === "process-only" ? "process-only" : "container";
    const capacity = clampInteger(input?.capacity, 1, 64, 1);
    const now = this.now();
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `INSERT INTO distributed_workers
            (id, workspace_id, name, token_hash, roles, sandbox_mode, capacity,
             disabled_at, last_heartbeat_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $8)
           ON CONFLICT (id) DO UPDATE
           SET name = EXCLUDED.name, token_hash = EXCLUDED.token_hash,
               roles = EXCLUDED.roles, sandbox_mode = EXCLUDED.sandbox_mode,
               capacity = EXCLUDED.capacity, disabled_at = NULL,
               last_heartbeat_at = EXCLUDED.last_heartbeat_at
           RETURNING *`,
          [id, workspaceId, name, tokenHash, roles, sandboxMode, capacity, now],
        );
        await client.query(
          `INSERT INTO distributed_worker_identities
            (worker_id, workspace_id, token_hash, disabled_at, created_at)
           VALUES ($1, $2, $3, NULL, $4)
           ON CONFLICT (worker_id) DO UPDATE
           SET workspace_id = EXCLUDED.workspace_id,
               token_hash = EXCLUDED.token_hash,
               disabled_at = NULL,
               created_at = EXCLUDED.created_at`,
          [id, workspaceId, tokenHash, now],
        );
        return mapWorker(result.rows[0]);
      },
      { workspaceId },
    );
  }

  async getWorkerByTokenHash(tokenHash) {
    const identity = await this.pool.query(
      `SELECT worker_id, workspace_id
       FROM distributed_resolve_worker_token($1)`,
      [requiredHash(tokenHash)],
    );
    const row = identity.rows[0];
    if (!row) return null;
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `SELECT * FROM distributed_workers
           WHERE id = $1 AND workspace_id = $2 AND disabled_at IS NULL`,
          [row.worker_id, row.workspace_id],
        );
        return result.rows[0] ? mapWorker(result.rows[0]) : null;
      },
      { workspaceId: row.workspace_id },
    );
  }

  async heartbeatWorker(workerId, workspaceId) {
    const normalizedWorkerId = requiredText(workerId, "workerId", 120);
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `UPDATE distributed_workers
           SET last_heartbeat_at = clock_timestamp()
           WHERE id = $1 AND workspace_id = $2 AND disabled_at IS NULL
           RETURNING *`,
          [normalizedWorkerId, normalizedWorkspaceId],
        );
        if (!result.rows[0]) {
          throw new DistributedStoreError(401, "The worker is disabled.");
        }
        await client.query(
          `UPDATE distributed_worker_identities
           SET disabled_at = NULL
           WHERE worker_id = $1 AND workspace_id = $2`,
          [normalizedWorkerId, normalizedWorkspaceId],
        );
        return mapWorker(result.rows[0]);
      },
      { workspaceId: normalizedWorkspaceId },
    );
  }

  async listWorkers(workspaceId) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `SELECT *
           FROM distributed_workers
           WHERE workspace_id = $1
           ORDER BY created_at`,
          [normalizedWorkspaceId],
        );
        return result.rows.map(mapWorker);
      },
      { workspaceId: normalizedWorkspaceId },
    );
  }

  async disableWorker(workspaceId, workerId) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    const normalizedWorkerId = requiredText(workerId, "workerId", 120);
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `UPDATE distributed_workers
           SET disabled_at = COALESCE(disabled_at, clock_timestamp())
           WHERE id = $1 AND workspace_id = $2
           RETURNING *`,
          [normalizedWorkerId, normalizedWorkspaceId],
        );
        if (!result.rows[0]) {
          throw new DistributedStoreError(404, "Worker not found.");
        }
        await client.query(
          `UPDATE distributed_worker_identities
           SET disabled_at = COALESCE(disabled_at, clock_timestamp())
           WHERE worker_id = $1 AND workspace_id = $2`,
          [normalizedWorkerId, normalizedWorkspaceId],
        );
        return mapWorker(result.rows[0]);
      },
      { workspaceId: normalizedWorkspaceId },
    );
  }

  /**
   * @param {string} workspaceId
   * @param {any} input
   */
  async createWorkflow(workspaceId, input) {
    const normalized = normalizeGraph(input);
    const workflowId = randomUUID();
    const now = this.now();
    return this.withTransaction(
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

  async getWorkflow(workspaceId, workflowId) {
    return this.withTransaction(
      (client) => loadWorkflow(client, workspaceId, workflowId),
      { workspaceId },
    );
  }

  async listWorkflows(workspaceId, limit = 20) {
    return this.withTransaction(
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

  async claimReadyTask(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const workflowId = optionalText(input?.workflowId, 120);
    const workerId = requiredText(input?.workerId, "workerId", 120);
    const roles = normalizeRoles(input?.roles);
    const leaseSeconds = clampInteger(input?.leaseSeconds, 5, 900, 30);
    const rawLeaseToken = randomBytes(32).toString("hex");
    const leaseHash = sha256(rawLeaseToken);
    return this.withTransaction(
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
          now: this.now(),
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

  async heartbeatAttempt(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    return this.withTransaction(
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

  async completeAttempt(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const workflowId = requiredText(input?.workflowId, "workflowId", 120);
    const attemptId = requiredText(input?.attemptId, "attemptId", 120);
    const workerId = requiredText(input?.workerId, "workerId", 120);
    const leaseHash = sha256(requiredLeaseToken(input?.leaseToken));
    return this.withTransaction(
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
          now: this.now(),
        });
        const workflow = await finalizeWorkflowIfTerminal(
          client,
          workspaceId,
          workflowId,
          this.now(),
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

  async failAttempt(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const workflowId = requiredText(input?.workflowId, "workflowId", 120);
    const attemptId = requiredText(input?.attemptId, "attemptId", 120);
    const workerId = requiredText(input?.workerId, "workerId", 120);
    const leaseHash = sha256(requiredLeaseToken(input?.leaseToken));
    const cancelled = input?.cancelled === true;
    const failure =
      optionalText(input?.error, 8_000) || "Task execution failed.";
    return this.withTransaction(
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
            exhausted ? this.now() : null,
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
            now: this.now(),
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
          now: this.now(),
        });
        const workflow = await finalizeWorkflowIfTerminal(
          client,
          workspaceId,
          workflowId,
          this.now(),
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

  async reclaimExpiredAttempts(workspaceId, limit = 50) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    const maximum = clampInteger(limit, 1, 500, 50);
    return this.withTransaction(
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
                exhausted ? this.now() : null,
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
                  now: this.now(),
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
              now: this.now(),
            });
            const workflow = await finalizeWorkflowIfTerminal(
              client,
              attempt.workspace_id,
              attempt.workflow_id,
              this.now(),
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

  async listWorkspaceIdsWithExpiredAttempts(limit = 100) {
    const maximum = clampInteger(limit, 1, 500, 100);
    const result = await this.pool.query(
      `SELECT workspace_id
       FROM distributed_list_expired_lease_workspaces($1)`,
      [maximum],
    );
    return result.rows.map((row) => String(row.workspace_id));
  }

  async cancelWorkflow(workspaceId, workflowId, reason = "Workflow cancelled.") {
    const failure = optionalText(reason, 8_000) || "Workflow cancelled.";
    return this.withTransaction(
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
          now: this.now(),
        });
        return loadWorkflow(client, workspaceId, workflowId);
      },
      { workspaceId },
    );
  }

  async resumeWorkflow(workspaceId, workflowId) {
    return this.withTransaction(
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
          now: this.now(),
        });
        return loadWorkflow(client, workspaceId, workflowId);
      },
      { workspaceId },
    );
  }

  async appendEvent(workspaceId, workflowId, input) {
    return this.withTransaction(
      (client) =>
        appendEvent(client, {
          workspaceId,
          workflowId,
          type: requiredText(input?.type, "eventType", 120),
          payload: boundedObject(input?.payload),
          traceId: optionalText(input?.traceId, 64),
          attemptId: optionalText(input?.attemptId, 120),
          now: this.now(),
        }),
      { workspaceId },
    );
  }

  async listEventsAfter(workspaceId, workflowId, after = 0, limit = 500) {
    return this.withTransaction(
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

  async listEventsForWorkspace(workspaceId, afterEventId = 0, limit = 250) {
    return this.withTransaction(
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

  async getTaskAttempt(workspaceId, workflowId, attemptId) {
    return this.withTransaction(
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

  async claimRepositoryChangeset(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const id = requiredText(input?.id || randomUUID(), "changesetId", 120);
    const operationKey = requiredText(
      input?.operationKey,
      "operationKey",
      240,
    );
    const baselineHash = requiredHash(input?.baselineHash);
    const ownerToken = requiredText(
      input?.ownerToken || randomUUID(),
      "ownerToken",
      120,
    );
    const leaseMs = clampInteger(
      input?.operationLeaseMs,
      5_000,
      900_000,
      90_000,
    );
    if (!Array.isArray(input?.changes) || input.changes.length === 0) {
      throw new DistributedStoreError(
        400,
        "A repository changeset requires at least one changed file.",
      );
    }
    const changesJson = boundedJson(input.changes);
    return this.withTransaction(
      async (client) => {
        const inserted = await client.query(
          `INSERT INTO distributed_repository_changesets
            (id, workspace_id, operation_key, baseline_hash, changes_json,
             status, owner_token, lease_expires_at, result_json, created_at,
             completed_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, 'running', $6,
                   clock_timestamp() + ($7::text || ' milliseconds')::interval,
                   NULL, clock_timestamp(), NULL)
           ON CONFLICT (workspace_id, operation_key) DO NOTHING
           RETURNING *`,
          [
            id,
            workspaceId,
            operationKey,
            baselineHash,
            changesJson,
            ownerToken,
            leaseMs,
          ],
        );
        if (inserted.rows[0]) {
          return {
            owner: true,
            recovered: false,
            changeset: mapRepositoryChangeset(inserted.rows[0]),
          };
        }
        const existing = await client.query(
          `SELECT *, (changes_json = $3::jsonb) AS same_changes,
                  (
                    lease_expires_at IS NULL
                    OR lease_expires_at <= clock_timestamp()
                  ) AS lease_expired
           FROM distributed_repository_changesets
           WHERE workspace_id = $1 AND operation_key = $2`,
          [workspaceId, operationKey, changesJson],
        );
        const row = existing.rows[0];
        if (
          !row ||
          row.baseline_hash !== baselineHash ||
          row.same_changes !== true
        ) {
          throw new DistributedStoreError(
            409,
            "The repository operation key was reused with a different request.",
          );
        }
        if (
          row.status === "running" &&
          row.lease_expired === true
        ) {
          const recovered = await client.query(
            `UPDATE distributed_repository_changesets
             SET owner_token = $4,
                 lease_expires_at =
                   clock_timestamp() + ($5::text || ' milliseconds')::interval
             WHERE id = $1 AND workspace_id = $2
               AND status = 'running'
               AND (
                 lease_expires_at IS NULL
                 OR lease_expires_at <= clock_timestamp()
               )
             RETURNING *`,
            [row.id, workspaceId, ownerToken, ownerToken, leaseMs],
          );
          if (recovered.rows[0]) {
            return {
              owner: true,
              recovered: true,
              changeset: mapRepositoryChangeset(recovered.rows[0]),
            };
          }
        }
        return {
          owner: false,
          recovered: false,
          changeset: mapRepositoryChangeset(row),
        };
      },
      { workspaceId },
    );
  }

  async completeRepositoryChangeset(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const id = requiredText(input?.id, "changesetId", 120);
    const status = repositoryStatus(input?.status);
    const ownerToken = requiredText(input?.ownerToken, "ownerToken", 120);
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `UPDATE distributed_repository_changesets
           SET status = $3, result_json = $4::jsonb,
               lease_expires_at = NULL, completed_at = clock_timestamp()
           WHERE id = $1 AND workspace_id = $2
             AND status = 'running' AND owner_token = $5
           RETURNING *`,
          [
            id,
            workspaceId,
            status,
            boundedJson(input?.result ?? {}),
            ownerToken,
          ],
        );
        if (!result.rows[0]) {
          const existing = await client.query(
            `SELECT * FROM distributed_repository_changesets
             WHERE id = $1 AND workspace_id = $2`,
            [id, workspaceId],
          );
          if (!existing.rows[0]) {
            throw new DistributedStoreError(
              404,
              "Repository changeset not found.",
            );
          }
          if (existing.rows[0].owner_token === ownerToken) {
            return mapRepositoryChangeset(existing.rows[0]);
          }
          throw new DistributedStoreError(
            409,
            "The repository operation lease was lost.",
          );
        }
        return mapRepositoryChangeset(result.rows[0]);
      },
      { workspaceId },
    );
  }

  async getRepositoryChangeset(workspaceId, id) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    const changesetId = requiredText(id, "changesetId", 120);
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `SELECT * FROM distributed_repository_changesets
           WHERE id = $1 AND workspace_id = $2`,
          [changesetId, normalizedWorkspaceId],
        );
        return result.rows[0]
          ? mapRepositoryChangeset(result.rows[0])
          : null;
      },
      { workspaceId: normalizedWorkspaceId },
    );
  }

  async createSandboxJob(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const id = requiredText(input?.id || randomUUID(), "sandboxJobId", 120);
    const operationKey = requiredText(
      input?.operationKey,
      "operationKey",
      240,
    );
    const command = normalizeCommand(input?.command);
    const commandJson = boundedJson(command);
    const ownerToken = requiredText(
      input?.ownerToken || randomUUID(),
      "ownerToken",
      120,
    );
    const leaseMs = clampInteger(
      input?.operationLeaseMs,
      5_000,
      900_000,
      90_000,
    );
    return this.withTransaction(
      async (client) => {
        const inserted = await client.query(
          `INSERT INTO distributed_sandbox_jobs
            (id, workspace_id, worker_id, attempt_id, operation_key,
             image_digest, command_json, status, container_name, result_json,
             cleanup_json, owner_token, lease_expires_at, created_at,
             completed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'queued', NULL, NULL,
                   NULL, $8,
                   clock_timestamp() + ($9::text || ' milliseconds')::interval,
                   clock_timestamp(), NULL)
           ON CONFLICT (workspace_id, operation_key) DO NOTHING
           RETURNING *`,
          [
            id,
            workspaceId,
            requiredText(input?.workerId, "workerId", 120),
            requiredText(input?.attemptId, "attemptId", 120),
            operationKey,
            requiredText(input?.imageDigest, "imageDigest", 80),
            commandJson,
            ownerToken,
            leaseMs,
          ],
        );
        if (inserted.rows[0]) {
          return {
            created: true,
            recovered: false,
            job: mapSandboxJob(inserted.rows[0]),
          };
        }
        const existing = await client.query(
          `SELECT *, (command_json = $3::jsonb) AS same_command,
                  (
                    lease_expires_at IS NULL
                    OR lease_expires_at <= clock_timestamp()
                  ) AS lease_expired
           FROM distributed_sandbox_jobs
           WHERE workspace_id = $1 AND operation_key = $2`,
          [workspaceId, operationKey, commandJson],
        );
        const row = existing.rows[0];
        if (!row || row.same_command !== true) {
          throw new DistributedStoreError(
            409,
            "The sandbox operation key was reused with a different request.",
          );
        }
        if (
          row.status === "queued" &&
          row.lease_expired === true
        ) {
          const recovered = await client.query(
            `UPDATE distributed_sandbox_jobs
             SET owner_token = $4,
                 lease_expires_at =
                   clock_timestamp() + ($5::text || ' milliseconds')::interval
             WHERE id = $1 AND workspace_id = $2
               AND status = 'queued'
               AND (
                 lease_expires_at IS NULL
                 OR lease_expires_at <= clock_timestamp()
               )
             RETURNING *`,
            [row.id, workspaceId, ownerToken, ownerToken, leaseMs],
          );
          if (recovered.rows[0]) {
            return {
              created: true,
              recovered: true,
              job: mapSandboxJob(recovered.rows[0]),
            };
          }
        }
        return {
          created: false,
          recovered: false,
          job: mapSandboxJob(row),
        };
      },
      { workspaceId },
    );
  }

  async updateSandboxJob(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const id = requiredText(input?.id, "sandboxJobId", 120);
    const ownerToken = requiredText(input?.ownerToken, "ownerToken", 120);
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `UPDATE distributed_sandbox_jobs
           SET status = COALESCE($3, status),
               container_name = COALESCE($4, container_name),
               result_json = COALESCE($5::jsonb, result_json),
               cleanup_json = COALESCE($6::jsonb, cleanup_json),
               completed_at = CASE
                 WHEN $3 IN ('completed', 'failed', 'cancelled')
                   THEN COALESCE(completed_at, clock_timestamp())
                 ELSE completed_at
               END,
               lease_expires_at = CASE
                 WHEN $3 IN ('completed', 'failed', 'cancelled') THEN NULL
                 ELSE lease_expires_at
               END
           WHERE id = $1 AND workspace_id = $2
             AND owner_token = $7 AND status IN ('queued', 'running')
           RETURNING *`,
          [
            id,
            workspaceId,
            optionalText(input?.status, 32),
            optionalText(input?.containerName, 160),
            input?.result === undefined
              ? null
              : boundedJson(input.result),
            input?.cleanup === undefined
              ? null
              : boundedJson(input.cleanup),
            ownerToken,
          ],
        );
        if (!result.rows[0]) {
          const existing = await client.query(
            `SELECT * FROM distributed_sandbox_jobs
             WHERE id = $1 AND workspace_id = $2`,
            [id, workspaceId],
          );
          if (!existing.rows[0]) {
            throw new DistributedStoreError(404, "Sandbox job not found.");
          }
          if (existing.rows[0].owner_token === ownerToken) {
            return mapSandboxJob(existing.rows[0]);
          }
          throw new DistributedStoreError(
            409,
            "The sandbox operation lease was lost.",
          );
        }
        return mapSandboxJob(result.rows[0]);
      },
      { workspaceId },
    );
  }

  async getSandboxJob(workspaceId, id) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    const jobId = requiredText(id, "sandboxJobId", 120);
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `SELECT * FROM distributed_sandbox_jobs
           WHERE id = $1 AND workspace_id = $2`,
          [jobId, normalizedWorkspaceId],
        );
        return result.rows[0] ? mapSandboxJob(result.rows[0]) : null;
      },
      { workspaceId: normalizedWorkspaceId },
    );
  }

  async createModelAudit(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const id = requiredText(input?.id || randomUUID(), "auditId", 120);
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `INSERT INTO distributed_model_audit
            (id, workspace_id, worker_id, workflow_id, attempt_id, provider,
             model, status, request_trace_id, input_chars, output_chars,
             usage_json, error, created_at, completed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', $8, $9, 0,
                   NULL, NULL, clock_timestamp(), NULL)
           RETURNING *`,
          [
            id,
            workspaceId,
            requiredText(input?.workerId, "workerId", 120),
            requiredText(input?.workflowId, "workflowId", 120),
            requiredText(input?.attemptId, "attemptId", 120),
            requiredText(input?.provider, "provider", 80),
            requiredText(input?.model, "model", 180),
            optionalText(input?.traceId, 64),
            clampInteger(input?.inputChars, 0, 10_000_000, 0),
          ],
        );
        return mapModelAudit(result.rows[0]);
      },
      { workspaceId },
    );
  }

  async completeModelAudit(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const id = requiredText(input?.id, "auditId", 120);
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `UPDATE distributed_model_audit
           SET status = $3, output_chars = $4, usage_json = $5::jsonb,
               error = $6, completed_at = clock_timestamp()
           WHERE id = $1 AND workspace_id = $2
           RETURNING *`,
          [
            id,
            workspaceId,
            input?.status === "failed" ? "failed" : "completed",
            clampInteger(input?.outputChars, 0, 10_000_000, 0),
            input?.usage === undefined ? null : boundedJson(input.usage),
            optionalText(input?.error, 8_000),
          ],
        );
        if (!result.rows[0]) {
          throw new DistributedStoreError(404, "Model audit not found.");
        }
        return mapModelAudit(result.rows[0]);
      },
      { workspaceId },
    );
  }

  async listDeadLetters(workspaceId, limit = 100) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `SELECT * FROM distributed_dead_letters
           WHERE workspace_id = $1
           ORDER BY created_at DESC
           LIMIT $2`,
          [normalizedWorkspaceId, clampInteger(limit, 1, 500, 100)],
        );
        return result.rows.map(mapDeadLetter);
      },
      { workspaceId: normalizedWorkspaceId },
    );
  }

  async consumeRateLimit({
    workspaceId,
    bucketKey,
    limit,
    windowMs,
  }) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    const max = clampInteger(limit, 1, 1_000_000, 60);
    const window = clampInteger(windowMs, 1_000, 86_400_000, 60_000);
    const result = await this.withTransaction(
      (client) =>
        client.query(
          `INSERT INTO distributed_rate_limits
            (bucket_key, workspace_id, window_started_at, count)
           VALUES ($1, $2, clock_timestamp(), 1)
           ON CONFLICT (workspace_id, bucket_key) DO UPDATE
           SET window_started_at = CASE
                 WHEN distributed_rate_limits.window_started_at
                        <= clock_timestamp() - ($3::text || ' milliseconds')::interval
                   THEN clock_timestamp()
                 ELSE distributed_rate_limits.window_started_at
               END,
               count = CASE
                 WHEN distributed_rate_limits.window_started_at
                        <= clock_timestamp() - ($3::text || ' milliseconds')::interval
                   THEN 1
                 ELSE distributed_rate_limits.count + 1
               END
           RETURNING count, window_started_at,
                     window_started_at + ($3::text || ' milliseconds')::interval AS reset_at`,
          [requiredText(bucketKey, "bucketKey", 512), normalizedWorkspaceId, window],
        ),
      { workspaceId: normalizedWorkspaceId },
    );
    const row = result.rows[0];
    return {
      allowed: Number(row.count) <= max,
      limit: max,
      remaining: Math.max(0, max - Number(row.count)),
      resetAt: toIso(row.reset_at),
    };
  }

  async acquireStreamLease({
    workspaceId,
    ownerId,
    workflowId = null,
    maxStreams = 1000,
    ttlMs = 90_000,
  }) {
    return this.withTransaction(
      async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext($1), 71031)",
          [workspaceId],
        );
        await client.query(
          `DELETE FROM distributed_stream_leases
           WHERE workspace_id = $1 AND expires_at <= clock_timestamp()`,
          [workspaceId],
        );
        const count = await client.query(
          `SELECT COUNT(*)::int AS count
           FROM distributed_stream_leases WHERE workspace_id = $1`,
          [workspaceId],
        );
        if (Number(count.rows[0]?.count || 0) >= maxStreams) {
          throw new DistributedStoreError(429, "The stream admission limit was reached.");
        }
        const id = randomUUID();
        const result = await client.query(
          `INSERT INTO distributed_stream_leases
            (id, workspace_id, owner_id, workflow_id, acquired_at, expires_at)
           VALUES ($1, $2, $3, $4, clock_timestamp(),
                   clock_timestamp() + ($5::text || ' milliseconds')::interval)
           RETURNING id, acquired_at, expires_at`,
          [id, workspaceId, ownerId, workflowId, clampInteger(ttlMs, 5_000, 300_000, 90_000)],
        );
        return {
          id: result.rows[0].id,
          acquiredAt: toIso(result.rows[0].acquired_at),
          expiresAt: toIso(result.rows[0].expires_at),
        };
      },
      { workspaceId },
    );
  }

  async releaseStreamLease(workspaceId, leaseId) {
    await this.withTransaction(
      (client) =>
        client.query(
          `DELETE FROM distributed_stream_leases
           WHERE id = $1 AND workspace_id = $2`,
          [leaseId, workspaceId],
        ),
      { workspaceId },
    );
  }

  async claimIdempotencyKey({
    workspaceId,
    operationKey,
    operationType,
    requestHash,
  }) {
    const key = requiredText(operationKey, "operationKey", 240);
    const type = requiredText(operationType, "operationType", 120);
    const hash = requiredHash(requestHash);
    return this.withTransaction(
      async (client) => {
        const inserted = await client.query(
          `INSERT INTO distributed_idempotency_keys
            (workspace_id, operation_key, operation_type, request_hash, status,
             result_json, created_at, completed_at)
           VALUES ($1, $2, $3, $4, 'running', NULL, clock_timestamp(), NULL)
           ON CONFLICT (workspace_id, operation_key) DO NOTHING
           RETURNING *`,
          [workspaceId, key, type, hash],
        );
        if (inserted.rows[0]) {
          return { owner: true, record: mapIdempotency(inserted.rows[0]) };
        }
        const existing = await client.query(
          `SELECT * FROM distributed_idempotency_keys
           WHERE workspace_id = $1 AND operation_key = $2`,
          [workspaceId, key],
        );
        const record = mapIdempotency(existing.rows[0]);
        assertIdempotencyIdentity(record, type, hash);
        return { owner: false, record };
      },
      { workspaceId },
    );
  }

  async completeIdempotencyKey({
    workspaceId,
    operationKey,
    operationType,
    requestHash,
    result,
    status = "completed",
  }) {
    const key = requiredText(operationKey, "operationKey", 240);
    const type = operationType
      ? requiredText(operationType, "operationType", 120)
      : null;
    const hash = requestHash ? requiredHash(requestHash) : null;
    return this.withTransaction(
      async (client) => {
        if (type || hash) {
          const existing = await client.query(
            `SELECT * FROM distributed_idempotency_keys
             WHERE workspace_id = $1 AND operation_key = $2
             FOR UPDATE`,
            [workspaceId, key],
          );
          if (!existing.rows[0]) return null;
          assertIdempotencyIdentity(
            mapIdempotency(existing.rows[0]),
            type || existing.rows[0].operation_type,
            hash || existing.rows[0].request_hash,
          );
        }
        const updated = await client.query(
          `UPDATE distributed_idempotency_keys
           SET status = $3, result_json = $4::jsonb, completed_at = clock_timestamp()
           WHERE workspace_id = $1 AND operation_key = $2
           RETURNING *`,
          [
            workspaceId,
            key,
            status === "failed" ? "failed" : "completed",
            JSON.stringify(result ?? {}),
          ],
        );
        return updated.rows[0] ? mapIdempotency(updated.rows[0]) : null;
      },
      { workspaceId },
    );
  }

  async claimEffect(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const operationKey = requiredText(
      input?.operationKey,
      "operationKey",
      240,
    );
    const operationType = requiredText(
      input?.operationType,
      "operationType",
      120,
    );
    const requestHash = requiredHash(input?.requestHash);
    const ownerToken = requiredText(
      input?.ownerToken || randomUUID(),
      "ownerToken",
      120,
    );
    const leaseMs = clampInteger(
      input?.leaseMs,
      100,
      900_000,
      90_000,
    );
    return this.withTransaction(
      async (client) => {
        const inserted = await client.query(
          `INSERT INTO distributed_effect_outbox
            (workspace_id, operation_key, operation_type, request_hash, status,
             owner_token, lease_expires_at, attempt_count, result_json, error,
             created_at, updated_at, completed_at)
           VALUES ($1, $2, $3, $4, 'in_flight', $5,
                   clock_timestamp() + ($6::text || ' milliseconds')::interval,
                   1, NULL, NULL, clock_timestamp(), clock_timestamp(), NULL)
           ON CONFLICT (workspace_id, operation_key) DO NOTHING
           RETURNING *`,
          [
            workspaceId,
            operationKey,
            operationType,
            requestHash,
            ownerToken,
            leaseMs,
          ],
        );
        if (inserted.rows[0]) {
          return {
            owner: true,
            record: mapEffect(inserted.rows[0]),
          };
        }

        const existing = await client.query(
          `SELECT * FROM distributed_effect_outbox
           WHERE workspace_id = $1 AND operation_key = $2
           FOR UPDATE`,
          [workspaceId, operationKey],
        );
        const row = existing.rows[0];
        if (!row) {
          throw new DistributedStoreError(409, "The effect claim was lost.");
        }
        assertEffectIdentity(row, operationType, requestHash);
        if (row.status === "succeeded") {
          return { owner: false, record: mapEffect(row) };
        }
        const reclaimed = await client.query(
          `UPDATE distributed_effect_outbox
           SET status = 'in_flight', owner_token = $3,
               lease_expires_at =
                 clock_timestamp() + ($4::text || ' milliseconds')::interval,
               attempt_count = attempt_count + 1,
               result_json = NULL, error = NULL,
               updated_at = clock_timestamp(), completed_at = NULL
           WHERE workspace_id = $1 AND operation_key = $2
             AND (
               status <> 'in_flight'
               OR lease_expires_at IS NULL
               OR lease_expires_at <= clock_timestamp()
             )
           RETURNING *`,
          [workspaceId, operationKey, ownerToken, leaseMs],
        );
        if (reclaimed.rows[0]) {
          return {
            owner: true,
            record: mapEffect(reclaimed.rows[0]),
          };
        }
        return { owner: false, record: mapEffect(row) };
      },
      { workspaceId },
    );
  }

  async completeEffect(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const operationKey = requiredText(
      input?.operationKey,
      "operationKey",
      240,
    );
    const ownerToken = requiredText(input?.ownerToken, "ownerToken", 120);
    return this.withTransaction(
      async (client) => {
        const updated = await client.query(
          `UPDATE distributed_effect_outbox
           SET status = 'succeeded', result_json = $4::jsonb,
               owner_token = NULL, lease_expires_at = NULL, error = NULL,
               updated_at = clock_timestamp(), completed_at = clock_timestamp()
           WHERE workspace_id = $1 AND operation_key = $2
             AND owner_token = $3 AND status = 'in_flight'
           RETURNING *`,
          [workspaceId, operationKey, ownerToken, boundedJson(input?.result)],
        );
        if (updated.rows[0]) return mapEffect(updated.rows[0]);
        const existing = await client.query(
          `SELECT * FROM distributed_effect_outbox
           WHERE workspace_id = $1 AND operation_key = $2`,
          [workspaceId, operationKey],
        );
        if (existing.rows[0]?.status === "succeeded") {
          return mapEffect(existing.rows[0]);
        }
        throw new DistributedStoreError(
          409,
          existing.rows[0]
            ? "The effect lease is no longer owned by this request."
            : "The effect record was not found.",
        );
      },
      { workspaceId },
    );
  }

  async failEffect(input) {
    const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
    const operationKey = requiredText(
      input?.operationKey,
      "operationKey",
      240,
    );
    const ownerToken = requiredText(input?.ownerToken, "ownerToken", 120);
    return this.withTransaction(
      async (client) => {
        const updated = await client.query(
          `UPDATE distributed_effect_outbox
           SET status = 'failed', error = $4, owner_token = NULL,
               lease_expires_at = NULL, updated_at = clock_timestamp(),
               completed_at = clock_timestamp()
           WHERE workspace_id = $1 AND operation_key = $2
             AND owner_token = $3 AND status = 'in_flight'
           RETURNING *`,
          [
            workspaceId,
            operationKey,
            ownerToken,
            optionalText(input?.error, 8_000),
          ],
        );
        if (updated.rows[0]) return mapEffect(updated.rows[0]);
        const existing = await client.query(
          `SELECT * FROM distributed_effect_outbox
           WHERE workspace_id = $1 AND operation_key = $2`,
          [workspaceId, operationKey],
        );
        if (existing.rows[0]?.status === "succeeded") {
          return mapEffect(existing.rows[0]);
        }
        throw new DistributedStoreError(
          409,
          existing.rows[0]
            ? "The effect lease is no longer owned by this request."
            : "The effect record was not found.",
        );
      },
      { workspaceId },
    );
  }

  async getEffect(workspaceId, operationKey) {
    const normalizedWorkspaceId = requiredText(
      workspaceId,
      "workspaceId",
      120,
    );
    const normalizedOperationKey = requiredText(
      operationKey,
      "operationKey",
      240,
    );
    return this.withTransaction(
      async (client) => {
        const result = await client.query(
          `SELECT * FROM distributed_effect_outbox
           WHERE workspace_id = $1 AND operation_key = $2`,
          [normalizedWorkspaceId, normalizedOperationKey],
        );
        return result.rows[0] ? mapEffect(result.rows[0]) : null;
      },
      { workspaceId: normalizedWorkspaceId },
    );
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
}

export function normalizeGraph(input) {
  const nodesInput = Array.isArray(input?.nodes) ? input.nodes : [];
  const edgesInput = Array.isArray(input?.edges) ? input.edges : [];
  if (!nodesInput.length || nodesInput.length > 64) {
    throw new DistributedStoreError(
      400,
      "A distributed workflow requires 1-64 tasks.",
    );
  }
  const keys = new Set();
  const nodes = nodesInput.map((node, index) => {
    const key = requiredText(node?.key || node?.id, "task key", 64);
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) || keys.has(key)) {
      throw new DistributedStoreError(
        400,
        `Task key "${key}" is invalid or duplicated.`,
      );
    }
    keys.add(key);
    return {
      key,
      role: normalizeRole(node?.role),
      title: requiredText(node?.title || key, "task title", 180),
      sequence: clampInteger(node?.sequence, 1, 10_000, index + 1),
      input: boundedObject(node?.input),
      maxAttempts: clampInteger(node?.maxAttempts, 1, 5, 3),
      retryDelayMs: clampInteger(node?.retryDelayMs, 0, 60_000, 1_000),
      timeoutMs: clampInteger(node?.timeoutMs, 1_000, 600_000, 180_000),
      dependsOn: Array.isArray(node?.dependsOn)
        ? node.dependsOn.map((value) => requiredText(value, "dependency", 64))
        : [],
    };
  });
  const candidateEdges = [
    ...edgesInput.map((edge) => ({
      from: typeof edge === "string" ? edge.split("->")[0] : edge?.from,
      to: typeof edge === "string" ? edge.split("->")[1] : edge?.to,
    })),
    ...nodes.flatMap((node) =>
      node.dependsOn.map((from) => ({ from, to: node.key })),
    ),
  ];
  const edgeKeys = new Set();
  const edges = [];
  for (const edge of candidateEdges) {
    const from = requiredText(edge.from, "edge source", 64);
    const to = requiredText(edge.to, "edge target", 64);
    if (!keys.has(from) || !keys.has(to) || from === to) {
      throw new DistributedStoreError(400, "A task edge is invalid.");
    }
    const edgeKey = `${from}\0${to}`;
    if (!edgeKeys.has(edgeKey)) {
      edgeKeys.add(edgeKey);
      edges.push({ from, to });
    }
  }
  assertAcyclic(nodes, edges);
  return {
    key: requiredText(input?.key || "distributed-task-graph", "graph key", 120),
    name: requiredText(input?.name || "Distributed task graph", "graph name", 180),
    version: clampInteger(input?.version, 1, 100_000, 1),
    maxConcurrency: clampInteger(input?.maxConcurrency, 1, 32, 4),
    nodes,
    edges,
  };
}

export function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

async function appendEvent(client, input) {
  const workflow = await client.query(
    `SELECT next_event_sequence
     FROM agent_workflows
     WHERE id = $1 AND workspace_id = $2
     FOR UPDATE`,
    [input.workflowId, input.workspaceId],
  );
  if (!workflow.rows[0]) {
    throw new DistributedStoreError(404, "Agent workflow not found.");
  }
  const sequence = Number(workflow.rows[0].next_event_sequence);
  const now = input.now || new Date();
  const result = await client.query(
    `INSERT INTO run_events
      (workflow_id, workspace_id, sequence, event_type, payload_json,
       trace_id, attempt_id, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
     RETURNING id, sequence, event_type, payload_json, trace_id, attempt_id,
               created_at`,
    [
      input.workflowId,
      input.workspaceId,
      sequence,
      requiredText(input.type, "event type", 120),
      JSON.stringify(boundedObject(input.payload)),
      input.traceId || null,
      input.attemptId || null,
      now,
    ],
  );
  await client.query(
    `UPDATE agent_workflows
     SET next_event_sequence = $3
     WHERE id = $1 AND workspace_id = $2`,
    [input.workflowId, input.workspaceId, sequence + 1],
  );
  return {
    ...mapEvent(result.rows[0]),
    eventId: Number(result.rows[0].id),
  };
}

async function loadWorkflow(client, workspaceId, workflowId) {
  const result = await client.query(
    `SELECT * FROM agent_workflows
     WHERE id = $1 AND workspace_id = $2`,
    [workflowId, workspaceId],
  );
  if (!result.rows[0]) return null;
  const tasks = await client.query(
    `SELECT * FROM agent_tasks
     WHERE workflow_id = $1 AND workspace_id = $2
     ORDER BY sequence`,
    [workflowId, workspaceId],
  );
  return mapWorkflow(result.rows[0], tasks.rows);
}

async function loadTask(client, taskId) {
  const result = await client.query(
    `SELECT * FROM agent_tasks WHERE id = $1`,
    [taskId],
  );
  return result.rows[0] ? mapTask(result.rows[0]) : null;
}

async function requireTask(client, taskId, workspaceId) {
  const result = await client.query(
    `SELECT * FROM agent_tasks
     WHERE id = $1 AND workspace_id = $2`,
    [taskId, workspaceId],
  );
  if (!result.rows[0]) {
    throw new DistributedStoreError(409, "The claimed task no longer exists.");
  }
  return mapTask(result.rows[0]);
}

async function finalizeWorkflowIfTerminal(client, workspaceId, workflowId, now) {
  const workflow = await client.query(
    `SELECT status FROM agent_workflows
     WHERE id = $1 AND workspace_id = $2
     FOR UPDATE`,
    [workflowId, workspaceId],
  );
  if (!workflow.rows[0] || workflow.rows[0].status !== "running") {
    return loadWorkflow(client, workspaceId, workflowId);
  }
  const counts = await client.query(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
       COUNT(*) FILTER (WHERE status IN ('queued', 'running'))::int AS active,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
       COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
     FROM agent_tasks WHERE workflow_id = $1 AND workspace_id = $2`,
    [workflowId, workspaceId],
  );
  const row = counts.rows[0];
  let status = null;
  let error = null;
  if (Number(row.total) === Number(row.completed)) {
    status = "completed";
  } else if (Number(row.active) === 0 && Number(row.failed) > 0) {
    status = "failed";
    error = "One or more required tasks failed.";
  } else if (
    Number(row.active) === 0 &&
    Number(row.cancelled) > 0
  ) {
    status = "cancelled";
    error = "Workflow cancelled.";
  }
  if (!status) return loadWorkflow(client, workspaceId, workflowId);
  await client.query(
    `UPDATE agent_workflows
     SET status = $3, error = $4, completed_at = $5,
         checkpoint_json = $6::jsonb
     WHERE id = $1 AND workspace_id = $2`,
    [
      workflowId,
      workspaceId,
      status,
      error,
      now,
      JSON.stringify({ capturedAt: now.toISOString(), total: row.total, completed: row.completed }),
    ],
  );
  await appendEvent(client, {
    workspaceId,
    workflowId,
    type: `workflow.${status}`,
    payload: { error },
    now,
  });
  return loadWorkflow(client, workspaceId, workflowId);
}

async function createDeadLetter(client, input) {
  const result = await client.query(
    `INSERT INTO distributed_dead_letters
      (id, workspace_id, workflow_id, task_id, attempt_id, failure_reason,
       payload_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (workspace_id, attempt_id) DO UPDATE
     SET failure_reason = EXCLUDED.failure_reason
     RETURNING *`,
    [
      randomUUID(),
      input.workspaceId,
      input.workflowId,
      input.taskId,
      input.attemptId,
      input.failure,
      JSON.stringify(input.payload || {}),
      input.now,
    ],
  );
  return {
    id: result.rows[0].id,
    createdAt: toIso(result.rows[0].created_at),
  };
}

async function terminalEvent(client, attemptId) {
  const result = await client.query(
    `SELECT id, sequence, event_type, payload_json, trace_id, attempt_id,
            created_at
     FROM run_events
     WHERE attempt_id = $1
     ORDER BY id DESC
     LIMIT 1`,
    [attemptId],
  );
  return result.rows[0] ? mapEvent(result.rows[0]) : null;
}

function mapWorkspace(row) {
  return {
    id: row.id,
    name: row.name,
    repositoryKey: row.repository_key,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapWorker(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    roles: [...(row.roles || [])],
    sandboxMode: row.sandbox_mode,
    capacity: Number(row.capacity),
    lastHeartbeatAt: toIso(row.last_heartbeat_at),
    createdAt: toIso(row.created_at),
    disabledAt: row.disabled_at ? toIso(row.disabled_at) : null,
  };
}

function mapWorkflow(row, taskRows) {
  const tasks = taskRows.map(mapTask);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentRunId: row.agent_run_id,
    key: row.graph_key,
    name: row.name,
    version: Number(row.version),
    status: WORKFLOW_STATUSES.has(row.status) ? row.status : row.status,
    graph: row.graph_json,
    checkpoint: row.checkpoint_json,
    maxConcurrency: Number(row.max_concurrency),
    error: row.error,
    nextEventSequence: Number(row.next_event_sequence),
    traceId: row.request_trace_id,
    createdAt: toIso(row.created_at),
    startedAt: toIso(row.started_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
    tasks,
    progress: {
      total: tasks.length,
      queued: tasks.filter((task) => task.status === "queued").length,
      running: tasks.filter((task) => task.status === "running").length,
      completed: tasks.filter((task) => task.status === "completed").length,
      failed: tasks.filter((task) => task.status === "failed").length,
      cancelled: tasks.filter((task) => task.status === "cancelled").length,
    },
  };
}

function mapTask(row) {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    key: row.node_key,
    role: row.role,
    title: row.title,
    sequence: Number(row.sequence),
    status: row.status,
    input: row.input_json || {},
    output: row.output_json || null,
    error: row.error,
    maxAttempts: Number(row.max_attempts),
    retryDelayMs: Number(row.retry_delay_ms),
    timeoutMs: Number(row.timeout_ms),
    availableAt: toIso(row.available_at),
    attemptCount: Number(row.attempt_count),
    createdAt: toIso(row.created_at),
    startedAt: row.started_at ? toIso(row.started_at) : null,
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

function mapAttempt(row) {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    number: Number(row.attempt_number),
    workerId: row.worker_id,
    status: row.status,
    leaseExpiresAt: toIso(row.lease_expires_at),
    heartbeatAt: toIso(row.heartbeat_at),
    output: row.result_json || null,
    error: row.error,
    startedAt: toIso(row.started_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

function mapEvent(row) {
  return {
    sequence: Number(row.sequence),
    type: row.event_type,
    payload: row.payload_json || {},
    traceId: row.trace_id || null,
    attemptId: row.attempt_id || null,
    createdAt: toIso(row.created_at),
  };
}

function mapIdempotency(row) {
  if (!row) return null;
  return {
    workspaceId: row.workspace_id,
    operationKey: row.operation_key,
    operationType: row.operation_type,
    requestHash: row.request_hash,
    status: row.status,
    result: row.result_json,
    createdAt: toIso(row.created_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

function mapEffect(row) {
  if (!row) return null;
  return {
    workspaceId: row.workspace_id,
    operationKey: row.operation_key,
    operationType: row.operation_type,
    requestHash: row.request_hash,
    status: row.status,
    attemptCount: Number(row.attempt_count),
    result: row.result_json,
    error: row.error || null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

function assertEffectIdentity(row, operationType, requestHash) {
  if (row.operation_type !== operationType) {
    throw new DistributedStoreError(
      409,
      "The effect operation key was reused with a different operation type.",
    );
  }
  if (row.request_hash !== requestHash) {
    throw new DistributedStoreError(
      409,
      "The effect operation key was reused with a different request.",
    );
  }
}

function assertIdempotencyIdentity(row, operationType, requestHash) {
  if (!row) {
    throw new DistributedStoreError(404, "The idempotency record was not found.");
  }
  if (row.operationType !== operationType) {
    throw new DistributedStoreError(
      409,
      "The idempotency key was reused with a different operation type.",
    );
  }
  if (row.requestHash !== requestHash) {
    throw new DistributedStoreError(
      409,
      "The idempotency key was reused with a different request.",
    );
  }
}

function mapRepositoryChangeset(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    operationKey: row.operation_key,
    baselineHash: row.baseline_hash,
    changes: Array.isArray(row.changes_json) ? row.changes_json : [],
    status: row.status,
    result: row.result_json,
    createdAt: toIso(row.created_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

function mapSandboxJob(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workerId: row.worker_id,
    attemptId: row.attempt_id,
    operationKey: row.operation_key,
    imageDigest: row.image_digest,
    command: Array.isArray(row.command_json) ? row.command_json : [],
    status: row.status,
    containerName: row.container_name || null,
    result: row.result_json,
    cleanup: row.cleanup_json,
    createdAt: toIso(row.created_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

function mapModelAudit(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workerId: row.worker_id,
    workflowId: row.workflow_id,
    attemptId: row.attempt_id,
    provider: row.provider,
    model: row.model,
    status: row.status,
    traceId: row.request_trace_id || null,
    inputChars: Number(row.input_chars),
    outputChars: Number(row.output_chars),
    usage: row.usage_json,
    error: row.error,
    createdAt: toIso(row.created_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

function mapDeadLetter(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    failureReason: row.failure_reason,
    payload: row.payload_json || {},
    createdAt: toIso(row.created_at),
  };
}

function repositoryStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  if (!["completed", "failed", "conflict", "cancelled"].includes(status)) {
    throw new DistributedStoreError(400, "The repository status is invalid.");
  }
  return status;
}

function normalizeCommand(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new DistributedStoreError(
      400,
      "A sandbox command must contain 1-64 arguments.",
    );
  }
  return value.map((part) => requiredText(part, "sandbox command argument", 4096));
}

function assertAcyclic(nodes, edges) {
  const indegree = new Map(nodes.map((node) => [node.key, 0]));
  const adjacency = new Map(nodes.map((node) => [node.key, []]));
  for (const edge of edges) {
    indegree.set(edge.to, (indegree.get(edge.to) || 0) + 1);
    adjacency.get(edge.from)?.push(edge.to);
  }
  const queue = [...indegree]
    .filter(([, degree]) => degree === 0)
    .map(([key]) => key);
  let visited = 0;
  while (queue.length) {
    const key = queue.shift();
    visited += 1;
    for (const next of adjacency.get(key) || []) {
      const degree = (indegree.get(next) || 0) - 1;
      indegree.set(next, degree);
      if (degree === 0) queue.push(next);
    }
  }
  if (visited !== nodes.length) {
    throw new DistributedStoreError(400, "The task graph contains a cycle.");
  }
}

function normalizeRoles(value) {
  const roles = Array.isArray(value) ? value.map(normalizeRole) : [];
  if (!roles.length || new Set(roles).size !== roles.length) {
    throw new DistributedStoreError(400, "At least one unique worker role is required.");
  }
  return roles;
}

function normalizeRole(value) {
  const role = String(value || "").trim().toLowerCase();
  if (!["researcher", "coder", "reviewer", "synthesizer"].includes(role)) {
    throw new DistributedStoreError(400, "The task role is invalid.");
  }
  return role;
}

function requiredText(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) {
    throw new DistributedStoreError(400, `${field} is required.`);
  }
  const text = value.trim();
  if (text.length > maximum || text.includes("\0")) {
    throw new DistributedStoreError(400, `${field} is invalid.`);
  }
  return text;
}

function optionalText(value, maximum) {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim().slice(0, maximum);
}

function requiredHash(value) {
  const hash = String(value || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new DistributedStoreError(400, "The hash is invalid.");
  }
  return hash;
}

function requiredLeaseToken(value) {
  const token = String(value || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    throw new DistributedStoreError(400, "The lease token is invalid.");
  }
  return token;
}

function boundedObject(value) {
  const object =
    value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return JSON.parse(boundedJson(object));
}

function boundedJson(value) {
  const serialized = JSON.stringify(value ?? {});
  if (Buffer.byteLength(serialized, "utf8") > 256 * 1024) {
    throw new DistributedStoreError(413, "The stored JSON payload is too large.");
  }
  return serialized;
}

function previewJson(value) {
  const text = JSON.stringify(value ?? null);
  return text.length > 1_000 ? `${text.slice(0, 997)}...` : text;
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  return new Date(value).toISOString();
}
