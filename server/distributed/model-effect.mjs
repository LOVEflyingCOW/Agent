import { createHash, randomUUID } from "node:crypto";
import {
  publicRuntimeMetadata,
  requestChatCompletion,
} from "../provider.mjs";

export function modelEffectOperationKey(workflowId, taskId) {
  return `model:${requiredText(workflowId, "workflowId", 120)}:${requiredText(
    taskId,
    "taskId",
    120,
  )}`;
}

export function modelEffectRequestHash(provider, messages) {
  return createHash("sha256")
    .update(
      stableJson({
        endpoint: provider?.endpoint || "",
        model: provider?.model || "",
        messages,
      }),
    )
    .digest("hex");
}

export async function executeModelEffect({
  store,
  workspaceId,
  workflowId,
  taskId,
  provider,
  messages,
  signal,
  leaseMs = undefined,
  fetchImpl = fetch,
}) {
  if (!store?.claimEffect || !store?.completeEffect || !store?.failEffect) {
    throw new Error("The model effect requires a durable workflow store.");
  }
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  const operationKey = modelEffectOperationKey(workflowId, taskId);
  const requestHash = modelEffectRequestHash(provider, messages);
  const ownerToken = randomUUID();
  const claim = await store.claimEffect({
    workspaceId: normalizedWorkspaceId,
    operationKey,
    operationType: "model.chat",
    requestHash,
    ownerToken,
    leaseMs: clampInteger(
      leaseMs ?? process.env.TANDEM_MODEL_EFFECT_LEASE_MS,
      100,
      900_000,
      90_000,
    ),
  });
  if (!claim.owner) {
    if (claim.record?.status === "succeeded") {
      return {
        response: claim.record.result,
        replayed: true,
        effect: publicEffect(claim.record),
      };
    }
    throw effectInFlightError(claim.record);
  }

  try {
    const completion = await requestChatCompletion({
      config: provider,
      messages,
      signal,
      idempotencyKey: operationKey,
      fetchImpl,
    });
    const response = {
      provider: publicRuntimeMetadata(provider),
      message: completion.message,
      usage: completion.usage || null,
      finishReason: completion.finishReason || null,
    };
    const completed = await store.completeEffect({
      workspaceId: normalizedWorkspaceId,
      operationKey,
      ownerToken,
      result: response,
    });
    return {
      response: completed.result,
      replayed: false,
      effect: publicEffect(completed),
    };
  } catch (error) {
    await store
      .failEffect({
        workspaceId: normalizedWorkspaceId,
        operationKey,
        ownerToken,
        error: errorMessage(error),
      })
      .catch((failure) => {
        if (error && typeof error === "object") {
          Reflect.set(error, "effectFailure", errorMessage(failure));
        }
      });
    throw error;
  }
}

export class ModelEffectInFlightError extends Error {
  constructor(message, record) {
    super(message);
    this.name = "ModelEffectInFlightError";
    this.status = 409;
    this.retryAfterSeconds = 1;
    this.details = publicEffect(record);
  }
}

function effectInFlightError(record) {
  return new ModelEffectInFlightError(
    "The model effect is already in flight for this task.",
    record,
  );
}

function publicEffect(record) {
  if (!record) return null;
  return {
    operationKey: record.operationKey,
    operationType: record.operationType,
    status: record.status,
    attemptCount: record.attemptCount,
    error: record.error || null,
    updatedAt: record.updatedAt,
    completedAt: record.completedAt,
  };
}

function stableJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function requiredText(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required.`);
  }
  const text = value.trim();
  if (text.length > maximum || text.includes("\0")) {
    throw new Error(`${field} is invalid.`);
  }
  return text;
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function errorMessage(error) {
  return error instanceof Error && error.message
    ? error.message
    : String(error || "The model effect failed.");
}
