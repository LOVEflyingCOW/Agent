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
export { randomBytes, randomUUID };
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

export async function appendEvent(client, input) {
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

export async function loadWorkflow(client, workspaceId, workflowId) {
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

export async function loadTask(client, taskId) {
  const result = await client.query(
    `SELECT * FROM agent_tasks WHERE id = $1`,
    [taskId],
  );
  return result.rows[0] ? mapTask(result.rows[0]) : null;
}

export async function requireTask(client, taskId, workspaceId) {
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

export async function finalizeWorkflowIfTerminal(client, workspaceId, workflowId, now) {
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

export async function createDeadLetter(client, input) {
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

export async function terminalEvent(client, attemptId) {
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

export function mapWorkspace(row) {
  return {
    id: row.id,
    name: row.name,
    repositoryKey: row.repository_key,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function mapWorker(row) {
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

export function mapWorkflow(row, taskRows) {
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

export function mapTask(row) {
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

export function mapAttempt(row) {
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

export function mapEvent(row) {
  return {
    sequence: Number(row.sequence),
    type: row.event_type,
    payload: row.payload_json || {},
    traceId: row.trace_id || null,
    attemptId: row.attempt_id || null,
    createdAt: toIso(row.created_at),
  };
}

export function mapIdempotency(row) {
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

export function mapEffect(row) {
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

export function assertEffectIdentity(row, operationType, requestHash) {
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

export function assertIdempotencyIdentity(row, operationType, requestHash) {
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

export function mapRepositoryChangeset(row) {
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

export function mapSandboxJob(row) {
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

export function mapModelAudit(row) {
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

export function mapDeadLetter(row) {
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

export function repositoryStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  if (!["completed", "failed", "conflict", "cancelled"].includes(status)) {
    throw new DistributedStoreError(400, "The repository status is invalid.");
  }
  return status;
}

export function normalizeCommand(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new DistributedStoreError(
      400,
      "A sandbox command must contain 1-64 arguments.",
    );
  }
  return value.map((part) => requiredText(part, "sandbox command argument", 4096));
}

export function assertAcyclic(nodes, edges) {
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

export function normalizeRoles(value) {
  const roles = Array.isArray(value) ? value.map(normalizeRole) : [];
  if (!roles.length || new Set(roles).size !== roles.length) {
    throw new DistributedStoreError(400, "At least one unique worker role is required.");
  }
  return roles;
}

export function normalizeRole(value) {
  const role = String(value || "").trim().toLowerCase();
  if (!["researcher", "coder", "reviewer", "synthesizer"].includes(role)) {
    throw new DistributedStoreError(400, "The task role is invalid.");
  }
  return role;
}

export function requiredText(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) {
    throw new DistributedStoreError(400, `${field} is required.`);
  }
  const text = value.trim();
  if (text.length > maximum || text.includes("\0")) {
    throw new DistributedStoreError(400, `${field} is invalid.`);
  }
  return text;
}

export function optionalText(value, maximum) {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim().slice(0, maximum);
}

export function requiredHash(value) {
  const hash = String(value || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new DistributedStoreError(400, "The hash is invalid.");
  }
  return hash;
}

export function requiredLeaseToken(value) {
  const token = String(value || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    throw new DistributedStoreError(400, "The lease token is invalid.");
  }
  return token;
}

export function boundedObject(value) {
  const object =
    value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return JSON.parse(boundedJson(object));
}

export function boundedJson(value) {
  const serialized = JSON.stringify(value ?? {});
  if (Buffer.byteLength(serialized, "utf8") > 256 * 1024) {
    throw new DistributedStoreError(413, "The stored JSON payload is too large.");
  }
  return serialized;
}

export function previewJson(value) {
  const text = JSON.stringify(value ?? null);
  return text.length > 1_000 ? `${text.slice(0, 997)}...` : text;
}

export function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

export function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  return new Date(value).toISOString();
}
