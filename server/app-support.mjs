import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import express from "express";
import { ApiError, WorkspaceStore } from "./database.mjs";
import {
  parseAttachments,
  persistedAttachmentMetadata,
} from "./attachment-parser.mjs";
import { createAndRunPlanner } from "./planner.mjs";
import {
  downgradeWorkspaceProvider,
  getWorkspaceProviderState,
  resolveEffectiveProviderConfig,
  rollbackWorkspaceProvider,
} from "./provider-state.mjs";
import {
  clearAuthCookies,
  createSessionExpiry,
  createSessionTokens,
  hashPassword,
  hashToken,
  loginMfaSchema,
  loginSchema,
  mfaCodeSchema,
  readSessionToken,
  reauthenticationSchema,
  registerSchema,
  requestMetadata,
  requireCsrf,
  requireOwner,
  requireRecentReauthentication,
  requireSession,
  requireWorkspaceAccess,
  setAuthCookies,
  setNoStore,
  verifyPassword,
  workspaceCreateSchema,
} from "./auth.mjs";
import {
  assertMfaConfiguration,
  buildTotpUri,
  createRecoveryCodes,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  hashRecoveryCode,
  isRecoveryCode,
  verifyTotpCode,
} from "./mfa.mjs";
import { openApiDocument } from "./openapi.mjs";
import {
  ModelProviderError,
  publicRuntimeMetadata,
  resolveProviderConfig,
} from "./provider.mjs";
import { RepositoryManager } from "./repository-manager.mjs";
import { createSemanticSearchService } from "./semantic-search.mjs";
import {
  demoChatStream,
  liveChatStream,
  workflowRunStream,
} from "./runtime.mjs";
import {
  multiAgentChatStream,
  multiAgentDagChatStream,
  resumeDurableAgentWorkflow,
} from "./multi-agent-orchestrator.mjs";
import { writeSseEvent } from "./sse.mjs";
import {
  createStructuredLogger,
  FixedWindowRateLimiter,
  MetricsRegistry,
} from "./security.mjs";
import {
  chatSchema,
  agentWorkflowCancelSchema,
  agentWorkflowResumeSchema,
  conversationCreateSchema,
  conversationListQuerySchema,
  conversationMessagesQuerySchema,
  conversationUpdateSchema,
  deadLetterListQuerySchema,
  externalMetricAggregateQuerySchema,
  externalMetricListQuerySchema,
  externalMetricSnapshotSchema,
  knowledgeIngestSchema,
  listQuerySchema,
  parseRequest,
  plannerRunCreateSchema,
  plannerRunListQuerySchema,
  providerDowngradeSchema,
  providerRollbackSchema,
  proposalApprovalSchema,
  repositoryProposalSchema,
  workflowEventQuerySchema,
  workflowRunSchema,
  workerRegistrationSchema,
  workspaceSaveSchema,
} from "./validation.mjs";
import { createWorkerApiRouter } from "./worker-api.mjs";

export const publicApiPaths = [
  "/health",
  "/health/live",
  "/health/ready",
  "/openapi.json",
  "/auth/register",
  "/auth/login",
  "/auth/login/mfa",
];

export const requestIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,119}$/;

export const memberCreateSchema = {
  safeParse(value) {
    const email =
      value && typeof value.email === "string"
        ? value.email.trim().toLowerCase()
        : "";
    const role = value?.role === "owner" ? "owner" : "viewer";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return {
        success: false,
        error: {
          issues: [{ path: ["email"], message: "A valid email is required." }],
        },
      };
    }
    return { success: true, data: { email, role } };
  },
};

export function requestContext({ env, logger, metrics }) {
  return (req, res, next) => {
    const supplied = String(req.get("x-request-id") || "");
    req.requestId = requestIdPattern.test(supplied) ? supplied : randomUUID();
    res.setHeader("X-Request-Id", req.requestId);
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      metrics.observeRequest({
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs,
      });
      if (env.TANDEM_LOG_REQUESTS === "1") {
        logger.info("http.request", {
          requestId: req.requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Math.round(durationMs),
          userId: req.auth?.user?.id || null,
        });
      }
    });
    next();
  };
}

export function securityHeaders({ env }) {
  return (req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), payment=()",
    );
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
        "form-action 'self'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "style-src 'self' 'unsafe-inline'",
        "script-src 'self'",
        "connect-src 'self'",
      ].join("; "),
    );
    if (env.NODE_ENV === "production") {
      res.setHeader(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains",
      );
    }
    next();
  };
}

export function corsPolicy({ env }) {
  const allowed = new Set(
    [
      ...adminOrigins(env),
      ...(env.NODE_ENV === "production"
        ? []
        : ["http://localhost:5173", "http://127.0.0.1:5173"]),
    ].map((origin) => origin.toLowerCase()),
  );
  return (req, res, next) => {
    const origin = String(req.get("origin") || "");
    if (!origin) {
      next();
      return;
    }
    const expectedHost = String(
      req.get("x-forwarded-host") || req.get("host") || "",
    ).toLowerCase();
    let sameOrigin = false;
    try {
      sameOrigin = new URL(origin).host.toLowerCase() === expectedHost;
    } catch {
      // A malformed Origin header is treated as cross-origin and rejected below.
      sameOrigin = false;
    }
    if (!sameOrigin && !allowed.has(origin.toLowerCase())) {
      next(new ApiError(403, "The request origin is not allowed."));
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
    if (req.method === "OPTIONS") {
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, X-CSRF-Token, X-Workspace-Id, X-Request-Id",
      );
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      );
      res.status(204).end();
      return;
    }
    next();
  };
}

export function requireWorkspace(req, _res, next) {
  if (!req.workspaceAccess) {
    next(
      new ApiError(
        400,
        "The X-Workspace-Id header must identify a workspace available to this user.",
      ),
    );
    return;
  }
  next();
}

export function issueSession(workspaceStore, user, req, res, env, identity = {}) {
  const tokens = createSessionTokens();
  const expiry = createSessionExpiry(env);
  const session = workspaceStore.createSession({
    userId: user.id,
    sessionHash: hashToken(tokens.sessionToken),
    csrfHash: hashToken(tokens.csrfToken),
    expiresAt: expiry,
    mfaVerifiedAt: identity.mfaVerifiedAt,
    reauthenticatedAt: identity.reauthenticatedAt,
    ...requestMetadata(req),
  });
  setAuthCookies(res, tokens, expiry, env);
  return session;
}

export function publicSession(session) {
  return {
    expiresAt: session.expiresAt,
    createdAt: session.createdAt || null,
    mfaVerifiedAt: session.mfaVerifiedAt || null,
    reauthenticatedAt: session.reauthenticatedAt || null,
  };
}

export function publicMfaStatus(mfa) {
  return {
    enabled: Boolean(mfa?.enabledAt),
    enabledAt: mfa?.enabledAt || null,
    pending: Boolean(mfa?.pendingExpiresAt && !mfa?.enabledAt),
    pendingExpiresAt:
      !mfa?.enabledAt && mfa?.pendingExpiresAt ? mfa.pendingExpiresAt : null,
  };
}

export function verifyUserMfaCode(workspaceStore, userId, code, env) {
  const mfa = workspaceStore.getUserMfaTotp(userId);
  if (!mfa?.enabledAt) {
    return { ok: false, reason: "mfa_not_enabled" };
  }
  const normalized = String(code || "").trim();
  if (/^\d{6}$/.test(normalized)) {
    const secret = decryptTotpSecret(mfa.secretCiphertext, env);
    const verification = verifyTotpCode(secret, normalized);
    if (
      verification.valid &&
      workspaceStore.consumeMfaTotpStep(userId, verification.step)
    ) {
      return { ok: true, method: "totp" };
    }
    return { ok: false, reason: "invalid_or_reused_totp" };
  }
  if (isRecoveryCode(normalized)) {
    const consumed = workspaceStore.consumeMfaRecoveryCode(
      userId,
      hashRecoveryCode(userId, normalized),
    );
    return consumed
      ? { ok: true, method: "recovery" }
      : { ok: false, reason: "invalid_recovery_code" };
  }
  return { ok: false, reason: "invalid_code_format" };
}

export function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    createdAt: user.createdAt,
  };
}

export function prepareSse(res) {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
}

export function acquireStreamingAdmission(
  res,
  workspaceStore,
  env,
  scope,
  logger,
  metrics,
) {
  const capacityKey =
    scope === "chat"
      ? "TANDEM_ADMISSION_CHAT_CAPACITY"
      : "TANDEM_ADMISSION_WORKFLOW_CAPACITY";
  const capacity = clampInteger(
    env[capacityKey],
    1,
    10_000,
    scope === "chat" ? 64 : 16,
  );
  const ttlMs = clampInteger(
    env.TANDEM_ADMISSION_LEASE_MS,
    5_000,
    300_000,
    30_000,
  );
  const ownerId = `request:${randomUUID()}`;
  const startedAt = process.hrtime.bigint();
  let result;
  try {
    result = workspaceStore.acquireAdmissionLease({
      scope,
      ownerId,
      capacity,
      ttlMs,
    });
    metrics.observeAdmissionDecision(
      scope,
      result.acquired ? "accepted" : "rejected",
    );
  } finally {
    metrics.observeAdmissionAttempt({
      scope,
      durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
    });
  }
  if (!result.acquired) {
    const retryAfterSeconds = Math.max(1, result.retryAfterSeconds || 1);
    res.setHeader("Retry-After", String(retryAfterSeconds));
    throw new ApiError(
      429,
      "The server is at its active streaming capacity. Retry after the indicated delay.",
      {
        code: "admission_capacity_exhausted",
        scope,
        active: result.active,
        capacity: result.capacity,
        retryAfterSeconds,
      },
    );
  }

  let released = false;
  const renewalTimer = setInterval(
    () => {
      if (released) return;
      try {
        const renewed = workspaceStore.renewAdmissionLease(
          result.lease.id,
          ownerId,
          ttlMs,
        );
        if (!renewed) {
          clearInterval(renewalTimer);
          logger.error("admission.renew_failed", {
            scope,
            leaseId: result.lease.id,
            reason: "lease_missing_or_expired",
          });
        }
      } catch (error) {
        clearInterval(renewalTimer);
        logger.error("admission.renew_failed", {
          scope,
          leaseId: result.lease.id,
          error: errorMessage(error),
        });
      }
    },
    Math.max(1_000, Math.floor(ttlMs / 3)),
  );
  renewalTimer.unref?.();

  return {
    lease: result.lease,
    release() {
      if (released) return;
      released = true;
      clearInterval(renewalTimer);
      try {
        workspaceStore.releaseAdmissionLease(result.lease.id, ownerId);
      } catch (error) {
        logger.error("admission.release_failed", {
          scope,
          leaseId: result.lease.id,
          error: errorMessage(error),
        });
      }
    },
  };
}

export function bindDisconnect(req, res, controller) {
  const abort = () => {
    if (!res.writableEnded && !controller.signal.aborted) controller.abort();
  };
  req.on("aborted", abort);
  res.on("close", abort);
}

export function registerActiveRun(activeRuns, runId, details) {
  activeRuns.set(runId, { ...details, startedAt: Date.now() });
}

export function createWorkerRegistry() {
  const children = new Set();
  return {
    add(child) {
      if (child) children.add(child);
    },
    delete(child) {
      children.delete(child);
    },
    async terminateAll() {
      const pending = [...children];
      children.clear();
      await Promise.all(pending.map((child) => terminateChild(child, 1_000)));
    },
  };
}

export async function terminateChild(child, timeoutMs) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill();
  } catch {
    // The child may have exited between the preflight check and kill().
    return;
  }
  await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

export async function waitForActiveRuns(activeRuns, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (activeRuns.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(() => resolve(undefined), 25));
  }
}

export function recordUsage(workspaceStore, workspaceId, userId, usage) {
  if (!usage || typeof usage !== "object") return;
  const inputTokens = tokenCount(usage.inputTokens ?? usage.prompt_tokens);
  const outputTokens = tokenCount(
    usage.outputTokens ?? usage.completion_tokens,
  );
  const totalTokens = tokenCount(
    usage.totalTokens ?? usage.total_tokens,
    inputTokens + outputTokens,
  );
  if (!inputTokens && !outputTokens && !totalTokens) return;
  workspaceStore.recordUsageEvent({
    workspaceId,
    userId,
    provider: String(usage.provider || "unknown").slice(0, 80),
    model: String(usage.model || "unknown").slice(0, 160),
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostMicros: tokenCount(usage.estimatedCostMicros),
  });
}

export function conversationTitle(message, attachments = []) {
  const normalized = String(message || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    const firstAttachment = String(
      attachments.find((attachment) => attachment?.name)?.name ||
        "Attachment analysis",
    );
    return firstAttachment.length > 72
      ? `${firstAttachment.slice(0, 69)}...`
      : firstAttachment;
  }
  return normalized.length > 72 ? `${normalized.slice(0, 69)}...` : normalized;
}

export function conversationAttachmentMetadata(attachments) {
  return persistedAttachmentMetadata(attachments);
}

export function persistAssistantConversationMessage({
  workspaceStore,
  workspaceId,
  conversationId,
  run,
  usage,
  error,
  logger,
}) {
  const cancelled =
    run?.status === "cancelled" ||
    error?.name === "AbortError" ||
    error?.code === "ABORT_ERR";
  const status = cancelled
    ? "cancelled"
    : run?.status === "completed"
      ? "complete"
      : "failed";
  const failed = status === "failed";
  const failureMessage = cancelled
    ? "The stream was cancelled before completion."
    : failed
      ? String(run?.error || error?.message || "The agent run failed.").slice(
          0,
          8_000,
        )
      : null;
  try {
    workspaceStore.appendConversationMessage(workspaceId, conversationId, {
      role: "assistant",
      content: String(run?.result || ""),
      status,
      agentRunId: run?.id || null,
      inputTokens: usage?.inputTokens || 0,
      outputTokens: usage?.outputTokens || 0,
      error: failureMessage,
    });
  } catch (persistenceError) {
    logger.error("conversation.assistant_persistence_failed", {
      workspaceId,
      conversationId,
      agentRunId: run?.id || null,
      status,
      error:
        persistenceError instanceof Error
          ? persistenceError.message
          : String(persistenceError),
    });
  }
}

export function tokenCount(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(number));
}

export function repositoryForRequest(repositoryManager, workspaceId) {
  const repository = repositoryManager.getForWorkspace(workspaceId);
  if (!repository) throw new ApiError(404, "Workspace repository not found.");
  return repository;
}

export function applyQuotaHeaders(res, quota) {
  res.setHeader("X-Repository-File-Limit", String(quota.maxFiles));
  res.setHeader("X-Repository-Byte-Limit", String(quota.maxBytes));
  res.setHeader("X-Repository-File-Count", String(quota.fileCount));
  res.setHeader("X-Repository-Bytes", String(quota.totalBytes));
}

export function handleStreamingError(req, res, metrics, error, next) {
  const aborted = error?.name === "AbortError";
  if (!aborted && isProviderError(error)) {
    metrics.observeProviderError();
  }
  if (res.headersSent) {
    if (!aborted && !res.writableEnded) {
      res.tandemSseLifecycle?.markOutcome("failed");
      const wroteError = writeSseEvent(res, "error", {
        code: "stream_failed",
        message: errorMessage(error),
        requestId: req.requestId,
      });
      if (wroteError) {
        writeSseEvent(res, "done", {
          status: "failed",
          requestId: req.requestId,
        });
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } else if (!res.writableEnded) {
      res.tandemSseLifecycle?.markOutcome("cancelled");
      writeSseEvent(res, "done", {
        status: "cancelled",
        requestId: req.requestId,
      });
      if (!res.destroyed && !res.writableEnded) res.end();
    }
    return;
  }
  next(error);
}

export function isProviderError(error) {
  for (let current = error; current; current = current.cause) {
    if (current instanceof ModelProviderError) return true;
  }
  return false;
}

export function errorHandler({ logger, metrics }) {
  return (error, req, res, _next) => {
    const status = normalizeStatus(error);
    if (status >= 500) {
      logger.error("http.error", {
        requestId: req.requestId,
        method: req.method,
        path: req.path,
        error: errorMessage(error),
      });
      if (
        String(error?.message || "")
          .toLowerCase()
          .includes("database")
      ) {
        metrics.observeDatabaseError();
      }
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    const details =
      error?.details &&
      typeof error.details === "object" &&
      !Array.isArray(error.details)
        ? /** @type {Record<string, unknown>} */ (error.details)
        : null;
    const retryAfterSeconds = Number(details?.retryAfterSeconds);
    if (
      status === 429 &&
      Number.isFinite(retryAfterSeconds) &&
      retryAfterSeconds > 0
    ) {
      res.setHeader(
        "Retry-After",
        String(Math.max(1, Math.ceil(retryAfterSeconds))),
      );
    }
    res.status(status).json({
      error: {
        code: errorCode(status, error),
        message:
          status >= 500
            ? "An internal server error occurred."
            : errorMessage(error),
        ...(details !== undefined ? { details } : {}),
      },
      requestId: req.requestId,
    });
  };
}

export function normalizeStatus(error) {
  if (error instanceof ApiError && Number.isInteger(error.status)) {
    return Math.max(400, Math.min(599, error.status));
  }
  if (Number.isInteger(error?.status)) {
    return Math.max(400, Math.min(599, error.status));
  }
  if (error?.type === "entity.too.large") return 413;
  if (error instanceof SyntaxError && "body" in error) return 400;
  return 500;
}

export function errorCode(status, error) {
  const explicitCode =
    typeof error?.code === "string" && error.code.trim()
      ? error.code.trim()
      : typeof error?.details?.code === "string" && error.details.code.trim()
        ? error.details.code.trim()
        : "";
  if (/^[a-z][a-z0-9_]{2,79}$/i.test(explicitCode)) return explicitCode;
  if (status === 413) return "payload_too_large";
  if (status === 415) return "unsupported_media_type";
  if (error instanceof ApiError) {
    if (status === 400) return "invalid_request";
    if (status === 401) return "unauthorized";
    if (status === 403) return "forbidden";
    if (status === 404) return "not_found";
    if (status === 409) return "conflict";
    if (status === 410) return "expired";
    if (status === 429) return "rate_limited";
    if (status === 507) return "quota_exceeded";
  }
  return status >= 500 ? "internal_error" : "request_failed";
}

export function errorMessage(error) {
  return error instanceof Error && error.message
    ? error.message.slice(0, 1_000)
    : "The request failed.";
}

export function adminEmails(env) {
  return String(env.TANDEM_ADMIN_EMAILS || env.TANDEM_OPERATOR_EMAILS || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

export function adminOrigins(env) {
  return String(env.TANDEM_ALLOWED_ORIGINS || env.TANDEM_CORS_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export function housekeepingOptions(env) {
  return {
    workflowRetentionDays: env.TANDEM_WORKFLOW_RETENTION_DAYS,
    agentRetentionDays: env.TANDEM_AGENT_RETENTION_DAYS,
    knowledgeRetentionDays: env.TANDEM_KNOWLEDGE_RETENTION_DAYS,
    proposalRetentionDays: env.TANDEM_PROPOSAL_RETENTION_DAYS,
    auditRetentionDays: env.TANDEM_AUDIT_RETENTION_DAYS,
    usageRetentionDays: env.TANDEM_USAGE_RETENTION_DAYS,
  };
}

export function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

export function normalizeBodyLimit(value, fallback) {
  const parse = (candidate) => {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return Math.trunc(candidate);
    }
    const match = /^(\d+(?:\.\d+)?)\s*(kb|mb|gb)?$/i.exec(
      String(candidate || "").trim(),
    );
    if (!match) return null;
    const unit = match[2]?.toLowerCase();
    const multiplier =
      unit === "gb"
        ? 1024 ** 3
        : unit === "mb"
          ? 1024 ** 2
          : unit === "kb"
            ? 1024
            : 1;
    return Math.trunc(Number(match[1]) * multiplier);
  };
  const configured = parse(value);
  const bytes =
    configured && configured > 0 ? configured : parse(fallback) || 16 * 1024 ** 2;
  return Math.min(32 * 1024 ** 2, Math.max(1024 ** 2, bytes));
}

export function externalCollectorId(userId) {
  return `external-user:${hashToken(String(userId)).slice(0, 48)}`;
}

export function publicRateLimitKey(req) {
  return `public:${req.ip || req.socket?.remoteAddress || "unknown"}`;
}

export function isPublicRequestPath(pathname) {
  const normalized = String(pathname || "")
    .replace(/^\/api\/v1(?=\/|$)/, "")
    .replace(/^\/api(?=\/|$)/, "");
  return publicApiPaths.some(
    (candidate) =>
      normalized === candidate ||
      (candidate.endsWith("/*") &&
        normalized.startsWith(candidate.slice(0, -1))),
  );
}
