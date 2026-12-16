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

const publicApiPaths = [
  "/health",
  "/health/live",
  "/health/ready",
  "/openapi.json",
  "/auth/register",
  "/auth/login",
  "/auth/login/mfa",
];

const requestIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,119}$/;
const memberCreateSchema = {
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
  const {
    env,
    workspaceStore,
    repositoryManager,
    providerConfig,
    metrics,
    activeRuns,
    workerRegistry,
    logger,
    semanticSearch,
  } = context;

  router.get("/health/live", (req, res) => {
    res.json({
      ok: true,
      status: "live",
      requestId: req.requestId,
      timestamp: new Date().toISOString(),
    });
  });

  router.get(["/health", "/health/ready"], (req, res) => {
    const database = workspaceStore.getDatabaseHealth();
    const ready = database.ok && database.schema?.current === true;
    res.status(ready ? 200 : 503).json({
      ok: ready,
      status: ready ? "ready" : "not_ready",
      persistence: "sqlite",
      repository: "path-contained",
      isolation: "workspace-directories",
      authentication: "cookie-session",
      mode: providerConfig.mode,
      provider: publicRuntimeMetadata(providerConfig),
      checks: {
        database: database.ok ? "up" : "down",
        schema: database.schema?.current ? "current" : "stale",
      },
      schema: database.schema,
      requestId: req.requestId,
      timestamp: new Date().toISOString(),
    });
  });

  router.get("/openapi.json", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(openApiDocument);
  });

  router.post("/auth/register", async (req, res) => {
    const input = parseRequest(registerSchema, req.body || {});
    const firstUser = workspaceStore.countUsers() === 0;
    const user = workspaceStore.createUser({
      ...input,
      passwordHash: await hashPassword(input.password),
    });
    const claimedWorkspaceIds = firstUser
      ? workspaceStore.claimLegacyWorkspaces(user.id)
      : [];
    const session = issueSession(workspaceStore, user, req, res, env);
    workspaceStore.recordAuditEvent({
      actorUserId: user.id,
      action: "auth.register",
      resourceType: "user",
      resourceId: user.id,
      metadata: { claimedWorkspaceIds },
      requestId: req.requestId,
    });
    setNoStore(res);
    res.status(201).json({
      user,
      workspaces: workspaceStore.listWorkspacesForUser(user.id),
      session: publicSession(session),
    });
  });

  router.post("/auth/login", async (req, res) => {
    const input = parseRequest(loginSchema, req.body || {});
    const credentials = workspaceStore.getUserCredentials(input.email);
    const valid =
      credentials &&
      !credentials.disabledAt &&
      (await verifyPassword(input.password, credentials.passwordHash));
    if (!valid) {
      throw new ApiError(401, "Email or password is incorrect.");
    }
    const mfa = workspaceStore.getUserMfaTotp(credentials.id);
    if (mfa?.enabledAt) {
      const challengeToken = randomBytes(32).toString("base64url");
      const challengeExpiry = new Date(
        Date.now() +
          clampInteger(
            env.TANDEM_MFA_CHALLENGE_TTL_MS,
            60_000,
            15 * 60_000,
            5 * 60_000,
          ),
      );
      workspaceStore.createMfaLoginChallenge(
        credentials.id,
        hashToken(challengeToken),
        challengeExpiry,
      );
      workspaceStore.recordAuditEvent({
        actorUserId: credentials.id,
        action: "auth.mfa_challenge",
        resourceType: "mfa_login_challenge",
        metadata: { expiresAt: challengeExpiry.toISOString() },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.status(202).json({
        mfaRequired: true,
        challengeToken,
        expiresAt: challengeExpiry.toISOString(),
      });
      return;
    }
    const session = issueSession(workspaceStore, credentials, req, res, env);
    workspaceStore.recordAuditEvent({
      actorUserId: credentials.id,
      action: "auth.login",
      resourceType: "session",
      resourceId: session.id,
      requestId: req.requestId,
    });
    setNoStore(res);
    res.json({
      user: publicUser(credentials),
      workspaces: workspaceStore.listWorkspacesForUser(credentials.id),
      session: publicSession(session),
    });
  });

  router.post("/auth/login/mfa", (req, res) => {
    const input = parseRequest(loginMfaSchema, req.body || {});
    const verification = workspaceStore.verifyMfaLoginChallenge(
      hashToken(input.challengeToken),
      ({ userId }) =>
        verifyUserMfaCode(workspaceStore, userId, input.code, env),
    );
    if (!verification.ok) {
      throw new ApiError(
        401,
        "The multi-factor challenge or code is invalid or has expired.",
      );
    }
    const user = workspaceStore.getUser(verification.userId);
    if (!user || user.disabledAt) {
      throw new ApiError(401, "The account is unavailable.");
    }
    const verifiedAt = new Date();
    const session = issueSession(workspaceStore, user, req, res, env, {
      mfaVerifiedAt: verifiedAt,
      reauthenticatedAt: verifiedAt,
    });
    workspaceStore.recordAuditEvent({
      actorUserId: user.id,
      action:
        verification.value?.method === "recovery"
          ? "auth.mfa_recovery_login"
          : "auth.mfa_login",
      resourceType: "session",
      resourceId: session.id,
      requestId: req.requestId,
    });
    setNoStore(res);
    res.json({
      user: publicUser(user),
      workspaces: workspaceStore.listWorkspacesForUser(user.id),
      session: publicSession(session),
    });
  });

  router.post("/auth/logout", (req, res) => {
    workspaceStore.revokeSession(req.auth.sessionHash);
    workspaceStore.recordAuditEvent({
      actorUserId: req.auth.user.id,
      action: "auth.logout",
      resourceType: "session",
      resourceId: req.auth.session.id,
      requestId: req.requestId,
    });
    clearAuthCookies(res, env);
    setNoStore(res);
    res.json({ loggedOut: true });
  });

  router.get("/auth/session", (req, res) => {
    const mfa = workspaceStore.getUserMfaTotp(req.auth.user.id);
    setNoStore(res);
    res.json({
      user: req.auth.user,
      session: publicSession(req.auth.session),
      mfa: publicMfaStatus(mfa),
      workspaces: workspaceStore.listWorkspacesForUser(req.auth.user.id),
    });
  });

  router.post("/auth/reauthenticate", async (req, res) => {
    const input = parseRequest(reauthenticationSchema, req.body || {});
    const credentials = workspaceStore.getUserCredentials(req.auth.user.email);
    const valid =
      credentials &&
      !credentials.disabledAt &&
      (await verifyPassword(input.password, credentials.passwordHash));
    if (!valid) {
      throw new ApiError(401, "Re-authentication failed.");
    }
    const mfa = workspaceStore.getUserMfaTotp(credentials.id);
    /** @type {{ ok: boolean; method?: string; reason?: string }} */
    let verification = { ok: true, method: "password" };
    if (mfa?.enabledAt) {
      if (!input.code) {
        throw new ApiError(
          401,
          "A TOTP or recovery code is required for re-authentication.",
        );
      }
      verification = verifyUserMfaCode(
        workspaceStore,
        credentials.id,
        input.code,
        env,
      );
      if (!verification.ok) {
        throw new ApiError(401, "Re-authentication failed.");
      }
    }
    const reauthenticatedAt = workspaceStore.markSessionReauthenticated(
      req.auth.sessionHash,
      verification.method !== "password",
    );
    workspaceStore.recordAuditEvent({
      actorUserId: credentials.id,
      action: "auth.reauthenticated",
      resourceType: "session",
      resourceId: req.auth.session.id,
      metadata: { method: verification.method },
      requestId: req.requestId,
    });
    setNoStore(res);
    res.json({
      reauthenticatedAt,
      method: verification.method,
    });
  });

  router.get("/auth/mfa", (req, res) => {
    setNoStore(res);
    res.json(publicMfaStatus(workspaceStore.getUserMfaTotp(req.auth.user.id)));
  });

  router.post(
    "/auth/mfa/totp/enroll",
    requireRecentReauthentication(env),
    (req, res) => {
      const secret = generateTotpSecret();
      const expiresAt = new Date(Date.now() + 10 * 60_000);
      workspaceStore.savePendingUserMfaTotp(
        req.auth.user.id,
        encryptTotpSecret(secret, env),
        expiresAt,
      );
      workspaceStore.recordAuditEvent({
        actorUserId: req.auth.user.id,
        action: "auth.mfa_enrollment_started",
        resourceType: "user_mfa",
        resourceId: req.auth.user.id,
        metadata: { expiresAt: expiresAt.toISOString() },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.status(201).json({
        secret,
        otpauthUri: buildTotpUri({
          issuer: env.TANDEM_MFA_ISSUER || "Tandem",
          account: req.auth.user.email,
          secret,
        }),
        expiresAt: expiresAt.toISOString(),
      });
    },
  );

  router.post(
    "/auth/mfa/totp/activate",
    requireRecentReauthentication(env),
    (req, res) => {
      const input = parseRequest(mfaCodeSchema, req.body || {});
      const mfa = workspaceStore.getUserMfaTotp(req.auth.user.id);
      if (
        !mfa?.pendingExpiresAt ||
        mfa.pendingExpiresAt <= new Date().toISOString()
      ) {
        throw new ApiError(
          409,
          "Start a new TOTP enrollment before activating multi-factor authentication.",
        );
      }
      const secret = decryptTotpSecret(mfa.secretCiphertext, env);
      const verification = verifyTotpCode(secret, input.code);
      if (!verification.valid) {
        throw new ApiError(401, "The TOTP code is invalid.");
      }
      const recovery = createRecoveryCodes(req.auth.user.id);
      workspaceStore.activateUserMfaTotp(
        req.auth.user.id,
        verification.step,
        recovery.hashes,
      );
      const revokedSessions = workspaceStore.revokeOtherSessions(
        req.auth.user.id,
        req.auth.sessionHash,
      );
      workspaceStore.recordAuditEvent({
        actorUserId: req.auth.user.id,
        action: "auth.mfa_enabled",
        resourceType: "user_mfa",
        resourceId: req.auth.user.id,
        metadata: {
          recoveryCodeCount: recovery.codes.length,
          revokedSessions,
        },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.json({
        enabled: true,
        recoveryCodes: recovery.codes,
      });
    },
  );

  router.post(
    "/auth/mfa/recovery-codes/regenerate",
    requireRecentReauthentication(env),
    (req, res) => {
      const input = parseRequest(mfaCodeSchema, req.body || {});
      const mfa = workspaceStore.getUserMfaTotp(req.auth.user.id);
      if (!mfa?.enabledAt) {
        throw new ApiError(409, "TOTP is not enabled for this account.");
      }
      const secret = decryptTotpSecret(mfa.secretCiphertext, env);
      const verification = verifyTotpCode(secret, input.code);
      if (
        !verification.valid ||
        !workspaceStore.consumeMfaTotpStep(req.auth.user.id, verification.step)
      ) {
        throw new ApiError(
          401,
          "The TOTP code is invalid or has already been used.",
        );
      }
      const recovery = createRecoveryCodes(req.auth.user.id);
      workspaceStore.replaceMfaRecoveryCodes(req.auth.user.id, recovery.hashes);
      workspaceStore.recordAuditEvent({
        actorUserId: req.auth.user.id,
        action: "auth.mfa_recovery_codes_regenerated",
        resourceType: "user_mfa",
        resourceId: req.auth.user.id,
        metadata: { recoveryCodeCount: recovery.codes.length },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.json({ recoveryCodes: recovery.codes });
    },
  );

  router.post(
    "/auth/mfa/totp/disable",
    requireRecentReauthentication(env),
    (req, res) => {
      const input = parseRequest(mfaCodeSchema, req.body || {});
      const verification = verifyUserMfaCode(
        workspaceStore,
        req.auth.user.id,
        input.code,
        env,
      );
      if (!verification.ok) {
        throw new ApiError(401, "The MFA code is invalid.");
      }
      workspaceStore.disableUserMfaTotp(req.auth.user.id);
      const revokedSessions = workspaceStore.revokeOtherSessions(
        req.auth.user.id,
        req.auth.sessionHash,
      );
      workspaceStore.recordAuditEvent({
        actorUserId: req.auth.user.id,
        action: "auth.mfa_disabled",
        resourceType: "user_mfa",
        resourceId: req.auth.user.id,
        metadata: { method: verification.method, revokedSessions },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.json({ enabled: false, revokedSessions });
    },
  );

  router.post(
    "/auth/sessions/revoke-others",
    requireRecentReauthentication(env),
    (req, res) => {
      const revokedSessions = workspaceStore.revokeOtherSessions(
        req.auth.user.id,
        req.auth.sessionHash,
      );
      workspaceStore.recordAuditEvent({
        actorUserId: req.auth.user.id,
        action: "auth.other_sessions_revoked",
        resourceType: "session",
        resourceId: req.auth.session.id,
        metadata: { revokedSessions },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.json({ revokedSessions });
    },
  );

  router.post(
    "/auth/sessions/revoke-all",
    requireRecentReauthentication(env),
    (req, res) => {
      const revokedSessions = workspaceStore.revokeAllUserSessions(
        req.auth.user.id,
      );
      workspaceStore.recordAuditEvent({
        actorUserId: req.auth.user.id,
        action: "auth.all_sessions_revoked",
        resourceType: "session",
        resourceId: req.auth.session.id,
        metadata: { revokedSessions },
        requestId: req.requestId,
      });
      clearAuthCookies(res, env);
      setNoStore(res);
      res.json({ revokedSessions });
    },
  );

  router.get("/workspaces", (req, res) => {
    res.json({
      workspaces: workspaceStore.listWorkspacesForUser(req.auth.user.id),
    });
  });

  router.post("/workspaces", (req, res) => {
    const input = parseRequest(workspaceCreateSchema, req.body || {});
    const workspace = workspaceStore.createWorkspace({
      id: input.id,
      name: input.name,
      state: input.state,
      ownerUserId: req.auth.user.id,
    });
    workspaceStore.recordAuditEvent({
      workspaceId: workspace.id,
      actorUserId: req.auth.user.id,
      action: "workspace.created",
      resourceType: "workspace",
      resourceId: workspace.id,
      metadata: { name: workspace.name },
      requestId: req.requestId,
    });
    setNoStore(res);
    res.status(201).json(workspace);
  });

  router.get("/workspace", requireWorkspace, (req, res) => {
    const workspace = workspaceStore.get(req.workspaceAccess.workspaceId);
    if (!workspace) throw new ApiError(404, "Workspace not found.");
    res.json(workspace);
  });

  router.put("/workspace", requireWorkspace, requireOwner, (req, res) => {
    const input = parseRequest(workspaceSaveSchema, req.body || {});
    const workspace = workspaceStore.save(
      req.workspaceAccess.workspaceId,
      input.state,
      input.revision,
    );
    workspaceStore.recordAuditEvent({
      workspaceId: workspace.id,
      actorUserId: req.auth.user.id,
      action: "workspace.saved",
      resourceType: "workspace",
      resourceId: workspace.id,
      metadata: { revision: workspace.revision },
      requestId: req.requestId,
    });
    setNoStore(res);
    res.json(workspace);
  });

  router.delete("/workspace", requireWorkspace, requireOwner, (req, res) => {
    const workspaceId = req.workspaceAccess.workspaceId;
    const deleted = workspaceStore.delete(workspaceId);
    if (!deleted) throw new ApiError(404, "Workspace not found.");
    workspaceStore.recordAuditEvent({
      workspaceId,
      actorUserId: req.auth.user.id,
      action: "workspace.deleted",
      resourceType: "workspace",
      resourceId: workspaceId,
      requestId: req.requestId,
    });
    res.json({ deleted: true });
  });

  router.get("/workspace/members", requireWorkspace, (req, res) => {
    res.json({
      members: workspaceStore.listWorkspaceMembers(
        req.workspaceAccess.workspaceId,
      ),
    });
  });

  router.post(
    "/workspace/members",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(memberCreateSchema, req.body || {});
      const user = workspaceStore.getUserCredentials(input.email);
      if (!user) throw new ApiError(404, "No account exists for that email.");
      const member = workspaceStore.addWorkspaceMember(
        req.workspaceAccess.workspaceId,
        user.id,
        input.role,
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "workspace.member_added",
        resourceType: "user",
        resourceId: user.id,
        metadata: { role: member.role },
        requestId: req.requestId,
      });
      res.status(201).json({ member });
    },
  );

  router.delete(
    "/workspace/members/:userId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const removed = workspaceStore.removeWorkspaceMember(
        req.workspaceAccess.workspaceId,
        req.params.userId,
      );
      if (!removed) throw new ApiError(404, "Workspace member not found.");
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "workspace.member_removed",
        resourceType: "user",
        resourceId: req.params.userId,
        requestId: req.requestId,
      });
      res.json({ removed: true });
    },
  );

  router.get("/conversations", requireWorkspace, (req, res) => {
    const query = parseRequest(conversationListQuerySchema, req.query || {});
    res.json({
      conversations: workspaceStore.listConversations(
        req.workspaceAccess.workspaceId,
        query,
      ),
    });
  });

  router.post(
    "/conversations",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(conversationCreateSchema, req.body || {});
      const conversation = workspaceStore.ensureConversation(
        req.workspaceAccess.workspaceId,
        {
          conversationId: input.conversationId,
          title: input.title || "New task",
        },
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "conversation.created",
        resourceType: "conversation",
        resourceId: conversation.id,
        requestId: req.requestId,
      });
      res.status(201).json({ conversation });
    },
  );

  router.get(
    "/conversations/:conversationId",
    requireWorkspace,
    (req, res) => {
      const conversation = workspaceStore.getConversation(
        req.workspaceAccess.workspaceId,
        req.params.conversationId,
      );
      if (!conversation) throw new ApiError(404, "Conversation not found.");
      res.json({ conversation });
    },
  );

  router.patch(
    "/conversations/:conversationId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(conversationUpdateSchema, req.body || {});
      const conversation = workspaceStore.updateConversation(
        req.workspaceAccess.workspaceId,
        req.params.conversationId,
        input,
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "conversation.updated",
        resourceType: "conversation",
        resourceId: conversation.id,
        metadata: { fields: Object.keys(input) },
        requestId: req.requestId,
      });
      res.json({ conversation });
    },
  );

  router.get(
    "/conversations/:conversationId/messages",
    requireWorkspace,
    (req, res) => {
      const query = parseRequest(
        conversationMessagesQuerySchema,
        req.query || {},
      );
      res.json(
        workspaceStore.listConversationMessages(
          req.workspaceAccess.workspaceId,
          req.params.conversationId,
          query,
        ),
      );
    },
  );

  router.get("/planner/runs", requireWorkspace, (req, res) => {
    const query = parseRequest(plannerRunListQuerySchema, req.query || {});
    res.json({
      plannerRuns: workspaceStore.listPlannerRuns(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.post(
    "/planner/runs",
    requireWorkspace,
    requireOwner,
    async (req, res, next) => {
      try {
        const workspaceId = req.workspaceAccess.workspaceId;
        const input = parseRequest(plannerRunCreateSchema, req.body || {});
        const history = input.conversationId
          ? workspaceStore.getConversationHistory(
              workspaceId,
              input.conversationId,
              24,
            )
          : [];
        const memory = input.conversationId
          ? workspaceStore.getConversationMemory(
              workspaceId,
              input.conversationId,
              input.prompt,
              { recentLimit: 24 },
            )
          : [];
        const result = await createAndRunPlanner({
          workspaceStore,
          workspaceId,
          conversationId: input.conversationId,
          prompt: input.prompt,
          history,
          memory,
          providerConfig: resolveEffectiveProviderConfig(
            providerConfig,
            workspaceStore.getWorkspaceProviderState(workspaceId),
          ),
          fetchImpl: context.fetchImpl,
          signal: undefined,
          timeoutMs: env.TANDEM_PLANNER_TIMEOUT_MS,
        });
        workspaceStore.recordAuditEvent({
          workspaceId,
          actorUserId: req.auth.user.id,
          action: "planner.completed",
          resourceType: "planner_run",
          resourceId: result.plannerRun.id,
          metadata: {
            source: result.plannerRun.source,
            taskCount: result.graph.nodes.length,
          },
          requestId: req.requestId,
        });
        res.status(201).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get("/planner/runs/:id", requireWorkspace, (req, res) => {
    const plannerRun = workspaceStore.getPlannerRun(
      req.workspaceAccess.workspaceId,
      req.params.id,
    );
    if (!plannerRun) throw new ApiError(404, "Planner run not found.");
    res.json({ plannerRun });
  });

  router.get("/dead-letters", requireWorkspace, (req, res) => {
    const query = parseRequest(deadLetterListQuerySchema, req.query || {});
    res.json({
      deadLetters: workspaceStore.listDeadLetters(
        req.workspaceAccess.workspaceId,
        query,
      ),
    });
  });

  for (const [action, status] of [
    ["replay", "replayed"],
    ["ignore", "ignored"],
  ]) {
    router.post(
      `/dead-letters/:id/${action}`,
      requireWorkspace,
      requireOwner,
      (req, res) => {
        const workspaceId = req.workspaceAccess.workspaceId;
        const deadLetter = workspaceStore.markDeadLetterReplay(
          workspaceId,
          req.params.id,
          { status },
        );
        workspaceStore.recordAuditEvent({
          workspaceId,
          actorUserId: req.auth.user.id,
          action: `dead_letter.${action}`,
          resourceType: "dead_letter",
          resourceId: deadLetter.id,
          metadata: {
            workflowId: deadLetter.workflowId,
            taskId: deadLetter.taskId,
            status: deadLetter.replayStatus,
          },
          requestId: req.requestId,
        });
        res.json({ deadLetter });
      },
    );
  }

  router.get("/providers/status", requireWorkspace, (req, res) => {
    res.json(
      getWorkspaceProviderState(
        workspaceStore,
        providerConfig,
        req.workspaceAccess.workspaceId,
      ),
    );
  });

  router.get("/providers/transitions", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      transitions: workspaceStore.listProviderTransitions(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.post(
    "/providers/downgrade",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(providerDowngradeSchema, req.body || {});
      const result = downgradeWorkspaceProvider({
        workspaceStore,
        baseConfig: providerConfig,
        workspaceId: req.workspaceAccess.workspaceId,
        reason: input.reason,
        actorUserId: req.auth.user.id,
      });
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "provider.downgraded",
        resourceType: "provider_transition",
        resourceId: result.transition.id,
        metadata: { reason: input.reason },
        requestId: req.requestId,
      });
      res.json(result);
    },
  );

  router.post(
    "/providers/rollback",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(providerRollbackSchema, req.body || {});
      const result = rollbackWorkspaceProvider({
        workspaceStore,
        baseConfig: providerConfig,
        workspaceId: req.workspaceAccess.workspaceId,
        transitionId: input.transitionId,
        reason: input.reason,
        actorUserId: req.auth.user.id,
      });
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "provider.rolled_back",
        resourceType: "provider_transition",
        resourceId: result.transition.id,
        metadata: {
          rolledBackTransitionId: result.rolledBackTransition.id,
        },
        requestId: req.requestId,
      });
      res.json(result);
    },
  );

  const ingestExternalMetrics = (req, res) => {
    const input = parseRequest(externalMetricSnapshotSchema, req.body || {});
    const collectorId = externalCollectorId(req.auth.user.id);
    const snapshot = workspaceStore.recordExternalMetricSnapshot(
      req.workspaceAccess.workspaceId,
      {
        collectorId,
        observedProcess: input.observedProcess,
        observedAt: input.observedAt,
        metrics: input.metrics,
      },
    );
    res.status(201).json({ collectorId, snapshot });
  };
  router.post(
    "/metrics/external",
    requireWorkspace,
    requireOwner,
    ingestExternalMetrics,
  );
  router.post(
    "/metrics/external/collect",
    requireWorkspace,
    requireOwner,
    ingestExternalMetrics,
  );
  router.get("/metrics/external", requireWorkspace, (req, res) => {
    const query = parseRequest(externalMetricListQuerySchema, req.query || {});
    res.json({
      snapshots: workspaceStore.listExternalMetricSnapshots(
        req.workspaceAccess.workspaceId,
        query,
      ),
    });
  });
  router.get("/metrics/external/aggregate", requireWorkspace, (req, res) => {
    const query = parseRequest(
      externalMetricAggregateQuerySchema,
      req.query || {},
    );
    res.json(
      workspaceStore.aggregateExternalMetrics(
        req.workspaceAccess.workspaceId,
        query,
      ),
    );
  });

  router.post(
    "/chat",
    requireWorkspace,
    requireOwner,
    async (req, res, next) => {
      let admission = null;
      let conversation = null;
      let userMessage = null;
      let startedRunId = null;
      let usageTotals = { inputTokens: 0, outputTokens: 0 };
      let streamError = null;
      try {
        const body = parseRequest(chatSchema, req.body || {});
        const workspaceId = req.workspaceAccess.workspaceId;
        const effectiveProviderConfig = resolveEffectiveProviderConfig(
          providerConfig,
          workspaceStore.getWorkspaceProviderState(workspaceId),
        );
        const parsedAttachmentInput = await parseAttachments(
          body.attachments || [],
        );
        conversation = workspaceStore.ensureConversation(workspaceId, {
          conversationId: body.conversationId,
          title: conversationTitle(
            body.message,
            parsedAttachmentInput.attachments,
          ),
        });
        admission = acquireStreamingAdmission(
          res,
          workspaceStore,
          env,
          "chat",
          logger,
          metrics,
        );
        const history = workspaceStore.getConversationHistory(
          workspaceId,
          conversation.id,
          24,
        );
        const memory =
          body.settings?.memory !== false
            ? workspaceStore.getConversationMemory(
                workspaceId,
                conversation.id,
                body.message || parsedAttachmentInput.text,
                { recentLimit: 24 },
              )
            : [];
        userMessage = workspaceStore.appendConversationMessage(
          workspaceId,
          conversation.id,
          {
            role: "user",
            content: body.message,
            status: "complete",
            attachments: conversationAttachmentMetadata(
              parsedAttachmentInput.metadata,
            ),
          },
        );
        const runtimeBody = {
          ...body,
          attachments: parsedAttachmentInput.attachments,
          conversationId: conversation.id,
          history,
          memory,
        };
        metrics.startSseStream(res, "chat");
        res.setHeader("X-Conversation-Id", conversation.id);
        prepareSse(res);
        const controller = new AbortController();
        const runContext = {
          controller,
          workspaceId,
          userId: req.auth.user.id,
          kind: "chat",
        };
        bindDisconnect(req, res, controller);
        const runtime = {
          env,
          signal: controller.signal,
          requestId: req.requestId,
          workspaceStore,
          workspaceId,
          userId: req.auth.user.id,
          repository: repositoryManager.getForWorkspace(
            workspaceId,
          ),
          providerConfig: effectiveProviderConfig,
          plannerRunId: null,
          logger,
          fetchImpl: context.fetchImpl,
          timeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
          modelTimeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
          specialistTimeoutMs: env.TANDEM_SPECIALIST_TIMEOUT_MS,
          readyTimeoutMs: env.TANDEM_WORKER_READY_TIMEOUT_MS,
          maxModelRounds: env.TANDEM_MAX_MODEL_ROUNDS,
          maxToolCalls: env.TANDEM_MAX_TOOL_CALLS,
          workerRegistry,
          onRunStarted: (run) => {
            startedRunId = run.id;
            registerActiveRun(activeRuns, run.id, {
              ...runContext,
              userId: req.auth.user.id,
            });
          },
          onRunFinished: (runId) => activeRuns.delete(runId),
          onUsage: (usage) => {
            usageTotals.inputTokens += tokenCount(
              usage?.inputTokens ?? usage?.prompt_tokens,
            );
            usageTotals.outputTokens += tokenCount(
              usage?.outputTokens ?? usage?.completion_tokens,
            );
            recordUsage(
              workspaceStore,
              workspaceId,
              req.auth.user.id,
              usage,
            );
          },
        };
        if (
          effectiveProviderConfig.configured &&
          effectiveProviderConfig.mode === "live" &&
          runtimeBody.options?.agentMode === "dag" &&
          !runtimeBody.options?.taskGraph
        ) {
          const planned = await createAndRunPlanner({
            workspaceStore,
            workspaceId,
            conversationId: conversation.id,
            prompt: body.message || parsedAttachmentInput.text,
            history,
            memory,
            attachmentContext: parsedAttachmentInput.text,
            providerConfig: effectiveProviderConfig,
            fetchImpl: context.fetchImpl,
            signal: controller.signal,
            timeoutMs: env.TANDEM_PLANNER_TIMEOUT_MS,
          });
          runtimeBody.options = {
            ...runtimeBody.options,
            taskGraph: planned.graph,
          };
          runtime.plannerRunId = planned.plannerRun.id;
          writeSseEvent(res, "planner", {
            plannerRunId: planned.plannerRun.id,
            status: planned.plannerRun.status,
            source: planned.plannerRun.source,
            taskCount: planned.graph.nodes.length,
          });
        }
        if (
          effectiveProviderConfig.configured &&
          effectiveProviderConfig.mode === "live"
        ) {
          if (runtimeBody.options?.taskGraph) {
            await multiAgentDagChatStream(runtimeBody, res, runtime);
          } else if (runtimeBody.options?.agentMode === "team") {
            await multiAgentChatStream(runtimeBody, res, runtime);
          } else {
            await liveChatStream(runtimeBody, res, runtime);
          }
        } else {
          await demoChatStream(runtimeBody, res, runtime);
        }
      } catch (error) {
        streamError = error;
        handleStreamingError(req, res, metrics, error, next);
      } finally {
        if (conversation && userMessage) {
          persistAssistantConversationMessage({
            workspaceStore,
            workspaceId: req.workspaceAccess.workspaceId,
            conversationId: conversation.id,
            run: startedRunId
              ? workspaceStore.getAgentRun(
                  req.workspaceAccess.workspaceId,
                  startedRunId,
                )
              : null,
            usage: usageTotals,
            error: streamError,
            logger,
          });
        }
        admission?.release();
      }
    },
  );

  router.get("/agent-workflows", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      workflows: workspaceStore.listAgentWorkflows(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.get("/agent-workflows/:id", requireWorkspace, (req, res) => {
    const workflow = workspaceStore.getAgentWorkflow(
      req.workspaceAccess.workspaceId,
      req.params.id,
    );
    if (!workflow) throw new ApiError(404, "Agent workflow not found.");
    res.json(workflow);
  });

  router.get("/agent-workflows/:id/events", requireWorkspace, (req, res) => {
    const workspaceId = req.workspaceAccess.workspaceId;
    const workflow = workspaceStore.getAgentWorkflow(
      workspaceId,
      req.params.id,
    );
    if (!workflow) throw new ApiError(404, "Agent workflow not found.");
    const query = parseRequest(workflowEventQuerySchema, req.query || {});
    res.json({
      workflowId: workflow.id,
      after: query.after || 0,
      events: workspaceStore.listAgentWorkflowEvents(
        workspaceId,
        workflow.id,
        query.after || 0,
        query.limit || 500,
      ),
    });
  });

  router.post(
    "/agent-workflows/:id/resume",
    requireWorkspace,
    requireOwner,
    async (req, res, next) => {
      let admission = null;
      try {
        const input = parseRequest(agentWorkflowResumeSchema, req.body || {});
        const workspaceId = req.workspaceAccess.workspaceId;
        const effectiveProviderConfig = resolveEffectiveProviderConfig(
          providerConfig,
          workspaceStore.getWorkspaceProviderState(workspaceId),
        );
        if (
          !effectiveProviderConfig.configured ||
          effectiveProviderConfig.mode !== "live"
        ) {
          throw new ApiError(
            503,
            "A configured live model provider is required to resume a DAG workflow.",
          );
        }
        const workflow = workspaceStore.getAgentWorkflow(
          workspaceId,
          req.params.id,
        );
        if (!workflow) throw new ApiError(404, "Agent workflow not found.");
        if (input.agentRunId && workflow.agentRunId !== input.agentRunId) {
          throw new ApiError(
            409,
            "The supplied agent run does not belong to this workflow.",
          );
        }
        admission = acquireStreamingAdmission(
          res,
          workspaceStore,
          env,
          "workflow",
          logger,
          metrics,
        );
        const resumed = workspaceStore.resumeAgentWorkflow(
          workspaceId,
          req.params.id,
        );
        const run = workspaceStore.getAgentRun(workspaceId, resumed.agentRunId);
        if (!run)
          throw new ApiError(404, "The workflow agent run was not found.");

        metrics.startSseStream(res, "workflow");
        prepareSse(res);
        const controller = new AbortController();
        bindDisconnect(req, res, controller);
        await resumeDurableAgentWorkflow(resumed.id, res, {
          env,
          signal: controller.signal,
          requestId: req.requestId,
          workspaceStore,
          workspaceId,
          userId: req.auth.user.id,
          repository: repositoryManager.getForWorkspace(workspaceId),
          providerConfig: effectiveProviderConfig,
          logger,
          fetchImpl: context.fetchImpl,
          timeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
          modelTimeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
          specialistTimeoutMs: env.TANDEM_SPECIALIST_TIMEOUT_MS,
          readyTimeoutMs: env.TANDEM_WORKER_READY_TIMEOUT_MS,
          maxModelRounds: env.TANDEM_MAX_MODEL_ROUNDS,
          maxToolCalls: env.TANDEM_MAX_TOOL_CALLS,
          workerRegistry,
          alreadyResumed: true,
          replayAfter: input.after || 0,
          onRunStarted: (workflowRun) =>
            registerActiveRun(activeRuns, workflowRun.id, {
              controller,
              workspaceId,
              userId: req.auth.user.id,
              kind: "agent-workflow",
            }),
          onRunFinished: (runId) => activeRuns.delete(runId),
          onUsage: (usage) =>
            recordUsage(workspaceStore, workspaceId, req.auth.user.id, usage),
        });
        workspaceStore.recordAuditEvent({
          workspaceId,
          actorUserId: req.auth.user.id,
          action: "agent_workflow.resumed",
          resourceType: "agent_workflow",
          resourceId: resumed.id,
          metadata: { after: input.after || 0 },
          requestId: req.requestId,
        });
      } catch (error) {
        handleStreamingError(req, res, metrics, error, next);
      } finally {
        admission?.release();
      }
    },
  );

  router.post(
    "/agent-workflows/:id/cancel",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(agentWorkflowCancelSchema, req.body || {});
      const workspaceId = req.workspaceAccess.workspaceId;
      const workflow = workspaceStore.cancelAgentWorkflow(
        workspaceId,
        req.params.id,
        input.reason || "Workflow cancelled.",
      );
      const active = workflow.agentRunId
        ? activeRuns.get(workflow.agentRunId)
        : null;
      if (
        active &&
        active.workspaceId === workspaceId &&
        !active.controller.signal.aborted
      ) {
        active.controller.abort();
      }
      workspaceStore.recordAuditEvent({
        workspaceId,
        actorUserId: req.auth.user.id,
        action: "agent_workflow.cancel_requested",
        resourceType: "agent_workflow",
        resourceId: workflow.id,
        metadata: { status: workflow.status },
        requestId: req.requestId,
      });
      res.json({ workflow });
    },
  );

  router.get("/workers", requireWorkspace, requireOwner, (req, res) => {
    res.json({
      workers: workspaceStore.listWorkers(req.workspaceAccess.workspaceId),
    });
  });

  router.post(
    "/workers/register",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(workerRegistrationSchema, req.body || {});
      const rawToken = randomBytes(32).toString("hex");
      const worker = workspaceStore.createWorker(
        req.workspaceAccess.workspaceId,
        {
          ...input,
          tokenHash: hashToken(rawToken),
        },
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "worker.registered",
        resourceType: "worker",
        resourceId: worker.id,
        metadata: {
          roles: worker.capabilities.roles,
          sandbox: worker.capabilities.sandbox,
        },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.status(201).json({ worker, token: rawToken });
    },
  );

  router.delete(
    "/workers/:workerId/signing-keys/:keyId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const workspaceId = req.workspaceAccess.workspaceId;
      const worker = workspaceStore.getWorkerById(
        workspaceId,
        req.params.workerId,
      );
      if (!worker) throw new ApiError(404, "Worker not found.");
      const revoked = workspaceStore.revokeWorkerSigningKey(
        workspaceId,
        worker.id,
        req.params.keyId,
      );
      if (!revoked) {
        throw new ApiError(404, "Active worker signing key not found.");
      }
      workspaceStore.recordAuditEvent({
        workspaceId,
        actorUserId: req.auth.user.id,
        action: "worker.signing_key_revoked",
        resourceType: "worker_signing_key",
        resourceId: req.params.keyId,
        metadata: { workerId: worker.id },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.json({ revoked: true });
    },
  );

  router.get(
    "/workers/:workerId/signing-keys",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const workspaceId = req.workspaceAccess.workspaceId;
      const worker = workspaceStore.getWorkerById(
        workspaceId,
        req.params.workerId,
      );
      if (!worker) throw new ApiError(404, "Worker not found.");
      setNoStore(res);
      res.json({
        signingKeys: workspaceStore.listWorkerSigningKeys(
          workspaceId,
          worker.id,
        ),
      });
    },
  );

  router.get(
    "/workers/:workerId/attestation",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const workspaceId = req.workspaceAccess.workspaceId;
      const worker = workspaceStore.getWorkerById(
        workspaceId,
        req.params.workerId,
      );
      if (!worker) throw new ApiError(404, "Worker not found.");
      setNoStore(res);
      res.json({
        attestation: workspaceStore.getCurrentWorkerAttestation(
          workspaceId,
          worker.id,
        ),
      });
    },
  );

  router.delete(
    "/workers/:workerId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const disabled = workspaceStore.disableWorker(
        req.workspaceAccess.workspaceId,
        req.params.workerId,
      );
      if (!disabled) throw new ApiError(404, "Worker not found.");
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "worker.disabled",
        resourceType: "worker",
        resourceId: req.params.workerId,
        requestId: req.requestId,
      });
      res.json({ disabled: true });
    },
  );

  router.post(
    "/workflows/:id/run",
    requireWorkspace,
    requireOwner,
    async (req, res, next) => {
      let admission = null;
      try {
        const body = parseRequest(workflowRunSchema, req.body || {});
        const workspaceId = req.workspaceAccess.workspaceId;
        const workflow = body.workflow;
        admission = acquireStreamingAdmission(
          res,
          workspaceStore,
          env,
          "workflow",
          logger,
          metrics,
        );
        const agentRun = workspaceStore.createAgentRun(workspaceId, {
          mode: providerConfig.configured ? providerConfig.mode : "demo",
          provider: providerConfig.provider,
          model: providerConfig.model,
          input: workflow.name,
        });
        const workflowRun = workspaceStore.createWorkflowRun(workspaceId, {
          workflowId: req.params.id,
          workflowName: workflow.name,
          trigger: body.trigger || workflow.trigger || "manual run",
          steps: workflow.steps,
          agentRunId: agentRun.id,
        });
        metrics.startSseStream(res, "workflow");
        prepareSse(res);
        const controller = new AbortController();
        registerActiveRun(activeRuns, agentRun.id, {
          controller,
          workspaceId,
          userId: req.auth.user.id,
          kind: "workflow",
          workflowRunId: workflowRun.id,
        });
        bindDisconnect(req, res, controller);
        let finalSteps = workflowRun.steps;
        try {
          await workflowRunStream(req.params.id, body, res, {
            env,
            signal: controller.signal,
            requestId: req.requestId,
            providerConfig,
            runId: workflowRun.id,
            agentRunId: agentRun.id,
            workspaceStore,
            workspaceId,
            repository: repositoryManager.getForWorkspace(workspaceId),
            fetchImpl: context.fetchImpl,
            timeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
            stepDelayScale: env.TANDEM_FAST_TIMING === "1" ? 0 : 1,
            onStep: ({ index, status }) => {
              finalSteps = workspaceStore.updateWorkflowStep(
                workspaceId,
                workflowRun.id,
                index,
                status,
              ).steps;
            },
            onComplete: ({ status, summary, toolCallCount = 0 }) => {
              workspaceStore.completeWorkflowRun(workspaceId, workflowRun.id, {
                status,
                result: summary,
              });
              workspaceStore.finishAgentRun(workspaceId, agentRun.id, {
                status,
                result: summary,
                toolCallCount,
              });
            },
            onUsage: (usage) =>
              recordUsage(workspaceStore, workspaceId, req.auth.user.id, usage),
          });
        } catch (error) {
          const cancelled = controller.signal.aborted;
          workspaceStore.completeWorkflowRun(workspaceId, workflowRun.id, {
            status: cancelled ? "cancelled" : "failed",
            result: errorMessage(error),
          });
          workspaceStore.finishAgentRun(workspaceId, agentRun.id, {
            status: cancelled ? "cancelled" : "failed",
            error: errorMessage(error),
          });
          throw error;
        } finally {
          activeRuns.delete(agentRun.id);
        }
        workspaceStore.recordAuditEvent({
          workspaceId,
          actorUserId: req.auth.user.id,
          action: "workflow.completed",
          resourceType: "workflow_run",
          resourceId: workflowRun.id,
          metadata: { workflowId: req.params.id, steps: finalSteps.length },
          requestId: req.requestId,
        });
      } catch (error) {
        handleStreamingError(req, res, metrics, error, next);
      } finally {
        admission?.release();
      }
    },
  );

  router.get("/workflows/:id/runs", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      runs: workspaceStore.listWorkflowRuns(
        req.workspaceAccess.workspaceId,
        req.params.id,
        query.limit,
      ),
    });
  });

  router.get("/workflow-runs", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      runs: workspaceStore.listWorkflowRuns(
        req.workspaceAccess.workspaceId,
        null,
        query.limit,
      ),
    });
  });

  router.get("/agent-runs", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    const conversationId =
      typeof req.query.conversationId === "string"
        ? req.query.conversationId.trim()
        : "";
    if (conversationId.length > 120) {
      throw new ApiError(400, "conversationId must not exceed 120 characters.");
    }
    res.json({
      runs: workspaceStore.listAgentRuns(
        req.workspaceAccess.workspaceId,
        conversationId || null,
        query.limit,
      ),
    });
  });

  router.get("/agent-runs/:runId", requireWorkspace, (req, res) => {
    const run = workspaceStore.getAgentRun(
      req.workspaceAccess.workspaceId,
      req.params.runId,
    );
    if (!run) throw new ApiError(404, "Agent run not found.");
    res.json(run);
  });

  router.post(
    "/agents/runs/:runId/cancel",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const run = activeRuns.get(req.params.runId);
      if (!run || run.workspaceId !== req.workspaceAccess.workspaceId) {
        throw new ApiError(404, "No active run matches that identifier.");
      }
      run.controller.abort();
      workspaceStore.recordAuditEvent({
        workspaceId: run.workspaceId,
        actorUserId: req.auth.user.id,
        action: "agent_run.cancel_requested",
        resourceType: "agent_run",
        resourceId: req.params.runId,
        metadata: { kind: run.kind },
        requestId: req.requestId,
      });
      res
        .status(202)
        .json({ cancellationRequested: true, runId: req.params.runId });
    },
  );

  router.post(
    "/knowledge",
    requireWorkspace,
    requireOwner,
    async (req, res) => {
      const input = parseRequest(knowledgeIngestSchema, req.body || {});
      const index = await semanticSearch.indexKnowledge(
        input.name,
        input.content,
      );
      const result = workspaceStore.ingestKnowledge(
        req.workspaceAccess.workspaceId,
        input,
        index,
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "knowledge.indexed",
        resourceType: "knowledge_item",
        resourceId: input.itemId,
        metadata: {
          chunks: result.chunks,
          embeddingProvider: result.retrieval.provider,
          fallback: result.retrieval.fallback,
        },
        requestId: req.requestId,
      });
      res.status(201).json(result);
    },
  );

  router.get("/knowledge/search", requireWorkspace, async (req, res) => {
    const query = String(req.query.q || "").trim();
    if (!query || query.length > 500) {
      throw new ApiError(
        400,
        "Search requires a query between 1 and 500 characters.",
      );
    }
    const retrieval = await semanticSearch.searchQuery(query);
    res.json({
      results: workspaceStore.searchKnowledge(
        req.workspaceAccess.workspaceId,
        query,
        req.query.limit,
        retrieval,
      ),
      retrieval: retrieval.retrieval,
    });
  });

  router.delete(
    "/knowledge/:itemId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const deleted = workspaceStore.deleteKnowledge(
        req.workspaceAccess.workspaceId,
        req.params.itemId,
      );
      if (!deleted) throw new ApiError(404, "Knowledge item not found.");
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "knowledge.deleted",
        resourceType: "knowledge_item",
        resourceId: req.params.itemId,
        requestId: req.requestId,
      });
      res.json({ deleted: true });
    },
  );

  router.get("/repository/tree", requireWorkspace, async (req, res) => {
    res.json(
      await repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).listTree(),
    );
  });

  router.get("/repository/file", requireWorkspace, async (req, res) => {
    res.json(
      await repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).readFile(String(req.query.path || "")),
    );
  });

  router.get("/repository/search", requireWorkspace, async (req, res) => {
    res.json(
      await repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).search(String(req.query.q || ""), req.query.limit),
    );
  });

  router.get("/repository/quota", requireWorkspace, async (req, res) => {
    res.json(
      await repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).getQuota(),
    );
  });

  router.get("/repository/proposals", requireWorkspace, (req, res) => {
    res.json({
      proposals: repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).listProposals(req.workspaceAccess.workspaceId, {
        requestId: req.requestId,
      }),
    });
  });

  router.post(
    "/repository/proposals",
    requireWorkspace,
    requireOwner,
    async (req, res) => {
      const input = parseRequest(repositoryProposalSchema, req.body || {});
      const repository = repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      );
      const proposal = await repository.proposeFiles(
        req.workspaceAccess.workspaceId,
        input.files,
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "repository.proposal_created",
        resourceType: "repository_proposal",
        resourceId: proposal.id,
        metadata: { fileCount: proposal.files.length },
        requestId: req.requestId,
      });
      applyQuotaHeaders(res, await repository.getQuota());
      res.status(201).json(proposal);
    },
  );

  router.get("/repository/proposals/:id", requireWorkspace, (req, res) => {
    res.json(
      repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).getProposal(req.workspaceAccess.workspaceId, req.params.id, {
        requestId: req.requestId,
      }),
    );
  });

  router.post(
    "/repository/proposals/:id/apply",
    requireWorkspace,
    requireOwner,
    async (req, res) => {
      const input = parseRequest(proposalApprovalSchema, req.body || {});
      const repository = repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      );
      const result = repository.applyProposal(
        req.workspaceAccess.workspaceId,
        req.params.id,
        {
          approved: input.approved,
          approvedBy: req.auth.user.id,
          requestId: req.requestId,
        },
      );
      applyQuotaHeaders(res, await repository.getQuota());
      res.json(result);
    },
  );

  router.post(
    "/repository/proposals/:id/reject",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const result = repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).rejectProposal(req.workspaceAccess.workspaceId, req.params.id, {
        approvedBy: req.auth.user.id,
        requestId: req.requestId,
      });
      res.json(result);
    },
  );

  router.get("/audit-events", requireWorkspace, requireOwner, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      events: workspaceStore.listAuditEvents(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.get("/usage", requireWorkspace, requireOwner, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      summary: workspaceStore.getUsageSummary(req.workspaceAccess.workspaceId),
      events: workspaceStore.listUsageEvents(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.get("/metrics", (req, res) => {
    const allowed = adminEmails(env);
    if (
      !allowed.length ||
      !allowed.includes(req.auth.user.email.toLowerCase())
    ) {
      throw new ApiError(403, "Operator metrics access is required.");
    }
    res
      .type("text/plain; version=0.0.4")
      .send(
        metrics.renderPrometheus(workspaceStore.getRuntimeMetricsSnapshot()),
      );
  });
}

function requestContext({ env, logger, metrics }) {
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

function securityHeaders({ env }) {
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

function corsPolicy({ env }) {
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

function requireWorkspace(req, _res, next) {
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

function issueSession(workspaceStore, user, req, res, env, identity = {}) {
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

function publicSession(session) {
  return {
    expiresAt: session.expiresAt,
    createdAt: session.createdAt || null,
    mfaVerifiedAt: session.mfaVerifiedAt || null,
    reauthenticatedAt: session.reauthenticatedAt || null,
  };
}

function publicMfaStatus(mfa) {
  return {
    enabled: Boolean(mfa?.enabledAt),
    enabledAt: mfa?.enabledAt || null,
    pending: Boolean(mfa?.pendingExpiresAt && !mfa?.enabledAt),
    pendingExpiresAt:
      !mfa?.enabledAt && mfa?.pendingExpiresAt ? mfa.pendingExpiresAt : null,
  };
}

function verifyUserMfaCode(workspaceStore, userId, code, env) {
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

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    createdAt: user.createdAt,
  };
}

function prepareSse(res) {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
}

function acquireStreamingAdmission(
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

function bindDisconnect(req, res, controller) {
  const abort = () => {
    if (!res.writableEnded && !controller.signal.aborted) controller.abort();
  };
  req.on("aborted", abort);
  res.on("close", abort);
}

function registerActiveRun(activeRuns, runId, details) {
  activeRuns.set(runId, { ...details, startedAt: Date.now() });
}

function createWorkerRegistry() {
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

async function terminateChild(child, timeoutMs) {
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

async function waitForActiveRuns(activeRuns, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (activeRuns.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(() => resolve(undefined), 25));
  }
}

function recordUsage(workspaceStore, workspaceId, userId, usage) {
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

function conversationTitle(message, attachments = []) {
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

function conversationAttachmentMetadata(attachments) {
  return (Array.isArray(attachments) ? attachments : []).map((attachment) => ({
    id: attachment.id || null,
    name: attachment.name || "attachment",
    type: attachment.type || "application/octet-stream",
    size: Number.isFinite(Number(attachment.size))
      ? Number(attachment.size)
      : null,
    source: attachment.source || null,
    hasInlineData: Boolean(attachment.dataUrl),
    hasInlineContent: Boolean(attachment.content),
    kind: attachment.kind || "file",
    detectedType:
      attachment.detectedType || attachment.type || "application/octet-stream",
    parseStatus: attachment.status || "unknown",
    decodedBytes: Number.isFinite(Number(attachment.decodedBytes))
      ? Number(attachment.decodedBytes)
      : null,
    truncated: Boolean(attachment.truncated),
    omitted: Boolean(attachment.omitted),
    reason: attachment.reason ? String(attachment.reason).slice(0, 1_000) : null,
  }));
}

function persistAssistantConversationMessage({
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

function tokenCount(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(number));
}

function repositoryForRequest(repositoryManager, workspaceId) {
  const repository = repositoryManager.getForWorkspace(workspaceId);
  if (!repository) throw new ApiError(404, "Workspace repository not found.");
  return repository;
}

function applyQuotaHeaders(res, quota) {
  res.setHeader("X-Repository-File-Limit", String(quota.maxFiles));
  res.setHeader("X-Repository-Byte-Limit", String(quota.maxBytes));
  res.setHeader("X-Repository-File-Count", String(quota.fileCount));
  res.setHeader("X-Repository-Bytes", String(quota.totalBytes));
}

function handleStreamingError(req, res, metrics, error, next) {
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

function isProviderError(error) {
  for (let current = error; current; current = current.cause) {
    if (current instanceof ModelProviderError) return true;
  }
  return false;
}

function errorHandler({ logger, metrics }) {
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
      error instanceof ApiError &&
      error.details &&
      typeof error.details === "object"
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

function normalizeStatus(error) {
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

function errorCode(status, error) {
  if (status === 413) return "payload_too_large";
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

function errorMessage(error) {
  return error instanceof Error && error.message
    ? error.message.slice(0, 1_000)
    : "The request failed.";
}

function adminEmails(env) {
  return String(env.TANDEM_ADMIN_EMAILS || env.TANDEM_OPERATOR_EMAILS || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function adminOrigins(env) {
  return String(env.TANDEM_ALLOWED_ORIGINS || env.TANDEM_CORS_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function housekeepingOptions(env) {
  return {
    workflowRetentionDays: env.TANDEM_WORKFLOW_RETENTION_DAYS,
    agentRetentionDays: env.TANDEM_AGENT_RETENTION_DAYS,
    knowledgeRetentionDays: env.TANDEM_KNOWLEDGE_RETENTION_DAYS,
    proposalRetentionDays: env.TANDEM_PROPOSAL_RETENTION_DAYS,
    auditRetentionDays: env.TANDEM_AUDIT_RETENTION_DAYS,
    usageRetentionDays: env.TANDEM_USAGE_RETENTION_DAYS,
  };
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function normalizeBodyLimit(value, fallback) {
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

function externalCollectorId(userId) {
  return `external-user:${hashToken(String(userId)).slice(0, 48)}`;
}

function publicRateLimitKey(req) {
  return `public:${req.ip || req.socket?.remoteAddress || "unknown"}`;
}

function isPublicRequestPath(pathname) {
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
