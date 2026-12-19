import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import express from "express";
import { ApiError, WorkspaceStore } from "./database.mjs";
import { parseAttachments } from "./attachment-parser.mjs";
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
import { publicApiPaths, requestContext, securityHeaders, corsPolicy, createWorkerRegistry, waitForActiveRuns, errorHandler, housekeepingOptions, clampInteger, normalizeBodyLimit, publicRateLimitKey, isPublicRequestPath } from "./app-support.mjs";
import { registerSystemAuthRoutes } from "./routes/system-auth.mjs";
import { registerWorkspaceConversationRoutes } from "./routes/workspace-conversations.mjs";
import { registerOperationRoutes } from "./routes/operations.mjs";
import { registerChatWorkflowRoutes } from "./routes/chat-workflows.mjs";
import { registerWorkerRoutes } from "./routes/workers.mjs";
import { registerRunKnowledgeRoutes } from "./routes/runs-knowledge.mjs";

export function createTandemApi(options = {}) {
  const env = options.env || process.env;
  assertMfaConfiguration(env);
  const rootDirectory = path.resolve(
    options.rootDirectory || options.repositoryRoot || process.cwd(),
  );
  const dataDirectory = path.resolve(
    options.dataDirectory ||
      env.TANDEM_DATA_DIR ||
      path.join(rootDirectory, "server", "data"),
  );
  const databasePath =
    options.databasePath || path.join(dataDirectory, "tandem.sqlite");
  const workspaceStore = new WorkspaceStore(databasePath, options.database);
  workspaceStore.reconcileInterruptedRuns();
  workspaceStore.reconcileInterruptedAgentWorkflows();
  const providerConfig = resolveProviderConfig(env);
  const fetchImpl = options.fetchImpl || fetch;
  const semanticSearch = createSemanticSearchService({ env, fetchImpl });
  const logger = createStructuredLogger(options.logger || console);
  const metrics = new MetricsRegistry();
  const rateLimitsEnabled =
    options.rateLimitsEnabled ??
    String(env.TANDEM_RATE_LIMIT_DISABLED || "") !== "1";
  const activeRuns = new Map();
  const workerRegistry = createWorkerRegistry();
  let closePromise = null;
  const repositoryManager = new RepositoryManager({
    rootDirectory,
    dataDirectory,
    workspaceStore,
    repositoryOptions: {
      maxFileCount: env.TANDEM_REPOSITORY_MAX_FILES,
      maxRepositoryBytes: env.TANDEM_REPOSITORY_MAX_BYTES,
      ...(options.repositoryOptions || {}),
    },
  });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", env.TANDEM_TRUST_PROXY === "1");
  app.use(requestContext({ env, logger, metrics }));
  app.use(securityHeaders({ env }));
  app.use(corsPolicy({ env }));
  app.use(
    express.json({
      limit: normalizeBodyLimit(env.TANDEM_JSON_BODY_LIMIT, "16mb"),
      strict: true,
    }),
  );
  const workerApi = createWorkerApiRouter({ workspaceStore, env, metrics });
  app.use("/api/worker", workerApi);
  app.use("/api/v1/worker", workerApi);

  const distDirectory = path.join(rootDirectory, "dist");
  if (existsSync(distDirectory)) {
    app.use(express.static(distDirectory, { index: false, maxAge: "1h" }));
    app.use((req, res, next) => {
      if (
        req.method === "GET" &&
        !req.path.startsWith("/api") &&
        req.accepts("html")
      ) {
        res.sendFile(path.join(distDirectory, "index.html"));
        return;
      }
      next();
    });
  }

  const publicRateLimiter = new FixedWindowRateLimiter({
    windowMs: 60_000,
    max: clampInteger(env.TANDEM_PUBLIC_RATE_LIMIT_PER_MINUTE, 10, 10_000, 120),
    keyGenerator: publicRateLimitKey,
  }).middleware();
  app.use((req, res, next) => {
    if (rateLimitsEnabled && isPublicRequestPath(req.path)) {
      publicRateLimiter(req, res, next);
      return;
    }
    next();
  });
  app.use(requireSession(workspaceStore, publicApiPaths));
  const authenticatedRateLimiter = new FixedWindowRateLimiter({
    windowMs: 60_000,
    max: clampInteger(env.TANDEM_RATE_LIMIT_PER_MINUTE, 30, 10_000, 600),
    keyGenerator: (req) => req.auth?.user?.id || req.ip || "unknown",
  }).middleware();
  app.use((req, res, next) => {
    if (rateLimitsEnabled && req.auth && !isPublicRequestPath(req.path)) {
      authenticatedRateLimiter(req, res, next);
      return;
    }
    next();
  });
  app.use(requireWorkspaceAccess(workspaceStore));
  app.use(requireCsrf);

  const router = express.Router();
  registerRoutes(router, {
    env,
    workspaceStore,
    repositoryManager,
    providerConfig,
    metrics,
    activeRuns,
    workerRegistry,
    logger,
    semanticSearch,
    fetchImpl,
  });
  app.use("/api", router);
  app.use("/api/v1", router);

  app.use((req, _res, next) => {
    next(new ApiError(404, `No route matches ${req.method} ${req.path}.`));
  });
  app.use(errorHandler({ logger, metrics }));

  return {
    app,
    workspaceStore,
    repositoryManager,
    providerConfig,
    activeRuns,
    metrics,
    runHousekeeping: () =>
      workspaceStore.runHousekeeping(housekeepingOptions(env)),
    close: () => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        for (const run of activeRuns.values()) run.controller.abort();
        await workerRegistry.terminateAll();
        await waitForActiveRuns(activeRuns, 3_000);
        activeRuns.clear();
        repositoryManager.close();
        workspaceStore.close();
      })();
      return closePromise;
    },
  };
}

function registerRoutes(router, context) {
  registerSystemAuthRoutes(router, context);
  registerWorkspaceConversationRoutes(router, context);
  registerOperationRoutes(router, context);
  registerChatWorkflowRoutes(router, context);
  registerWorkerRoutes(router, context);
  registerRunKnowledgeRoutes(router, context);
}
