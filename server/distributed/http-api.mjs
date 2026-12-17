import { createHash, randomUUID } from "node:crypto";
import express from "express";
import {
  publicRuntimeMetadata,
  resolveProviderConfig,
} from "../provider.mjs";
import { executeModelEffect } from "./model-effect.mjs";

export function createDistributedHttpApp(options) {
  const {
    store,
    eventHub,
    metrics,
    publicToken = "",
    internalToken = "",
    allowAnonymous = false,
    defaultWorkspaceId = "",
    maxStreams = 1_000,
    maxEventBatch = 2_000,
    providerConfig = null,
    logger = console,
  } = options || {};
  if (!store) throw new Error("The distributed HTTP app requires a store.");
  if (!eventHub) throw new Error("The distributed HTTP app requires an event hub.");

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb", strict: true }));
  app.use((request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Request-Id", requestId(request));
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
  app.get("/metrics", (_request, response) => {
    response
      .type("text/plain; version=0.0.4; charset=utf-8")
      .send(metrics?.render?.() || "");
  });

  app.use(
    "/api",
    createPublicAuth({
      token: publicToken,
      allowAnonymous,
      store,
      skipPrefixes: /** @type {string[]} */ (["/worker"]),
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
      const graph = request.body?.taskGraph || request.body?.graph || request.body;
      const operationKey = headerText(request, "idempotency-key", 240);
      if (operationKey) {
        const claim = await store.claimIdempotencyKey({
          workspaceId,
          operationKey,
          operationType: "workflow.create",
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
            result: workflow,
          });
          response.status(202).json({ replayed: false, workflow });
        } catch (error) {
          await store.completeIdempotencyKey({
            workspaceId,
            operationKey,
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
      response.write("retry: 1000\n\n");

      const heartbeat = setInterval(() => {
        if (!response.writableEnded) response.write(": heartbeat\n\n");
      }, 15_000);
      heartbeat.unref?.();
      let unsubscribe = () => {};
      const close = () => {
        clearInterval(heartbeat);
        unsubscribe();
        void store.releaseStreamLease(workspaceId, lease.id).catch(() => {});
      };
      request.once("close", close);
      response.once("close", close);
      metrics?.increment("tandem_sse_connections_total");
      metrics?.incrementGauge("tandem_sse_active_connections");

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
          response.write(`id: ${event.sequence}\n`);
          response.write("event: workflow_event\n");
          response.write(`data: ${JSON.stringify(event)}\n\n`);
          return true;
        },
        onError: (error) => {
          logger.error?.("Workflow event stream failed", error);
          if (!response.writableEnded) response.end();
        },
        onClose: () => {
          metrics?.increment("tandem_sse_connections_closed_total");
          metrics?.decrementGauge("tandem_sse_active_connections");
        },
      });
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
      const workflow = await store.cancelWorkflow(
        workspaceId,
        request.params.workflowId,
        request.body?.reason || "Workflow cancelled by request.",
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
      const claim = await store.claimReadyTask({
        workspaceId: request.worker.workspaceId,
        workerId: request.worker.id,
        roles: request.worker.roles,
        leaseSeconds: integerBody(request, "leaseSeconds", 5, 900, 30),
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
      const heartbeat = await store.heartbeatAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: requiredBody(request, "workflowId"),
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: requiredBody(request, "leaseToken"),
        leaseSeconds: integerBody(request, "leaseSeconds", 5, 900, 30),
      });
      response.json(heartbeat);
    }),
  );

  app.post(
    "/api/worker/attempts/:attemptId/complete",
    asyncRoute(async (request, response) => {
      const complete = await store.completeAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: requiredBody(request, "workflowId"),
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: requiredBody(request, "leaseToken"),
        output: request.body?.output,
        traceId: requestId(request),
      });
      response.json(complete);
    }),
  );

  app.post(
    "/api/worker/attempts/:attemptId/fail",
    asyncRoute(async (request, response) => {
      const failed = await store.failAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: requiredBody(request, "workflowId"),
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: requiredBody(request, "leaseToken"),
        error: request.body?.error,
        cancelled: request.body?.cancelled === true,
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
    response.status(status).json({
      error: errorMessage(error),
      requestId: requestId(request),
      ...(error?.details ? { details: error.details } : {}),
    });
  });

  return app;
}

function createPublicAuth({
  token,
  allowAnonymous,
  store,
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
    if (!token && allowAnonymous) {
      request.tenantWorkspaceId = headerText(
        request,
        "x-workspace-id",
        120,
      );
      next();
      return;
    }
    const supplied = bearerToken(request);
    if (!token || !timingSafeEqual(supplied, token)) {
      throw httpError(401, "A valid workspace API token is required.");
    }
    const workspaceId = headerText(request, "x-workspace-id", 120);
    if (workspaceId) {
      const workspace = await store.getWorkspace(workspaceId);
      if (!workspace) throw httpError(404, "Workspace not found.");
    }
    request.tenantWorkspaceId = workspaceId;
    next();
  });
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

function createInternalAuth(token) {
  return (request, _response, next) => {
    const supplied = bearerToken(request);
    if (!token || !timingSafeEqual(supplied, token)) {
      next(httpError(401, "A trusted internal bearer token is required."));
      return;
    }
    next();
  };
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
  return headerText(request, "x-request-id", 120) || randomUUID();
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
