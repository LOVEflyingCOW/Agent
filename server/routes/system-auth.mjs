import { randomBytes } from "node:crypto";
import path from "node:path";
import { ApiError } from "../database.mjs";
import { clearAuthCookies, hashPassword, hashToken, loginMfaSchema, loginSchema, mfaCodeSchema, reauthenticationSchema, registerSchema, requireRecentReauthentication, setNoStore, verifyPassword } from "../auth.mjs";
import { buildTotpUri, createRecoveryCodes, decryptTotpSecret, encryptTotpSecret, generateTotpSecret, verifyTotpCode } from "../mfa.mjs";
import { openApiDocument } from "../openapi.mjs";
import { publicRuntimeMetadata } from "../provider.mjs";
import { parseRequest } from "../validation.mjs";
import { issueSession, publicSession, publicMfaStatus, verifyUserMfaCode, publicUser, clampInteger } from "../app-support.mjs";

export function registerSystemAuthRoutes(router, context) {
  const { env, workspaceStore, providerConfig } = context;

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
}
