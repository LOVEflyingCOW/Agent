import { createHash, randomUUID } from "node:crypto";
import express from "express";
import {
  publicRuntimeMetadata,
  resolveProviderConfig,
} from "../provider.mjs";
import { resolveSseMaxBufferedBytes } from "../sse.mjs";
import {
  agentWorkflowCancelSchema,
  agentWorkflowResumeSchema,
  distributedWorkflowCreateSchema,
  parseRequest,
  workerClaimSchema,
  workerCompletionSchema,
  workerFailureSchema,
  workerLeaseSchema,
} from "../validation.mjs";
import { executeModelEffect } from "./model-effect.mjs";

export function createDistributedHttpApp(options) {
  const {
    store,
    eventHub,
    metrics,
    publicToken = "",
    internalToken = "",
    metricsToken = "",
    allowAnonymous = false,
    defaultWorkspaceId = "",
    workspaceTokens = {},
    maxStreams = 1_000,
    maxEventBatch = 2_000,
    rateLimits = {},
    rateLimitDisabled = false,
    maxSseBufferedBytes = resolveSseMaxBufferedBytes(),
    providerConfig = null,
    logger = console,
  } = options || {};
  if (!store) throw new Error("The distributed HTTP app requires a store.");
  if (!eventHub) throw new Error("The distributed HTTP app requires an event hub.");

  const app = express();
  const publicWorkspaceTokens = normalizeWorkspaceTokens(workspaceTokens);
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb", strict: true }));
  app.use((request, response, next) => {
    request.requestId = requestId(request);
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Request-Id", request.requestId);
    next();
  });

  app.get("/healthz", asyncRoute(async (_request, response) => {
    response.json({ status: "ok", service: "tandem-api" });
  }));
  app.get("/livez", (_request, response) => {
    response.json({ status: "live", service: "tandem-api" });
  });
  app.get("/readyz", asyncRoute(async (_request, response) => {
    const health = await store.health();
    response.status(health.ok ? 200 : 503).json({
      status: health.ok ? "ready" : "not-ready",
      store: health.store,
      schemaVersion: health.schemaVersion,
    });
  }));
  app.get("/metrics", requireMetricsToken(metricsToken), (_request, response) => {
    response
      .type("text/plain; version=0.0.4; charset=utf-8")
      .send(metrics?.render?.() || "");
  });

  app.use(
    "/api",
    createPublicAuth({
      token: publicToken,
      workspaceTokens: publicWorkspaceTokens,
      allowAnonymous,
      store,
      boundWorkspaceId: defaultWorkspaceId,
      skipPrefixes: /** @type {string[]} */ (["/worker"]),
    }),
  );
  app.use(
    "/api",
    createRateLimitMiddleware({
      store,
      defaultWorkspaceId,
      rateLimits,
      disabled: rateLimitDisabled,
    }),
  );
  app.use("/api/worker", createWorkerAuth({ store }));

  app.post(
    "/api/workflows",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const graph = parseRequest(
        distributedWorkflowCreateSchema,
        request.body ?? {},
      );
      const requestHash = hashCanonicalJson(graph);
      const operationKey = headerText(request, "idempotency-key", 240);
      if (operationKey) {
        const claim = await store.claimIdempotencyKey({
          workspaceId,
          operationKey,
          operationType: "workflow.create",
          requestHash,
        });
        if (!claim.owner) {
          if (claim.record?.status === "completed") {
            response.status(200).json({
              replayed: true,
              workflow: claim.record.result,
            });
            return;
          }
          throw httpError(
            409,
            "A workflow with this idempotency key is already being created.",
          );
        }
        try {
          const workflow = await store.createWorkflow(workspaceId, {
            ...graph,
            traceId: requestId(request),
          });
          await store.completeIdempotencyKey({
            workspaceId,
            operationKey,
            operationType: "workflow.create",
            requestHash,
            result: workflow,
          });
          response.status(202).json({ replayed: false, workflow });
        } catch (error) {
          await store.completeIdempotencyKey({
            workspaceId,
            operationKey,
            operationType: "workflow.create",
            requestHash,
            status: "failed",
            result: { error: errorMessage(error) },
          }).catch(() => {});
          throw error;
        }
        return;
      }
      const workflow = await store.createWorkflow(workspaceId, {
        ...graph,
        traceId: requestId(request),
      });
      response.status(202).json({ replayed: false, workflow });
    }),
  );

  app.get(
    "/api/workflows",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const workflows = await store.listWorkflows(
        workspaceId,
        integerQuery(request, "limit", 1, 100, 20),
      );
      response.json({ workflows });
    }),
  );

  app.get(
    "/api/workflows/:workflowId",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const workflow = await store.getWorkflow(
        workspaceId,
        request.params.workflowId,
      );
      if (!workflow) throw httpError(404, "Agent workflow not found.");
      response.json({ workflow });
    }),
  );

  app.get(
    "/api/workflows/:workflowId/events",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const events = await store.listEventsAfter(
        workspaceId,
        request.params.workflowId,
        integerQuery(request, "after", 0, Number.MAX_SAFE_INTEGER, 0),
        integerQuery(request, "limit", 1, maxEventBatch, 500),
      );
      response.json({ events });
    }),
  );

  app.get(
    "/api/workflows/:workflowId/stream",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const workflowId = requiredPath(request.params.workflowId);
      const after = integerQuery(
        request,
        "after",
        0,
        Number.MAX_SAFE_INTEGER,
        0,
      );
      const workflow = await store.getWorkflow(workspaceId, workflowId);
      if (!workflow) throw httpError(404, "Agent workflow not found.");
      const lease = await store.acquireStreamLease({
        workspaceId,
        ownerId: `${requestId(request)}:${process.pid}`,
        workflowId,
        maxStreams,
        ttlMs: 90_000,
      });
      response.status(200);
      response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      response.setHeader("Connection", "keep-alive");
      response.setHeader("X-Accel-Buffering", "no");
      response.flushHeaders?.();
      if (!writeSseFrame(response, "retry: 1000\n\n", maxSseBufferedBytes)) {
        await store.releaseStreamLease(workspaceId, lease.id);
        return;
      }

      const heartbeat = setInterval(() => {
        if (
          !writeSseFrame(
            response,
            ": heartbeat\n\n",
            maxSseBufferedBytes,
          )
        ) {
          close();
        }
      }, 15_000);
      heartbeat.unref?.();
      let unsubscribe = () => {};
      let closed = false;
      let leaseReleased = false;
      let gaugeActive = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        if (gaugeActive) {
          gaugeActive = false;
          metrics?.decrementGauge("tandem_sse_active_connections");
        }
        metrics?.increment("tandem_sse_connections_closed_total");
        if (!leaseReleased) {
          leaseReleased = true;
          void store.releaseStreamLease(workspaceId, lease.id).catch(() => {});
        }
      };
      request.once("aborted", close);
      response.once("close", close);
      metrics?.increment("tandem_sse_connections_total");
      metrics?.incrementGauge("tandem_sse_active_connections");
      gaugeActive = true;
      if (response.destroyed || response.writableEnded) {
        close();
        return;
      }

      unsubscribe = eventHub.subscribe({
        workspaceId,
        workflowId,
        after,
        onEvent: (event) => {
          if (response.writableEnded || response.destroyed) return false;
          if (response.writableLength > 1024 * 1024) return false;
          const deliveredAt = Date.now();
          const createdAt = Date.parse(event.createdAt);
          if (Number.isFinite(createdAt)) {
            metrics?.observe(
              "tandem_sse_event_age_ms",
              {},
              Math.max(0, deliveredAt - createdAt),
            );
          }
          return writeSseFrame(
            response,
            `id: ${event.sequence}\nevent: workflow_event\ndata: ${JSON.stringify(event)}\n\n`,
            maxSseBufferedBytes,
          );
        },
        onError: (error) => {
          logger.error?.("Workflow event stream failed", error);
          if (!response.writableEnded) response.end();
        },
        onClose: close,
      });
      if (closed) unsubscribe();
    }),
  );

  app.post(
    "/api/workflows/:workflowId/cancel",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const input = parseRequest(
        agentWorkflowCancelSchema,
        request.body ?? {},
      );
      const workflow = await store.cancelWorkflow(
        workspaceId,
        request.params.workflowId,
        input.reason || "Workflow cancelled by request.",
      );
      response.json({ workflow });
    }),
  );

  app.post(
    "/api/workflows/:workflowId/resume",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      parseRequest(agentWorkflowResumeSchema, request.body ?? {});
      const workflow = await store.resumeWorkflow(
        workspaceId,
        request.params.workflowId,
      );
      response.json({ workflow });
    }),
  );

  app.get(
    "/api/dead-letters",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const deadLetters = await store.listDeadLetters(
        workspaceId,
        integerQuery(request, "limit", 1, 500, 100),
      );
      response.json({ deadLetters });
    }),
  );

  app.get("/api/worker/me", (request, response) => {
    response.json({
      worker: publicWorker(request.worker),
      runtime: publicRuntimeMetadata(resolveProviderConfig()),
    });
  });

  app.post(
    "/api/worker/heartbeat",
    asyncRoute(async (request, response) => {
      const worker = await store.heartbeatWorker(
        request.worker.id,
        request.worker.workspaceId,
      );
      response.json({ worker: publicWorker(worker) });
    }),
  );

  app.post(
    "/api/worker/tasks/claim",
    asyncRoute(async (request, response) => {
      const input = parseRequest(workerClaimSchema, request.body ?? {});
      const claim = await store.claimReadyTask({
        workspaceId: request.worker.workspaceId,
        workflowId: input.workflowId,
        workerId: request.worker.id,
        roles: request.worker.roles,
        leaseSeconds: input.leaseSeconds || 30,
        traceId: requestId(request),
      });
      if (!claim) {
        response.status(204).end();
        return;
      }
      response.status(200).json(claim);
    }),
  );

  app.post(
    "/api/worker/attempts/:attemptId/heartbeat",
    asyncRoute(async (request, response) => {
      const input = parseRequest(workerLeaseSchema, request.body ?? {});
      const heartbeat = await store.heartbeatAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: input.workflowId,
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: input.leaseToken,
        leaseSeconds: input.leaseSeconds || 30,
      });
      response.json(heartbeat);
    }),
  );

  app.post(
    "/api/worker/attempts/:attemptId/complete",
    asyncRoute(async (request, response) => {
      const input = parseRequest(workerCompletionSchema, request.body ?? {});
      const complete = await store.completeAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: input.workflowId,
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: input.leaseToken,
        output: input.output,
        traceId: requestId(request),
      });
      response.json(complete);
    }),
  );

  app.post(
    "/api/worker/attempts/:attemptId/fail",
    asyncRoute(async (request, response) => {
      const input = parseRequest(workerFailureSchema, request.body ?? {});
      const failed = await store.failAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: input.workflowId,
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: input.leaseToken,
        error: input.error,
        cancelled: input.cancelled === true,
        traceId: requestId(request),
      });
      response.json(failed);
    }),
  );

  app.get(
    "/api/worker/workflows/:workflowId/events",
    asyncRoute(async (request, response) => {
      const events = await store.listEventsAfter(
        request.worker.workspaceId,
        request.params.workflowId,
        integerQuery(request, "after", 0, Number.MAX_SAFE_INTEGER, 0),
        integerQuery(request, "limit", 1, 2_000, 500),
      );
      response.json({ events });
    }),
  );

  app.post(
    "/internal/model/chat",
    createWorkerOrInternalAuth({ store, token: internalToken }),
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        headerText(request, "x-workspace-id", 120),
        "",
      );
      const workerId =
        request.worker?.id || requiredBody(request, "workerId");
      const workflowId = requiredBody(request, "workflowId");
      const attemptId = requiredBody(request, "attemptId");
      const leaseToken = requiredBody(request, "leaseToken");
      if (
        request.worker &&
        request.worker.workspaceId !== workspaceId
      ) {
        throw httpError(403, "The model request workspace does not match the worker.");
      }
      await store.heartbeatAttempt({
        workspaceId,
        workflowId,
        attemptId,
        workerId,
        leaseToken,
        leaseSeconds: integerBody(request, "leaseSeconds", 5, 900, 30),
      });
      const provider = resolveProviderConfig();
      const messages = normalizeMessages(request.body?.messages);
      const taskId = requiredBody(request, "taskId");
      const attempt = await store.getTaskAttempt(
        workspaceId,
        workflowId,
        attemptId,
      );
      if (!attempt || attempt.workerId !== workerId) {
        throw httpError(409, "The model request attempt does not match.");
      }
      if (attempt.taskId !== taskId) {
        throw httpError(409, "The model request task does not match the attempt.");
      }
      const audit = await store.createModelAudit({
        workspaceId,
        workerId,
        workflowId,
        attemptId,
        provider: provider.provider,
        model: provider.model,
        traceId: requestId(request),
        inputChars: messages.reduce(
          (total, message) => total + message.content.length,
          0,
        ),
      });
      const controller = new AbortController();
      request.once("close", () => controller.abort());
      try {
        const effect = await executeModelEffect({
          store,
          workspaceId,
          workflowId,
          taskId,
          provider: providerConfig || provider,
          messages,
          signal: controller.signal,
        });
        const result = effect.response;
        const content = String(result?.message?.content || "");
        await store.completeModelAudit({
          workspaceId,
          id: audit.id,
          outputChars: content.length,
          usage: result.usage,
        });
        response.json({
          provider: {
            ...(result.provider || publicRuntimeMetadata(provider)),
            gatewayInstanceId:
              String(
                process.env.TANDEM_DISTRIBUTED_INSTANCE_ID || "",
              ).trim() || null,
          },
          message: result.message,
          usage: result.usage || null,
          finishReason: result.finishReason || null,
          effect: {
            ...effect.effect,
            replayed: effect.replayed,
          },
        });
      } catch (error) {
        await store.completeModelAudit({
          workspaceId,
          id: audit.id,
          status: "failed",
          error: errorMessage(error),
        }).catch(() => {});
        throw error;
      }
    }),
  );

  app.use((error, request, response, _next) => {
    const status = normalizeStatus(error);
    if (status >= 500) {
      logger.error?.("Distributed API request failed", {
        requestId: requestId(request),
        path: request.path,
        error,
      });
    }
    if (response.headersSent) {
      response.end();
      return;
    }
    if (Number(error?.retryAfterSeconds) > 0) {
      response.setHeader("Retry-After", String(error.retryAfterSeconds));
    }
    const safeMessage =
      status >= 500 ? "Internal server error." : errorMessage(error);
    response.status(status).json({
      error: safeMessage,
      requestId: request.requestId || requestId(request),
      ...(status < 500 && error?.details ? { details: error.details } : {}),
    });
  });

  return app;
}

function createPublicAuth({
  token,
  workspaceTokens,
  allowAnonymous,
  store,
  boundWorkspaceId,
  skipPrefixes = /** @type {string[]} */ ([]),
}) {
  return asyncRoute(async (request, response, next) => {
    if (
      skipPrefixes.some(
        (prefix) =>
          request.path === prefix ||
          request.path.startsWith(`${prefix}/`),
      )
    ) {
      next();
      return;
    }
    const requestedWorkspaceId = headerText(
      request,
      "x-workspace-id",
      120,
    );
    if (!token && !Object.keys(workspaceTokens).length && allowAnonymous) {
      request.tenantWorkspaceId = requestedWorkspaceId;
      if (requestedWorkspaceId) {
        await requireWorkspace(store, requestedWorkspaceId);
      }
      next();
      return;
    }
    const supplied = bearerToken(request);
    if (Object.keys(workspaceTokens).length) {
      const matchedWorkspaceId = workspaceTokenWorkspace(
        supplied,
        workspaceTokens,
      );
      if (!matchedWorkspaceId) {
        throw httpError(401, "A valid workspace API token is required.");
      }
      if (
        requestedWorkspaceId &&
        requestedWorkspaceId !== matchedWorkspaceId
      ) {
        throw httpError(
          403,
          "The workspace API token is not valid for that workspace.",
        );
      }
      await requireWorkspace(store, matchedWorkspaceId);
      request.tenantWorkspaceId = matchedWorkspaceId;
      next();
      return;
    }
    if (!token || !timingSafeEqual(supplied, token)) {
      throw httpError(401, "A valid workspace API token is required.");
    }
    const boundWorkspace = String(boundWorkspaceId || "").trim();
    if (
      boundWorkspace &&
      requestedWorkspaceId &&
      requestedWorkspaceId !== boundWorkspace
    ) {
      throw httpError(
        403,
        "The workspace API token is not valid for that workspace.",
      );
    }
    const workspaceId = boundWorkspace || requestedWorkspaceId;
    if (workspaceId) {
      await requireWorkspace(store, workspaceId);
    }
    request.tenantWorkspaceId = workspaceId;
    next();
  });
}

function requireMetricsToken(token) {
  const expected = String(token || "");
  if (!expected) {
    return (_request, response) => {
      response.status(404).json({ error: "Not found." });
    };
  }
  return (request, response, next) => {
    const supplied = bearerToken(request);
    if (!timingSafeEqual(supplied, expected)) {
      response.setHeader("WWW-Authenticate", "Bearer");
      next(httpError(401, "A valid metrics bearer token is required."));
      return;
    }
    next();
  };
}

function createRateLimitMiddleware({
  store,
  defaultWorkspaceId,
  rateLimits,
  disabled,
}) {
  return asyncRoute(async (request, response, next) => {
    if (
      disabled ||
      request.path === "/worker" ||
      request.path.startsWith("/worker/")
    ) {
      next();
      return;
    }
    const workspaceId = resolveWorkspace(
      request,
      request.tenantWorkspaceId,
      defaultWorkspaceId,
    );
    const category = rateLimitCategory(request);
    const policy = resolveRatePolicy(rateLimits, category);
    const result = await store.consumeRateLimit({
      workspaceId,
      bucketKey: `public:${workspaceId}:${category}`,
      limit: policy.limit,
      windowMs: policy.windowMs,
    });
    const resetSeconds = Math.max(
      0,
      Math.ceil((Date.parse(result.resetAt) - Date.now()) / 1_000),
    );
    response.setHeader("RateLimit-Limit", String(result.limit));
    response.setHeader("RateLimit-Remaining", String(result.remaining));
    response.setHeader("RateLimit-Reset", String(resetSeconds));
    response.setHeader(
      "RateLimit-Policy",
      `${result.limit};w=${Math.ceil(policy.windowMs / 1_000)}`,
    );
    if (!result.allowed) {
      throw Object.assign(
        httpError(
          429,
          "The workspace request rate limit was exceeded.",
        ),
        { retryAfterSeconds: Math.max(1, resetSeconds) },
      );
    }
    next();
  });
}

function resolveRatePolicy(rateLimits, category) {
  const defaults = {
    reads: { limit: 600, windowMs: 60_000 },
    writes: { limit: 120, windowMs: 60_000 },
    streams: { limit: 60, windowMs: 60_000 },
  };
  const selected = rateLimits?.[category] || defaults[category];
  return {
    limit: clampInteger(selected?.limit, 1, 1_000_000, defaults[category].limit),
    windowMs: clampInteger(
      selected?.windowMs,
      1_000,
      86_400_000,
      defaults[category].windowMs,
    ),
  };
}

function rateLimitCategory(request) {
  if (request.path.endsWith("/stream")) return "streams";
  if (request.path.endsWith("/events") || request.path === "/dead-letters") {
    return "reads";
  }
  return request.method === "GET" || request.method === "HEAD"
    ? "reads"
    : "writes";
}

function workspaceTokenWorkspace(supplied, workspaceTokens) {
  if (!supplied) return "";
  let matched = "";
  for (const [workspaceId, token] of Object.entries(workspaceTokens)) {
    if (timingSafeEqual(supplied, token)) matched = workspaceId;
  }
  return matched;
}

async function requireWorkspace(store, workspaceId) {
  const workspace = await store.getWorkspace(workspaceId);
  if (!workspace) throw httpError(404, "Workspace not found.");
  return workspace;
}

function normalizeWorkspaceTokens(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  const seenTokens = new Set();
  for (const [workspaceId, tokenValue] of Object.entries(value)) {
    const normalizedWorkspaceId = String(workspaceId || "").trim();
    const normalizedToken = String(tokenValue || "").trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,119}$/.test(normalizedWorkspaceId)) {
      throw new Error("A workspace token mapping contains an invalid workspace identifier.");
    }
    if (!normalizedToken) {
      throw new Error("A workspace token mapping contains an empty token.");
    }
    if (seenTokens.has(normalizedToken)) {
      throw new Error("Two workspaces cannot share the same public API token.");
    }
    seenTokens.add(normalizedToken);
    result[normalizedWorkspaceId] = normalizedToken;
  }
  return result;
}

function resolveWorkerFromBearer(request, store) {
  const token = bearerToken(request);
  if (!token) return Promise.resolve(null);
  const tokenHash = createHash("sha256").update(token).digest("hex");
  return store.getWorkerByTokenHash(tokenHash);
}

function createWorkerAuth({ store }) {
  return asyncRoute(async (request, _response, next) => {
    const worker = await resolveWorkerFromBearer(request, store);
    if (!worker) throw httpError(401, "The worker token is invalid or disabled.");
    request.worker = worker;
    next();
  });
}

function createWorkerOrInternalAuth({ store, token }) {
  return asyncRoute(async (request, _response, next) => {
    const supplied = bearerToken(request);
    if (token && timingSafeEqual(supplied, token)) {
      next();
      return;
    }
    const worker = await resolveWorkerFromBearer(request, store);
    if (!worker) {
      throw httpError(
        401,
        "A worker or trusted internal bearer token is required.",
      );
    }
    request.worker = worker;
    next();
  });
}

function resolveWorkspace(request, value, fallback) {
  const workspaceId = String(value || fallback || "").trim();
  if (!workspaceId) {
    throw httpError(400, "The x-workspace-id header is required.");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,119}$/.test(workspaceId)) {
    throw httpError(400, "The workspace identifier is invalid.");
  }
  return workspaceId;
}

function publicWorker(worker) {
  return {
    id: worker.id,
    workspaceId: worker.workspaceId,
    name: worker.name,
    roles: worker.roles,
    sandboxMode: worker.sandboxMode,
    capacity: worker.capacity,
    lastHeartbeatAt: worker.lastHeartbeatAt,
  };
}

function normalizeMessages(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw httpError(400, "messages must contain 1-64 chat messages.");
  }
  return value.map((message, index) => {
    const role = String(message?.role || "").trim();
    if (!["system", "user", "assistant", "tool"].includes(role)) {
      throw httpError(400, `messages[${index}].role is invalid.`);
    }
    const content = String(message?.content || "");
    if (!content || content.length > 120_000) {
      throw httpError(400, `messages[${index}].content is invalid.`);
    }
    return {
      role: /** @type {"system" | "user" | "assistant" | "tool"} */ (role),
      content,
    };
  });
}

function asyncRoute(handler) {
  return (request, response, next) => {
    Promise.resolve(handler(request, response, next)).catch(next);
  };
}

function bearerToken(request) {
  const header = String(request.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : "";
}

function timingSafeEqual(left, right) {
  const leftHash = createHash("sha256").update(String(left)).digest();
  const rightHash = createHash("sha256").update(String(right)).digest();
  return leftHash.equals(rightHash) && Boolean(left) && Boolean(right);
}

function requestId(request) {
  return (
    request.requestId ||
    headerText(request, "x-request-id", 120) ||
    randomUUID()
  );
}

function headerText(request, name, maximum) {
  const value = request.headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === "string" ? text.trim().slice(0, maximum) : "";
}

function requiredBody(request, field) {
  const value = request.body?.[field];
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, `${field} is required.`);
  }
  return value.trim();
}

function requiredPath(value) {
  const text = String(value || "").trim();
  if (!text || text.length > 120) {
    throw httpError(400, "The path identifier is invalid.");
  }
  return text;
}

function integerQuery(request, name, minimum, maximum, fallback) {
  return boundedInteger(request.query?.[name], minimum, maximum, fallback);
}

function integerBody(request, name, minimum, maximum, fallback) {
  return boundedInteger(request.body?.[name], minimum, maximum, fallback);
}

function boundedInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function clampInteger(value, minimum, maximum, fallback) {
  return boundedInteger(value, minimum, maximum, fallback);
}

function hashCanonicalJson(value) {
  return createHash("sha256")
    .update(stableJson(value))
    .digest("hex");
}

function stableJson(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw httpError(400, "The request contains a non-finite number.");
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item ?? null)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  throw httpError(400, "The request contains an unsupported value.");
}

function writeSseFrame(response, frame, maxBufferedBytes) {
  if (!response || response.destroyed || response.writableEnded) return false;
  if (
    Number.isFinite(response.writableLength) &&
    response.writableLength >= maxBufferedBytes
  ) {
    destroySlowSseResponse(response, maxBufferedBytes);
    return false;
  }
  try {
    const accepted = response.write(frame);
    if (
      !accepted ||
      (Number.isFinite(response.writableLength) &&
        response.writableLength > maxBufferedBytes)
    ) {
      destroySlowSseResponse(response, maxBufferedBytes);
      return false;
    }
    return true;
  } catch {
    destroySlowSseResponse(response, maxBufferedBytes);
    return false;
  }
}

function destroySlowSseResponse(response, maxBufferedBytes) {
  if (response.destroyed || response.writableEnded) return;
  const error = Object.assign(
    new Error(
      `SSE response exceeded the ${maxBufferedBytes}-byte buffered-write limit.`,
    ),
    { code: "SSE_BUFFER_OVERFLOW" },
  );
  try {
    response.destroy(error);
  } catch {
    // Connection cleanup is handled by the response close event.
  }
}

/**
 * @param {number} status
 * @param {string} message
 * @param {unknown} [details]
 * @returns {Error & { status: number, details: unknown }}
 */
function httpError(status, message, details = undefined) {
  return /** @type {Error & { status: number, details: unknown }} */ (
    Object.assign(new Error(message), { status, details })
  );
}

function normalizeStatus(error) {
  const status = Number(error?.status || error?.statusCode);
  if (Number.isFinite(status) && status >= 400 && status <= 599) {
    return Math.trunc(status);
  }
  if (/required|invalid|validation/i.test(errorMessage(error))) return 400;
  return 500;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "Unknown error");
}
