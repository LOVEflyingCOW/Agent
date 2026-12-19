import express from "express";
import { resolveSseMaxBufferedBytes } from "../../sse.mjs";
import { registerModelRoutes } from "./model-routes.mjs";
import {
  createPublicAuth,
  createRateLimitMiddleware,
  createWorkerAuth,
  normalizeWorkspaceTokens,
  requireMetricsToken,
} from "./security.mjs";
import {
  asyncRoute,
  errorMessage,
  normalizeStatus,
  requestId,
} from "./support.mjs";
import { registerWorkflowRoutes } from "./workflow-routes.mjs";
import { registerWorkerRoutes } from "./worker-routes.mjs";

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

  const routeContext = {
    store,
    eventHub,
    metrics,
    publicToken,
    internalToken,
    metricsToken,
    allowAnonymous,
    defaultWorkspaceId,
    maxStreams,
    maxEventBatch,
    maxSseBufferedBytes,
    providerConfig,
    logger,
  };
  registerWorkflowRoutes(app, routeContext);
  registerWorkerRoutes(app, routeContext);
  registerModelRoutes(app, routeContext);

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
