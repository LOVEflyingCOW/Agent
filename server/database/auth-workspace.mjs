import {
  ApiError,
  assertRepositoryKey,
  assertWorkspaceId,
  assertWorkspaceState,
  boundedJson,
  clampInteger,
  isUniqueConstraint,
  mapUser,
  mapWorkspaceSummary,
  normalizeEmail,
  normalizeWorkspaceRole,
  normalizedWorkspaceId,
  optionalString,
  parseJson,
  parseStoredTimestamp,
  randomUUID,
  requiredHash,
  requiredIsoDate,
  requiredString,
  sqliteText,
} from "./helpers.mjs";

export function implCountUsers(store) {
  return Number(
    store.db.prepare("SELECT COUNT(*) AS count FROM users").get()?.count || 0,
  );
}

export function implCreateUser(store, input) {
  const email = normalizeEmail(input?.email);
  const displayName = requiredString(input?.displayName, "displayName", 80);
  const passwordHash = requiredString(
    input?.passwordHash,
    "passwordHash",
    500,
  );
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    store.db
      .prepare(
        `INSERT INTO users
          (id, email, display_name, password_hash, created_at, updated_at, disabled_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, email, displayName, passwordHash, now, now);
  } catch (error) {
    if (isUniqueConstraint(error)) {
      throw new ApiError(
        409,
        "An account already exists for this email address.",
      );
    }
    throw error;
  }
  return store.getUser(id);
}

export function implGetUser(store, userId) {
  const id = requiredString(userId, "userId", 80);
  const row = store.db
    .prepare(
      `SELECT id, email, display_name, created_at, updated_at, disabled_at
       FROM users
       WHERE id = ?`,
    )
    .get(id);
  return row ? mapUser(row) : null;
}

export function implGetUserCredentials(store, email) {
  const normalized = normalizeEmail(email);
  const row = store.db
    .prepare(
      `SELECT id, email, display_name, password_hash, created_at, updated_at,
              disabled_at
       FROM users
       WHERE email = ? COLLATE NOCASE`,
    )
    .get(normalized);
  return row ? { ...mapUser(row), passwordHash: row.password_hash } : null;
}

export function implCreateSession(store, input) {
  const userId = requiredString(input?.userId, "userId", 80);
  const sessionHash = requiredHash(input?.sessionHash, "sessionHash");
  const csrfHash = requiredHash(input?.csrfHash, "csrfHash");
  const expiresAt = requiredIsoDate(input?.expiresAt, "expiresAt");
  const mfaVerifiedAt = input?.mfaVerifiedAt
    ? requiredIsoDate(input.mfaVerifiedAt, "mfaVerifiedAt").toISOString()
    : null;
  const reauthenticatedAt = input?.reauthenticatedAt
    ? requiredIsoDate(
        input.reauthenticatedAt,
        "reauthenticatedAt",
      ).toISOString()
    : null;
  const now = new Date().toISOString();
  const id = sessionHash;
  store.db
    .prepare(
      `INSERT INTO sessions
        (id, user_id, csrf_hash, created_at, expires_at, last_seen_at,
         revoked_at, user_agent, ip_address, mfa_verified_at,
         reauthenticated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    )
    .run(
      id,
      userId,
      csrfHash,
      now,
      expiresAt.toISOString(),
      now,
      optionalString(input?.userAgent, 500),
      optionalString(input?.ipAddress, 120),
      mfaVerifiedAt,
      reauthenticatedAt,
    );
  return {
    id,
    userId,
    csrfHash,
    createdAt: now,
    expiresAt: expiresAt.toISOString(),
    mfaVerifiedAt,
    reauthenticatedAt,
  };
}

export function implGetSession(store, sessionHash) {
  const hash = requiredHash(sessionHash, "sessionHash");
  const now = new Date().toISOString();
  const row = store.db
    .prepare(
      `SELECT s.id, s.user_id, s.csrf_hash, s.created_at, s.expires_at,
              s.last_seen_at, s.mfa_verified_at, s.reauthenticated_at,
              u.email, u.display_name, u.disabled_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ?
         AND s.revoked_at IS NULL
         AND s.expires_at > ?
         AND u.disabled_at IS NULL`,
    )
    .get(hash, now);
  if (!row) return null;

  if (
    Date.now() -
      parseStoredTimestamp(row.last_seen_at, "session last_seen_at") >
    5 * 60 * 1000
  ) {
    store.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?")
      .run(now, row.id);
  }
  return {
    id: row.id,
    userId: row.user_id,
    csrfHash: row.csrf_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    mfaVerifiedAt: row.mfa_verified_at,
    reauthenticatedAt: row.reauthenticated_at,
    email: row.email,
    displayName: row.display_name,
  };
}

export function implRevokeSession(store, sessionHash) {
  const hash = requiredHash(sessionHash, "sessionHash");
  const result = store.db
    .prepare(
      `UPDATE sessions
       SET revoked_at = ?
       WHERE id = ? AND revoked_at IS NULL`,
    )
    .run(new Date().toISOString(), hash);
  return result.changes > 0;
}

export function implMarkSessionReauthenticated(store, sessionHash, mfaVerified = false) {
  const hash = requiredHash(sessionHash, "sessionHash");
  const now = new Date().toISOString();
  const result = store.db
    .prepare(
      `UPDATE sessions
       SET mfa_verified_at = CASE
             WHEN ? = 1 THEN COALESCE(mfa_verified_at, ?)
             ELSE mfa_verified_at
           END,
           reauthenticated_at = ?
       WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`,
    )
    .run(mfaVerified ? 1 : 0, now, now, hash, now);
  if (!result.changes) {
    throw new ApiError(401, "The session is invalid or has expired.");
  }
  return now;
}

export function implRevokeOtherSessions(store, userId, currentSessionHash) {
  const id = requiredString(userId, "userId", 80);
  const current = requiredHash(currentSessionHash, "sessionHash");
  const result = store.db
    .prepare(
      `UPDATE sessions
       SET revoked_at = ?
       WHERE user_id = ? AND id <> ? AND revoked_at IS NULL`,
    )
    .run(new Date().toISOString(), id, current);
  return result.changes;
}

export function implRevokeAllUserSessions(store, userId, exceptSessionHash = null) {
  const id = requiredString(userId, "userId", 80);
  const except =
    exceptSessionHash === null
      ? null
      : requiredHash(exceptSessionHash, "sessionHash");
  const result = except
    ? store.db
        .prepare(
          `UPDATE sessions
           SET revoked_at = ?
           WHERE user_id = ? AND id <> ? AND revoked_at IS NULL`,
        )
        .run(new Date().toISOString(), id, except)
    : store.db
        .prepare(
          `UPDATE sessions
           SET revoked_at = ?
           WHERE user_id = ? AND revoked_at IS NULL`,
        )
        .run(new Date().toISOString(), id);
  return result.changes;
}

export function implGetUserMfaTotp(store, userId) {
  const id = requiredString(userId, "userId", 80);
  const row = store.db
    .prepare(
      `SELECT user_id, secret_ciphertext, pending_expires_at, enabled_at,
              last_used_step, created_at, updated_at
       FROM user_mfa_totp
       WHERE user_id = ?`,
    )
    .get(id);
  return row
    ? {
        userId: row.user_id,
        secretCiphertext: row.secret_ciphertext,
        pendingExpiresAt: row.pending_expires_at,
        enabledAt: row.enabled_at,
        lastUsedStep:
          row.last_used_step === null ? null : Number(row.last_used_step),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }
    : null;
}

export function implSavePendingUserMfaTotp(store, userId, secretCiphertext, pendingExpiresAt) {
  const id = requiredString(userId, "userId", 80);
  const secret = requiredString(secretCiphertext, "secretCiphertext", 2_000);
  const expiresAt = requiredIsoDate(
    pendingExpiresAt,
    "pendingExpiresAt",
  ).toISOString();
  const existing = store.getUserMfaTotp(id);
  if (existing?.enabledAt) {
    throw new ApiError(409, "TOTP is already enabled for this account.");
  }
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO user_mfa_totp
        (user_id, secret_ciphertext, pending_expires_at, enabled_at,
         last_used_step, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         secret_ciphertext = excluded.secret_ciphertext,
         pending_expires_at = excluded.pending_expires_at,
         enabled_at = NULL,
         last_used_step = NULL,
         updated_at = excluded.updated_at`,
    )
    .run(id, secret, expiresAt, now, now);
  return store.getUserMfaTotp(id);
}

export function implActivateUserMfaTotp(store, userId, lastUsedStep, recoveryCodeHashes) {
  const id = requiredString(userId, "userId", 80);
  const step = Number(lastUsedStep);
  if (!Number.isSafeInteger(step) || step < 0) {
    throw new ApiError(400, "The TOTP counter is invalid.");
  }
  if (!Array.isArray(recoveryCodeHashes) || !recoveryCodeHashes.length) {
    throw new ApiError(400, "Recovery codes are required.");
  }
  const hashes = recoveryCodeHashes.map((hash) =>
    requiredHash(hash, "recoveryCodeHash"),
  );
  const now = new Date().toISOString();
  return store.withTransaction(() => {
    const result = store.db
      .prepare(
        `UPDATE user_mfa_totp
         SET enabled_at = ?, pending_expires_at = NULL, last_used_step = ?,
             updated_at = ?
         WHERE user_id = ? AND enabled_at IS NULL
           AND pending_expires_at > ?`,
      )
      .run(now, step, now, id, now);
    if (!result.changes) {
      throw new ApiError(
        409,
        "The TOTP enrollment challenge is missing or has expired.",
      );
    }
    store.db
      .prepare("DELETE FROM mfa_recovery_codes WHERE user_id = ?")
      .run(id);
    const insert = store.db.prepare(
      `INSERT INTO mfa_recovery_codes
        (id, user_id, code_hash, created_at, used_at)
       VALUES (?, ?, ?, ?, NULL)`,
    );
    for (const hash of hashes) {
      insert.run(randomUUID(), id, hash, now);
    }
    return store.getUserMfaTotp(id);
  });
}

export function implReplaceMfaRecoveryCodes(store, userId, recoveryCodeHashes) {
  const id = requiredString(userId, "userId", 80);
  if (!Array.isArray(recoveryCodeHashes) || !recoveryCodeHashes.length) {
    throw new ApiError(400, "Recovery codes are required.");
  }
  const hashes = recoveryCodeHashes.map((hash) =>
    requiredHash(hash, "recoveryCodeHash"),
  );
  const now = new Date().toISOString();
  return store.withTransaction(() => {
    const mfa = store.getUserMfaTotp(id);
    if (!mfa?.enabledAt) {
      throw new ApiError(409, "TOTP is not enabled for this account.");
    }
    store.db
      .prepare("DELETE FROM mfa_recovery_codes WHERE user_id = ?")
      .run(id);
    const insert = store.db.prepare(
      `INSERT INTO mfa_recovery_codes
        (id, user_id, code_hash, created_at, used_at)
       VALUES (?, ?, ?, ?, NULL)`,
    );
    for (const hash of hashes) insert.run(randomUUID(), id, hash, now);
    return hashes.length;
  });
}

export function implDisableUserMfaTotp(store, userId) {
  const id = requiredString(userId, "userId", 80);
  return store.withTransaction(() => {
    const mfa = store.db
      .prepare("DELETE FROM user_mfa_totp WHERE user_id = ?")
      .run(id);
    const recovery = store.db
      .prepare("DELETE FROM mfa_recovery_codes WHERE user_id = ?")
      .run(id);
    return {
      disabled: mfa.changes > 0,
      recoveryCodesDeleted: recovery.changes,
    };
  });
}

export function implConsumeMfaTotpStep(store, userId, step) {
  const id = requiredString(userId, "userId", 80);
  const counter = Number(step);
  if (!Number.isSafeInteger(counter) || counter < 0) return false;
  const result = store.db
    .prepare(
      `UPDATE user_mfa_totp
       SET last_used_step = ?, updated_at = ?
       WHERE user_id = ? AND enabled_at IS NOT NULL
         AND (last_used_step IS NULL OR last_used_step < ?)`,
    )
    .run(counter, new Date().toISOString(), id, counter);
  return result.changes > 0;
}

export function implConsumeMfaRecoveryCode(store, userId, codeHash) {
  const id = requiredString(userId, "userId", 80);
  const hash = requiredHash(codeHash, "codeHash");
  const result = store.db
    .prepare(
      `UPDATE mfa_recovery_codes
       SET used_at = ?
       WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`,
    )
    .run(new Date().toISOString(), id, hash);
  return result.changes > 0;
}

export function implCreateMfaLoginChallenge(store, userId, tokenHash, expiresAt) {
  const id = requiredString(userId, "userId", 80);
  const hash = requiredHash(tokenHash, "tokenHash");
  const expiry = requiredIsoDate(expiresAt, "expiresAt").toISOString();
  const challengeId = randomUUID();
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO mfa_login_challenges
        (id, user_id, token_hash, attempts, created_at, expires_at,
         consumed_at)
       VALUES (?, ?, ?, 0, ?, ?, NULL)`,
    )
    .run(challengeId, id, hash, now, expiry);
  return {
    id: challengeId,
    userId: id,
    createdAt: now,
    expiresAt: expiry,
  };
}

export function implVerifyMfaLoginChallenge(store, tokenHash, verifier) {
  const hash = requiredHash(tokenHash, "tokenHash");
  if (typeof verifier !== "function") {
    throw new ApiError(400, "An MFA challenge verifier is required.");
  }
  return store.withTransaction(() => {
    const now = new Date().toISOString();
    const row = store.db
      .prepare(
        `SELECT id, user_id, attempts, expires_at, consumed_at
         FROM mfa_login_challenges
         WHERE token_hash = ?`,
      )
      .get(hash);
    if (
      !row ||
      row.consumed_at ||
      sqliteText(row.expires_at, "MFA challenge expires_at") <= now ||
      Number(row.attempts) >= 5
    ) {
      return { ok: false, reason: "invalid_or_expired" };
    }
    const result = verifier({
      challengeId: row.id,
      userId: row.user_id,
    });
    if (!result?.ok) {
      store.db
        .prepare(
          `UPDATE mfa_login_challenges
           SET attempts = attempts + 1
           WHERE id = ?`,
        )
        .run(row.id);
      return {
        ok: false,
        reason: result?.reason || "invalid_code",
        remainingAttempts: Math.max(0, 4 - Number(row.attempts)),
      };
    }
    store.db
      .prepare("UPDATE mfa_login_challenges SET consumed_at = ? WHERE id = ?")
      .run(now, row.id);
    return {
      ok: true,
      userId: row.user_id,
      challengeId: row.id,
      value: result.value ?? result,
    };
  });
}

export function implCleanupExpiredMfaChallenges(store) {
  const now = new Date().toISOString();
  return store.db
    .prepare(
      `DELETE FROM mfa_login_challenges
       WHERE expires_at <= ? OR consumed_at IS NOT NULL`,
    )
    .run(now).changes;
}

export function implCleanupExpiredSessions(store) {
  const cutoff = new Date().toISOString();
  return store.db
    .prepare(
      `DELETE FROM sessions
       WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)`,
    )
    .run(cutoff, cutoff).changes;
}

export function implListWorkspacesForUser(store, userId) {
  const id = requiredString(userId, "userId", 80);
  return store.db
    .prepare(
      `SELECT w.id, w.name, w.revision, w.created_at, w.updated_at,
              m.role, w.repository_key
       FROM workspaces w
       JOIN workspace_members m ON m.workspace_id = w.id
       WHERE m.user_id = ? AND w.deleted_at IS NULL
       ORDER BY w.updated_at DESC`,
    )
    .all(id)
    .map(mapWorkspaceSummary);
}

export function implGetWorkspaceMembership(store, workspaceId, userId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(userId, "userId", 80);
  const row = store.db
    .prepare(
      `SELECT m.workspace_id, m.user_id, m.role, m.created_at,
              w.name, w.repository_key
       FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.workspace_id = ? AND m.user_id = ?
         AND w.deleted_at IS NULL`,
    )
    .get(workspaceId, id);
  return row
    ? {
        workspaceId: row.workspace_id,
        userId: row.user_id,
        role: row.role,
        name: row.name,
        repositoryKey: row.repository_key,
        createdAt: row.created_at,
      }
    : null;
}

export function implListWorkspaceMembers(store, workspaceId) {
  assertWorkspaceId(workspaceId);
  return store.db
    .prepare(
      `SELECT m.workspace_id, m.user_id, m.role, m.created_at,
              u.email, u.display_name
       FROM workspace_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ?
       ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, m.created_at`,
    )
    .all(workspaceId)
    .map((row) => ({
      workspaceId: row.workspace_id,
      userId: row.user_id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      createdAt: row.created_at,
    }));
}

export function implAddWorkspaceMember(store, workspaceId, userId, role) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(userId, "userId", 80);
  const normalizedRole = normalizeWorkspaceRole(role);
  if (!store.getUser(id)) {
    throw new ApiError(404, "User not found.");
  }
  try {
    store.db
      .prepare(
        `INSERT INTO workspace_members
          (workspace_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(workspaceId, id, normalizedRole, new Date().toISOString());
  } catch (error) {
    if (isUniqueConstraint(error)) {
      throw new ApiError(409, "The user is already a workspace member.");
    }
    throw error;
  }
  return store.getWorkspaceMembership(workspaceId, id);
}

export function implRemoveWorkspaceMember(store, workspaceId, userId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(userId, "userId", 80);
  return store.withTransaction(() => {
    const membership = store.getWorkspaceMembership(workspaceId, id);
    if (!membership) return false;
    if (membership.role === "owner") {
      const owners = store.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM workspace_members
           WHERE workspace_id = ? AND role = 'owner'`,
        )
        .get(workspaceId);
      if (Number(owners?.count || 0) <= 1) {
        throw new ApiError(
          409,
          "A workspace must retain at least one owner.",
        );
      }
    }
    const result = store.db
      .prepare(
        `DELETE FROM workspace_members
         WHERE workspace_id = ? AND user_id = ?`,
      )
      .run(workspaceId, id);
    return result.changes > 0;
  });
}

export function implClaimLegacyWorkspaces(store, userId) {
  const id = requiredString(userId, "userId", 80);
  return store.withTransaction(() => {
    const rows = store.db
      .prepare(
        `SELECT w.id
         FROM workspaces w
         LEFT JOIN workspace_members m ON m.workspace_id = w.id
         WHERE m.workspace_id IS NULL AND w.deleted_at IS NULL`,
      )
      .all();
    const insert = store.db.prepare(
      `INSERT INTO workspace_members
        (workspace_id, user_id, role, created_at)
       VALUES (?, ?, 'owner', ?)`,
    );
    const now = new Date().toISOString();
    for (const row of rows) insert.run(row.id, id, now);
    return rows.map((row) => row.id);
  });
}

export function implCreateWorkspace(store, input) {
  const state = input?.state;
  assertWorkspaceState(state);
  const ownerUserId = requiredString(input?.ownerUserId, "ownerUserId", 80);
  const workspaceId = input?.id
    ? normalizedWorkspaceId(input.id)
    : `ws-${crypto.randomUUID().replaceAll("-", "")}`;
  const name = requiredString(input?.name ?? "Workspace", "name", 120);
  const repositoryKey = input?.repositoryKey
    ? assertRepositoryKey(input.repositoryKey)
    : `ws-${crypto.randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  const serialized = JSON.stringify(state);

  try {
    return store.withTransaction(() => {
      store.db
        .prepare(
          `INSERT INTO workspaces
            (id, state_json, revision, created_at, updated_at, name,
             repository_key, deleted_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, NULL)`,
        )
        .run(workspaceId, serialized, now, now, name, repositoryKey);
      store.db
        .prepare(
          `INSERT INTO workspace_members
            (workspace_id, user_id, role, created_at)
           VALUES (?, ?, 'owner', ?)`,
        )
        .run(workspaceId, ownerUserId, now);
      return store.get(workspaceId);
    });
  } catch (error) {
    if (isUniqueConstraint(error)) {
      throw new ApiError(409, "That workspace identifier is already in use.");
    }
    throw error;
  }
}

export function implRecordAuditEvent(store, input) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO audit_log
        (id, workspace_id, actor_user_id, action, resource_type, resource_id,
         metadata_json, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input?.workspaceId ? assertWorkspaceId(input.workspaceId) : null,
      optionalString(input?.actorUserId, 80),
      requiredString(input?.action, "action", 120),
      requiredString(input?.resourceType, "resourceType", 80),
      optionalString(input?.resourceId, 160),
      boundedJson(input?.metadata ?? {}),
      optionalString(input?.requestId, 120),
      now,
    );
  return { id, createdAt: now };
}

export function implListAuditEvents(store, workspaceId, limit = 50) {
  assertWorkspaceId(workspaceId);
  return store.db
    .prepare(
      `SELECT id, workspace_id, actor_user_id, action, resource_type,
              resource_id, metadata_json, request_id, created_at
       FROM audit_log
       WHERE workspace_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(workspaceId, clampInteger(limit, 1, 200, 50))
    .map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      actorUserId: row.actor_user_id,
      action: row.action,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      metadata: parseJson(row.metadata_json, {}),
      requestId: row.request_id,
      createdAt: row.created_at,
    }));
}

export function implListAuditEventsForUser(store, userId, limit = 50) {
  const id = requiredString(userId, "userId", 80);
  return store.db
    .prepare(
      `SELECT id, workspace_id, actor_user_id, action, resource_type,
              resource_id, metadata_json, request_id, created_at
       FROM audit_log
       WHERE actor_user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(id, clampInteger(limit, 1, 200, 50))
    .map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      actorUserId: row.actor_user_id,
      action: row.action,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      metadata: parseJson(row.metadata_json, {}),
      requestId: row.request_id,
      createdAt: row.created_at,
    }));
}

export function implRecordUsageEvent(store, input) {
  const id = crypto.randomUUID();
  store.db
    .prepare(
      `INSERT INTO usage_events
        (id, workspace_id, user_id, provider, model, input_tokens,
         output_tokens, total_tokens, estimated_cost_micros, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      assertWorkspaceId(input?.workspaceId),
      requiredString(input?.userId, "userId", 80),
      requiredString(input?.provider, "provider", 80),
      requiredString(input?.model, "model", 160),
      clampInteger(input?.inputTokens, 0, Number.MAX_SAFE_INTEGER, 0),
      clampInteger(input?.outputTokens, 0, Number.MAX_SAFE_INTEGER, 0),
      clampInteger(input?.totalTokens, 0, Number.MAX_SAFE_INTEGER, 0),
      clampInteger(input?.estimatedCostMicros, 0, Number.MAX_SAFE_INTEGER, 0),
      new Date().toISOString(),
    );
  return { id };
}

export function implListUsageEvents(store, workspaceId, limit = 50) {
  assertWorkspaceId(workspaceId);
  return store.db
    .prepare(
      `SELECT id, provider, model, input_tokens, output_tokens, total_tokens,
              estimated_cost_micros, created_at
       FROM usage_events
       WHERE workspace_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(workspaceId, clampInteger(limit, 1, 200, 50))
    .map((row) => ({
      id: row.id,
      provider: row.provider,
      model: row.model,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      totalTokens: row.total_tokens,
      estimatedCostMicros: row.estimated_cost_micros,
      createdAt: row.created_at,
    }));
}

export function implGetUsageSummary(store, workspaceId) {
  assertWorkspaceId(workspaceId);
  const row = store.db
    .prepare(
      `SELECT COUNT(*) AS event_count,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(estimated_cost_micros), 0) AS estimated_cost_micros
       FROM usage_events
       WHERE workspace_id = ?`,
    )
    .get(workspaceId);
  return {
    eventCount: Number(row?.event_count || 0),
    inputTokens: Number(row?.input_tokens || 0),
    outputTokens: Number(row?.output_tokens || 0),
    totalTokens: Number(row?.total_tokens || 0),
    estimatedCostMicros: Number(row?.estimated_cost_micros || 0),
  };
}

export function implReconcileInterruptedRuns(store) {
  const now = new Date().toISOString();
  const error = "Run interrupted by a workspace restart.";
  return store.withTransaction(() => {
    const workflowRows = store.db
      .prepare(
        `SELECT id, steps_json
         FROM workflow_runs
         WHERE status = 'running' AND deleted_at IS NULL`,
      )
      .all();
    const updateWorkflow = store.db.prepare(
      `UPDATE workflow_runs
       SET status = 'cancelled', steps_json = ?, completed_at = ?
       WHERE id = ? AND status = 'running' AND deleted_at IS NULL`,
    );
    for (const row of workflowRows) {
      let steps = [];
      let parsedSteps = false;
      try {
        const parsed = parseJson(
          sqliteText(row.steps_json, "workflow steps_json"),
          null,
        );
        if (Array.isArray(parsed)) {
          steps = parsed;
          parsedSteps = true;
        }
      } catch {
        // Preserve malformed step data while still closing the stale run.
      }
      const nextSteps = steps.map((step) =>
        step &&
        typeof step === "object" &&
        (step.status === "queued" || step.status === "running")
          ? { ...step, status: "cancelled" }
          : step,
      );
      updateWorkflow.run(
        parsedSteps ? JSON.stringify(nextSteps) : row.steps_json,
        now,
        row.id,
      );
    }

    const agentRuns = store.db
      .prepare(
        `UPDATE agent_runs
         SET status = 'cancelled', error = COALESCE(error, ?), completed_at = ?
         WHERE status = 'running'
           AND deleted_at IS NULL
           AND id NOT IN (
             SELECT agent_run_id
             FROM agent_workflows
             WHERE agent_run_id IS NOT NULL
               AND status IN ('running', 'interrupted')
           )`,
      )
      .run(error, now).changes;
    const toolTraces = store.db
      .prepare(
        `UPDATE tool_traces
         SET status = 'failed', error = COALESCE(error, ?), completed_at = ?
         WHERE status = 'running' AND completed_at IS NULL`,
      )
      .run(error, now).changes;
    const specialistExecutions = store.db
      .prepare(
        `UPDATE specialist_executions
         SET status = 'failed', error = COALESCE(error, ?), completed_at = ?
         WHERE status = 'running' AND completed_at IS NULL`,
      )
      .run(error, now).changes;

    return {
      workflowRuns: workflowRows.length,
      agentRuns: Number(agentRuns || 0),
      toolTraces: Number(toolTraces || 0),
      specialistExecutions: Number(specialistExecutions || 0),
    };
  });
}
