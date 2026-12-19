import { writeSseEvent } from "../sse.mjs";
import { MAX_MODEL_TIMEOUT_MS, MAX_SPECIALIST_TIMEOUT_MS, MAX_TOOL_RESULT_CHARS, ROLE_MODEL_ENV, WORKER_ENV_ALLOWLIST } from "./shared.mjs";

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string>}
 */
export function workerEnvironment(env = {}) {
  /** @type {Record<string, string>} */
  const childEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      WORKER_ENV_ALLOWLIST.has(key.toLowerCase()) &&
      typeof value === "string"
    ) {
      childEnv[key] = value;
    }
  }
  return childEnv;
}

export function resolveRoleModel(role, runtime, env) {
  const configured = runtime.roleModels?.[role] || env[ROLE_MODEL_ENV[role]];
  const value = typeof configured === "string" ? configured.trim() : "";
  return (value || runtime.providerConfig?.model || "unknown-model").slice(
    0,
    160,
  );
}

export function specialistInputSummary(messages) {
  return truncate(
    messages
      .map((message) =>
        typeof message.content === "string"
          ? `${message.role}: ${message.content}`
          : `${message.role}: [multimodal content]`,
      )
      .join("\n\n"),
    120_000,
  );
}

export function normalizeKnowledge(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 6)
    .filter(
      (result) =>
        result &&
        typeof result.name === "string" &&
        typeof result.snippet === "string",
    )
    .map((result) => ({
      name: result.name.slice(0, 240),
      snippet: result.snippet.slice(0, 1_200),
      chunkIndex: Number.isInteger(result.chunkIndex) ? result.chunkIndex : 0,
    }));
}

export function boundedToolResult(result) {
  const serialized = JSON.stringify(result);
  if (serialized.length <= MAX_TOOL_RESULT_CHARS) return result;
  return {
    error:
      "The repository tool result was too large to return to the specialist.",
    truncated: true,
  };
}

export function truncate(value, maximum) {
  const text = String(value ?? "");
  if (text.length <= maximum) return text;
  return `${text.slice(0, maximum)}\n\n[truncated ${text.length - maximum} characters]`;
}

export function safeCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(10_000, Math.trunc(number));
}

export function clampInteger(value, minimum, maximum, fallback) {
  const configured = Number(value);
  return Number.isInteger(configured)
    ? Math.min(maximum, Math.max(minimum, configured))
    : fallback;
}

export function clampWorkerTimeout(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(MAX_SPECIALIST_TIMEOUT_MS, Math.max(100, Math.trunc(number)));
}

export function clampModelTimeout(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(MAX_MODEL_TIMEOUT_MS, Math.max(100, Math.trunc(number)));
}

export function chunkText(text, size) {
  const chunks = [];
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size));
  }
  return chunks;
}

export function send(res, event, data) {
  return Boolean(res) && writeSseEvent(res, event, data);
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
export function waitForExit(child, timeoutMs) {
  if (hasExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once("exit", finish);
    if (hasExited(child)) finish();
  });
}

export function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

export function abortError() {
  const error = new Error("The multi-agent run was cancelled.");
  error.name = "AbortError";
  return error;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isAbortError(error) {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * @param {unknown} value
 * @returns {TandemWorkerIpcMessage | null}
 */
export function parseWorkerIpcMessage(value) {
  return value &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string"
    ? /** @type {TandemWorkerIpcMessage} */ (value)
    : null;
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : "Unknown specialist failure.";
}

export function logBestEffortFailure(runtime, event, fields, error) {
  if (isAbortError(error)) return;
  runtime?.logger?.warn?.(event, {
    requestId: runtime?.requestId,
    ...fields,
    error: errorMessage(error),
  });
}
