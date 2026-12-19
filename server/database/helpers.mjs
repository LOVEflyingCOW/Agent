import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  buildKnowledgeSnippet,
  cosineSimilarity,
  countOccurrences,
  createLocalEmbedding,
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL,
  LOCAL_EMBEDDING_PROVIDER,
  normalizeEmbedding,
  splitKnowledgeContent,
  tokenizeKnowledgeText,
} from "../semantic-search.mjs";

export const workspaceIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/;
export const runIdPattern = /^[a-zA-Z0-9-]{8,80}$/;

export { randomBytes, randomUUID };
export {
  buildKnowledgeSnippet,
  cosineSimilarity,
  countOccurrences,
  createLocalEmbedding,
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL,
  LOCAL_EMBEDDING_PROVIDER,
  normalizeEmbedding,
  splitKnowledgeContent,
  tokenizeKnowledgeText,
};
export { applyMigrations, getSchemaInfo } from "../migrations.mjs";
export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(status, message, details = undefined) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

export function assertWorkspaceId(workspaceId) {
  if (
    typeof workspaceId !== "string" ||
    !workspaceIdPattern.test(workspaceId)
  ) {
    throw new ApiError(
      400,
      "A valid workspace identifier is required. Use 8-64 letters, numbers, underscores, or hyphens.",
    );
  }
  return workspaceId;
}

export function assertWorkspaceState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new ApiError(400, "The workspace snapshot must be an object.");
  }

  const requiredArrays = [
    "conversations",
    "agents",
    "workflows",
    "projects",
    "library",
  ];
  for (const key of requiredArrays) {
    if (!Array.isArray(state[key])) {
      throw new ApiError(
        400,
        `The workspace snapshot is missing the ${key} list.`,
      );
    }
  }

  if (!state.settings || typeof state.settings !== "object") {
    throw new ApiError(400, "The workspace snapshot is missing settings.");
  }

  if (typeof state.activeConversationId !== "string") {
    throw new ApiError(
      400,
      "The workspace snapshot is missing its active conversation.",
    );
  }

  if (state.schemaVersion !== 1) {
    throw new ApiError(400, "The workspace snapshot version is unsupported.");
  }
}

export function assertRunId(runId) {
  if (typeof runId !== "string" || !runIdPattern.test(runId)) {
    throw new ApiError(400, "The workflow run identifier is invalid.");
  }
}

export function requiredString(value, field, maxLength, preserveWhitespace = false) {
  if (typeof value !== "string") {
    throw new ApiError(400, `The ${field} field must be a string.`);
  }
  const normalized = preserveWhitespace ? value : value.trim();
  if (!normalized) {
    throw new ApiError(400, `The ${field} field cannot be empty.`);
  }
  if (normalized.length > maxLength) {
    throw new ApiError(400, `The ${field} field is too long.`);
  }
  return normalized;
}

export function optionalString(value, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new ApiError(400, "The value must be a string.");
  }
  if (value.length > maxLength) {
    throw new ApiError(400, "The value is too long.");
  }
  return value;
}

export function sqliteText(value, field) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  throw new ApiError(500, `The stored ${field} value is not text.`);
}

export function parseStoredTimestamp(value, field) {
  const timestamp = Date.parse(sqliteText(value, field));
  if (!Number.isFinite(timestamp)) {
    throw new ApiError(
      500,
      `The stored ${field} value is not a valid timestamp.`,
    );
  }
  return timestamp;
}

export function tryParseStoredTimestamp(value) {
  if (typeof value !== "string") return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function normalizeEmail(value) {
  const email = requiredString(value, "email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError(400, "A valid email address is required.");
  }
  return email;
}

export function requiredHash(value, field) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new ApiError(400, `The ${field} value is invalid.`);
  }
  return value.toLowerCase();
}

export function requiredIsoDate(value, field) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new ApiError(400, `The ${field} value must be a valid date.`);
  }
  return date;
}

export function normalizedWorkspaceId(value) {
  assertWorkspaceId(value);
  return value;
}

export function normalizeWorkspaceRole(value) {
  if (value !== "owner" && value !== "viewer") {
    throw new ApiError(400, "The workspace role must be owner or viewer.");
  }
  return value;
}

export function assertRepositoryKey(value) {
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/.test(value)
  ) {
    throw new ApiError(400, "The repository key is invalid.");
  }
  return value;
}

export function mapUser(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    disabledAt: row.disabled_at,
  };
}

export function mapWorkspaceSummary(row) {
  return {
    id: row.id,
    name: row.name,
    revision: row.revision,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function isBusyError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return message.includes("database is locked") || message.includes("busy");
}

export function isUniqueConstraint(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return (
    message.includes("unique constraint") ||
    message.includes("constraint failed")
  );
}

export function sleepSync(milliseconds) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

export function normalizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new ApiError(400, "A workflow must include at least one step.");
  }
  if (steps.length > 12) {
    throw new ApiError(400, "A workflow can include at most 12 steps.");
  }
  return steps.map((step, index) =>
    requiredString(step, `steps[${index}]`, 500),
  );
}

export function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

export function statusCounts(rows, knownStatuses) {
  const counts = Object.fromEntries(knownStatuses.map((status) => [status, 0]));
  for (const row of rows) {
    const status = String(row.status || "unknown");
    counts[status] = (counts[status] || 0) + Number(row.count || 0);
  }
  return counts;
}

export function durationPercentiles(values) {
  const durations = values
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  const percentile = (quantile) => {
    if (!durations.length) return 0;
    const index = Math.min(
      durations.length - 1,
      Math.max(0, Math.ceil(quantile * durations.length) - 1),
    );
    return Math.round(durations[index]);
  };
  return {
    count: durations.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

export function retentionCutoff(now, configuredDays, fallbackDays) {
  const days = clampInteger(configuredDays, 1, 3_650, fallbackDays);
  return new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
}

export function mapWorkflowRun(row) {
  return {
    id: row.id,
    agentRunId: row.agent_run_id || null,
    workflowId: row.workflow_id,
    workflowName: row.workflow_name,
    trigger: row.trigger,
    status: row.status,
    steps: JSON.parse(row.steps_json),
    result: row.result,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

export function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function mapAgentRun(row) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    mode: row.mode,
    provider: row.provider,
    model: row.model,
    status: row.status,
    input: row.input,
    result: row.result,
    error: row.error,
    toolCallCount: row.tool_call_count,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

export function mapConversation(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    status: row.status,
    summary: row.summary,
    messageCount: Number(row.message_count || 0),
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapConversationMessage(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    conversationId: row.conversation_id,
    sequence: Number(row.sequence),
    role: row.role,
    content: row.content,
    attachments: parseJson(row.attachments_json, []),
    agentRunId: row.agent_run_id,
    inputTokens: Number(row.input_tokens || 0),
    outputTokens: Number(row.output_tokens || 0),
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
  };
}

export function mapPlannerRun(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    conversationId: row.conversation_id,
    prompt: row.prompt,
    graph: row.graph_json ? parseJson(row.graph_json, null) : null,
    source: row.source,
    status: row.status,
    provider: row.provider,
    model: row.model,
    error: row.error,
    createdAt: row.created_at,
    completedAt: row.completed_at,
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
    payload: parseJson(row.payload_json, {}),
    replayStatus: row.replay_status,
    retryCount: Number(row.retry_count || 0),
    createdAt: row.created_at,
    replayedAt: row.replayed_at,
  };
}

export function mapProviderTransition(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    fromProvider: row.from_provider,
    fromModel: row.from_model,
    toProvider: row.to_provider,
    toModel: row.to_model,
    reason: row.reason,
    rollbackTarget: parseJson(row.rollback_target_json, {}),
    actorUserId: row.actor_user_id,
    result: row.result,
    rollbackOfTransitionId: row.rollback_of_transition_id,
    createdAt: row.created_at,
  };
}

export function mapWorkspaceProviderState(row) {
  return {
    workspaceId: row.workspace_id,
    mode: row.mode,
    provider: row.provider,
    model: row.model,
    reason: row.reason,
    revision: Number(row.revision || 1),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

export function mapExternalMetricSnapshot(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    collectorId: row.collector_id,
    observedProcess: row.observed_process,
    metrics: parseJson(row.metrics_json, {}),
    observedAt: row.observed_at,
    receivedAt: row.received_at,
  };
}

export function mapToolTrace(row) {
  return {
    executionId: row.execution_id || null,
    callId: row.call_id,
    sequence: row.sequence,
    name: row.name,
    status: row.status,
    arguments: parseJson(row.arguments_json, {}),
    result: row.result_json ? parseJson(row.result_json, null) : null,
    error: row.error,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

export function mapSpecialistExecution(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    runId: row.run_id,
    role: row.role,
    sequence: row.sequence,
    status: row.status,
    pid: row.pid === null ? null : Number(row.pid),
    provider: row.provider,
    model: row.model,
    input: row.input,
    output: row.output,
    error: row.error,
    toolCallCount: Number(row.tool_call_count || 0),
    usage: row.usage_json ? parseJson(row.usage_json, null) : null,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

export function mapHandoff(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    runId: row.run_id,
    producerRole: row.producer_role,
    consumerRole: row.consumer_role,
    sequence: row.sequence,
    payload: parseJson(row.payload_json, {}),
    createdAt: row.created_at,
  };
}

export function mapAgentTask(row, dependencies = []) {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    workspaceId: row.workspace_id,
    key: row.node_key,
    role: row.role,
    title: row.title,
    sequence: Number(row.sequence),
    status: row.status,
    input: parseJson(row.input_json, {}),
    output: row.output_json ? parseJson(row.output_json, null) : null,
    error: row.error,
    dependsOn: dependencies,
    maxAttempts: Number(row.max_attempts),
    retryDelayMs: Number(row.retry_delay_ms),
    timeoutMs: Number(row.timeout_ms),
    availableAt: row.available_at,
    attemptCount: Number(row.attempt_count || 0),
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

export function mapTaskAttempt(row) {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    attemptNumber: Number(row.attempt_number),
    workerId: row.worker_id,
    status: row.status,
    leaseExpiresAt: row.lease_expires_at,
    heartbeatAt: row.heartbeat_at,
    result: row.result_json ? parseJson(row.result_json, null) : null,
    error: row.error,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

export function mapWorker(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    capabilities: parseJson(row.capabilities_json, { roles: [] }),
    status: row.status,
    leaseSeconds: Number(row.lease_seconds),
    lastHeartbeatAt: row.last_heartbeat_at,
    createdAt: row.created_at,
    disabledAt: row.disabled_at,
  };
}

export function mapWorkerSigningKey(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workerId: row.worker_id,
    publicKeyPem: row.public_key_pem,
    fingerprint: row.fingerprint,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

export function mapWorkerAttestation(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workerId: row.worker_id,
    keyId: row.key_id,
    protocolVersion: row.protocol_version,
    claims: parseJson(row.claims_json, null),
    signature: row.signature,
    runtime: row.runtime,
    serverVersion: row.server_version,
    sandbox: row.sandbox,
    imageReference: row.image_reference,
    imageId: row.image_id,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    verifiedAt: row.verified_at,
    revokedAt: row.revoked_at,
  };
}

export function mapAdmissionLease(row) {
  return {
    id: row.id,
    scope: row.scope,
    ownerId: row.owner_id,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
  };
}

export function requiredScope(value) {
  const scope = requiredString(value, "scope", 80);
  if (!["chat", "workflow"].includes(scope)) {
    throw new ApiError(400, "The admission scope is unsupported.");
  }
  return scope;
}

export function normalizeWorkerCapabilities(value) {
  const roles = Array.isArray(value?.roles)
    ? [
        ...new Set(
          value.roles.map((role) => String(role).trim()).filter(Boolean),
        ),
      ]
    : [];
  const allowedRoles = ["researcher", "coder", "reviewer", "synthesizer"];
  if (!roles.length || roles.some((role) => !allowedRoles.includes(role))) {
    throw new ApiError(
      400,
      `Worker capabilities.roles must include one or more of: ${allowedRoles.join(", ")}.`,
    );
  }
  const labels = Array.isArray(value?.labels)
    ? [
        ...new Set(
          value.labels.map((label) => String(label).trim()).filter(Boolean),
        ),
      ]
    : [];
  return {
    roles,
    labels,
    maxConcurrency: clampInteger(value?.maxConcurrency, 1, 32, 1),
    sandbox: value?.sandbox === "container" ? "container" : "process-only",
  };
}

export function requiredLeaseToken(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new ApiError(400, "The task lease token is invalid.");
  }
  return sha256(value);
}

export function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export function boundedJson(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value ?? null);
  } catch {
    serialized = JSON.stringify({
      truncated: true,
      reason: "The tool trace value could not be serialized.",
    });
  }
  if (serialized.length <= 64_000) return serialized;
  return JSON.stringify({
    truncated: true,
    originalCharacters: serialized.length,
    preview: serialized.slice(0, 63_500),
  });
}

export function taskJson(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value ?? {});
  } catch {
    throw new ApiError(400, "Task input could not be serialized.");
  }
  if (serialized.length > 120_000) {
    throw new ApiError(400, "Task input exceeds the 120,000 character limit.");
  }
  return serialized;
}

export function jsonPreview(value) {
  let serialized;
  try {
    serialized =
      typeof value === "string" ? value : JSON.stringify(value ?? null);
  } catch {
    serialized = "[unserializable]";
  }
  return serialized.length <= 600
    ? serialized
    : `${serialized.slice(0, 600)}...`;
}

export function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function walkMetricValues(
  value,
  callback,
  path = "",
  depth = 0,
  state = { count: 0 },
) {
  if (depth > 8 || state.count >= 4_096) return;
  if (typeof value === "number") {
    if (Number.isFinite(value) && path) {
      callback(path, value);
      state.count += 1;
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [segment, child] of Object.entries(value)) {
    const safeSegment =
      String(segment).replaceAll(".", "_").slice(0, 120) || "value";
    walkMetricValues(
      child,
      callback,
      path ? `${path}.${safeSegment}` : safeSegment,
      depth + 1,
      state,
    );
    if (state.count >= 4_096) return;
  }
}

export function roundMetric(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function taskAttemptOutcomeConflict() {
  return new ApiError(
    409,
    "The task attempt already has a different terminal outcome.",
    { code: "task_attempt_outcome_conflict" },
  );
}

export function jsonValuesEqual(left, right) {
  if (Object.is(left, right)) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return false;
  }
  const leftIsArray = Array.isArray(left);
  if (leftIsArray !== Array.isArray(right)) return false;
  if (leftIsArray) {
    return (
      left.length === right.length &&
      left.every((value, index) => jsonValuesEqual(value, right[index]))
    );
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] && jsonValuesEqual(left[key], right[key]),
    )
  );
}

export function validEmbedding(value) {
  try {
    return normalizeEmbedding(value);
  } catch {
    return null;
  }
}

export function localRetrievalMetadata() {
  return {
    provider: LOCAL_EMBEDDING_PROVIDER,
    model: LOCAL_EMBEDDING_MODEL,
    dimensions: LOCAL_EMBEDDING_DIMENSIONS,
    requestedProvider: "local",
    fallback: false,
    reason: null,
    hybrid: true,
  };
}

export function isDurableConversationFact(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return false;
  return (
    /\b(?:remember|from now on|always|never|do not|don't|call me)\b/i.test(
      text,
    ) ||
    /\bmy name is\b/i.test(text) ||
    /\bi(?:'m| am)\b/i.test(text) ||
    /\bi (?:prefer|like|use|work|live|need|want)\b/i.test(text) ||
    /\bmy\b.{0,40}\b(?:is|are|prefer|preferred)\b/i.test(text)
  );
}

export function boundedMemoryExcerpt(value, maximum) {
  const text = String(value || "").trim();
  if (text.length <= maximum) return text;
  return `${text.slice(0, Math.max(1, maximum - 3)).trimEnd()}...`;
}

export function truncateToBudget(value, maximum) {
  const text = String(value || "").trim();
  if (text.length <= maximum) return text;
  return `${text.slice(0, Math.max(1, maximum - 3)).trimEnd()}...`;
}

export function roundScore(value) {
  return Math.round(value * 10_000) / 10_000;
}
