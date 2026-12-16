import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { runModelToolLoop } from "./runtime.mjs";

const stdioTransport = process.env.TANDEM_WORKER_TRANSPORT === "stdio";
const MAX_PROTOCOL_LINE_BYTES = 2 * 1024 * 1024;
/** @type {Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>} */
const pendingTools = new Map();
/** @type {Map<string, { resolve: (value: TandemProviderResponse) => void; reject: (error: unknown) => void }>} */
const pendingModels = new Map();
const abortController = new AbortController();
let started = false;

if (stdioTransport) {
  const lines = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  lines.on("line", (line) => {
    if (Buffer.byteLength(line) > MAX_PROTOCOL_LINE_BYTES) {
      finishWithError(new Error("The parent exceeded the worker protocol limit."));
      abortController.abort(new Error("The worker protocol was invalid."));
      return;
    }
    try {
      handleWorkerMessage(JSON.parse(line));
    } catch {
      finishWithError(new Error("The parent sent malformed worker JSON."));
      abortController.abort(new Error("The worker protocol was invalid."));
    }
  });
  lines.on("close", () => {
    cancelPendingWork("The parent closed the specialist transport.");
    abortController.abort(new Error("The parent closed the specialist transport."));
    process.exit(0);
  });
} else {
  process.on("message", handleWorkerMessage);
  process.on("disconnect", () => {
    cancelPendingWork("The parent disconnected the specialist.");
    abortController.abort(new Error("The parent disconnected the specialist."));
    process.exit(0);
  });
}

function handleWorkerMessage(rawMessage) {
  const message = parseWorkerMessage(rawMessage);
  if (!message) return;

  if (message.type === "start") {
    if (started) {
      finishWithError(new Error("The specialist worker was started twice."));
      return;
    }
    started = true;
    void runSpecialist(message);
    return;
  }

  if (message.type === "tool_response") {
    settlePendingResponse(pendingTools, message, "tool");
    return;
  }

  if (message.type === "model_response") {
    settlePendingResponse(pendingModels, message, "model");
    return;
  }

  if (message.type === "abort") {
    cancelPendingWork("The parent cancelled the specialist.");
    abortController.abort(new Error("The parent cancelled the specialist."));
    return;
  }

  if (message.type === "shutdown") {
    cancelPendingWork("The parent shut down the specialist.");
    abortController.abort(new Error("The parent shut down the specialist."));
    process.exit(0);
  }
}

/**
 * @param {TandemWorkerIpcMessage} startMessage
 * @returns {Promise<void>}
 */
async function runSpecialist(startMessage) {
  const role = cleanIdentifier(startMessage.role);
  const messages = startMessage.messages;
  const toolNames = startMessage.toolNames;
  const model = startMessage.model;
  const modelProvider =
    model && typeof model === "object" ? cleanText(model.provider) : "";
  const modelLabel =
    model && typeof model === "object"
      ? cleanText(model.providerLabel) || modelProvider
      : "";
  const modelName =
    model && typeof model === "object" ? cleanText(model.model) : "";

  if (
    !role ||
    !Array.isArray(messages) ||
    !Array.isArray(toolNames) ||
    !modelProvider ||
    !modelName
  ) {
    finishWithError(new Error("The specialist start message is invalid."));
    return;
  }

  // This fault switch is intentionally limited to the child environment so
  // integration tests can prove crash recovery without affecting production.
  if (
    process.env.TANDEM_WORKER_FAULT_ROLE === role &&
    process.env.NODE_ENV === "test"
  ) {
    setTimeout(() => process.exit(17), 35);
    return;
  }

  try {
    const locallyAllowedToolNames = toolNames.filter((name) => typeof name === "string");
    if (
      process.env.NODE_ENV === "test" &&
      process.env.TANDEM_WORKER_TOOL_POLICY_FAULT_ROLE === role &&
      !locallyAllowedToolNames.includes("repository_propose")
    ) {
      // The compromised-worker test verifies that the parent process enforces
      // the same role policy independently of the child.
      locallyAllowedToolNames.push("repository_propose");
    }
    const result = await runModelToolLoop({
      config: {
        mode: "live",
        configured: true,
        provider: modelProvider,
        providerLabel: modelLabel,
        model: modelName,
      },
      messages,
      allowedToolNames: locallyAllowedToolNames,
      signal: abortController.signal,
      timeoutMs: optionalPositiveInteger(startMessage.timeoutMs),
      maxModelRounds: optionalPositiveInteger(startMessage.maxModelRounds),
      maxToolCalls: optionalPositiveInteger(startMessage.maxToolCalls),
      requestCompletion: requestModelCompletion,
      onUsage: (usage) => send({ type: "usage", usage }),
      executeToolCall: async ({ call, parsedArguments, sequence }) => {
        const requestId = randomUUID();
        const response = new Promise((resolve, reject) => {
          pendingTools.set(requestId, { resolve, reject });
        });
        send({
          type: "tool_request",
          requestId,
          sequence,
          call,
          parsedArguments,
        });
        return response;
      },
    });

    send({
      type: "result",
      content: result.content,
      finishReason: result.finishReason,
      toolCallCount: result.toolCallCount,
      usage: result.usage,
    });
  } catch (error) {
    if (abortController.signal.aborted) {
      send({
        type: "cancelled",
        error: "The specialist was cancelled.",
      });
      return;
    }
    finishWithError(error);
  }
}

/**
 * @param {{ messages: TandemChatMessage[]; signal?: AbortSignal | null }} input
 * @returns {Promise<TandemProviderResponse>}
 */
function requestModelCompletion({ messages, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError("The model request was interrupted."));
      return;
    }

    const requestId = randomUUID();
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (!pendingModels.delete(requestId)) return;
      cleanup();
      send({ type: "model_cancel", requestId });
      reject(abortError("The model request was interrupted."));
    };

    pendingModels.set(requestId, {
      resolve: (value) => {
        cleanup();
        resolve(value);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    send({
      type: "model_request",
      requestId,
      messages,
    });
  });
}

/**
 * @param {Map<string, { resolve: (value: any) => void; reject: (error: unknown) => void }>} pending
 * @param {TandemWorkerIpcMessage} message
 * @param {"tool" | "model"} kind
 */
function settlePendingResponse(pending, message, kind) {
  const requestId =
    typeof message.requestId === "string" ? message.requestId : "";
  const request = pending.get(requestId);
  if (!request) return;
  pending.delete(requestId);
  if (message.error) {
    request.reject(
      new Error(
        String(message.error).slice(
          0,
          kind === "model" ? 8_000 : 8_000,
        ),
      ),
    );
    return;
  }
  request.resolve(kind === "model" ? message.response : message.result);
}

/** @param {string} reason */
function cancelPendingWork(reason) {
  for (const pending of pendingModels.values()) {
    pending.reject(abortError(reason));
  }
  pendingModels.clear();
  for (const pending of pendingTools.values()) {
    pending.reject(abortError(reason));
  }
  pendingTools.clear();
}

function finishWithError(error) {
  send({
    type: "error",
    error:
      error instanceof Error
        ? error.message.slice(0, 8_000)
        : "The specialist failed.",
  });
}

/**
 * @param {TandemWorkerIpcMessage} message
 * @param {((error: Error | null) => void) | null} [callback]
 */
function send(message, callback) {
  if (stdioTransport) {
    try {
      const line = `${JSON.stringify(message)}\n`;
      if (Buffer.byteLength(line) > MAX_PROTOCOL_LINE_BYTES) {
        callback?.(new Error("The worker message exceeds the protocol limit."));
        return;
      }
      process.stdout.write(line, () => callback?.(null));
    } catch {
      callback?.(new Error("The worker stdout transport is closed."));
    }
    return;
  }
  if (typeof process.send !== "function" || !process.connected) {
    callback?.(null);
    return;
  }
  try {
    if (typeof callback === "function") {
      process.send(message, callback);
    } else {
      process.send(message);
    }
  } catch {
    callback?.(null);
  }
}

/** @param {unknown} value */
function cleanIdentifier(value) {
  if (typeof value !== "string") return "";
  const cleaned = value.trim();
  return /^[a-z][a-z0-9_-]{1,79}$/.test(cleaned) ? cleaned : "";
}

/** @param {unknown} value */
function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** @param {string} message */
function abortError(message) {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

send({ type: "ready", pid: process.pid });

/**
 * @param {unknown} value
 * @returns {TandemWorkerIpcMessage | null}
 */
function parseWorkerMessage(value) {
  if (!value || typeof value !== "object" || !("type" in value)) return null;
  const candidate = /** @type {{ type?: unknown }} */ (value);
  return typeof candidate.type === "string"
    ? /** @type {TandemWorkerIpcMessage} */ (value)
    : null;
}

/**
 * @param {unknown} value
 * @returns {number | undefined}
 */
function optionalPositiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}
