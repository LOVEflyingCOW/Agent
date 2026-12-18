import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, getSchemaInfo } from "./migrations.mjs";
import {
  buildKnowledgeSnippet,
  cosineSimilarity,
  countOccurrences,
  createLocalEmbedding,
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL,
  LOCAL_EMBEDDING_PROVIDER,
  normalizeEmbedding,
  splitKnowledgeContent,
  tokenizeKnowledgeText,
} from "./semantic-search.mjs";

const workspaceIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/;
const runIdPattern = /^[a-zA-Z0-9-]{8,80}$/;

export class WorkspaceStore {
  constructor(dbPath, options = {}) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.closed = false;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
    `);
    this.schemaInfo = applyMigrations(this.db);
    this.busyRetry = {
      attempts: clampInteger(options.busyRetryAttempts, 1, 20, 5),
      delayMs: clampInteger(options.busyRetryDelayMs, 1, 2_000, 40),
    };
  }

  withTransaction(operation) {
    const { attempts, delayMs } = this.busyRetry;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        this.db.exec("BEGIN IMMEDIATE");
        const result = operation();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // BEGIN may itself have failed, so there is nothing to roll back.
        }
        lastError = error;
        if (!isBusyError(error) || attempt === attempts - 1) break;
        sleepSync(delayMs * (attempt + 1));
      }
    }
    throw lastError;
  }

  countUsers() {
    return Number(
      this.db.prepare("SELECT COUNT(*) AS count FROM users").get()?.count || 0,
    );
  }

  createUser(input) {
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
      this.db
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
    return this.getUser(id);
  }

  getUser(userId) {
    const id = requiredString(userId, "userId", 80);
    const row = this.db
      .prepare(
        `SELECT id, email, display_name, created_at, updated_at, disabled_at
         FROM users
         WHERE id = ?`,
      )
      .get(id);
    return row ? mapUser(row) : null;
  }

  getUserCredentials(email) {
    const normalized = normalizeEmail(email);
    const row = this.db
      .prepare(
        `SELECT id, email, display_name, password_hash, created_at, updated_at,
                disabled_at
         FROM users
         WHERE email = ? COLLATE NOCASE`,
      )
      .get(normalized);
    return row ? { ...mapUser(row), passwordHash: row.password_hash } : null;
  }

  createSession(input) {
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
    this.db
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

  getSession(sessionHash) {
    const hash = requiredHash(sessionHash, "sessionHash");
    const now = new Date().toISOString();
    const row = this.db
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
      this.db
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

  revokeSession(sessionHash) {
    const hash = requiredHash(sessionHash, "sessionHash");
    const result = this.db
      .prepare(
        `UPDATE sessions
         SET revoked_at = ?
         WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(new Date().toISOString(), hash);
    return result.changes > 0;
  }

  markSessionReauthenticated(sessionHash, mfaVerified = false) {
    const hash = requiredHash(sessionHash, "sessionHash");
    const now = new Date().toISOString();
    const result = this.db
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

  revokeOtherSessions(userId, currentSessionHash) {
    const id = requiredString(userId, "userId", 80);
    const current = requiredHash(currentSessionHash, "sessionHash");
    const result = this.db
      .prepare(
        `UPDATE sessions
         SET revoked_at = ?
         WHERE user_id = ? AND id <> ? AND revoked_at IS NULL`,
      )
      .run(new Date().toISOString(), id, current);
    return result.changes;
  }

  revokeAllUserSessions(userId, exceptSessionHash = null) {
    const id = requiredString(userId, "userId", 80);
    const except =
      exceptSessionHash === null
        ? null
        : requiredHash(exceptSessionHash, "sessionHash");
    const result = except
      ? this.db
          .prepare(
            `UPDATE sessions
             SET revoked_at = ?
             WHERE user_id = ? AND id <> ? AND revoked_at IS NULL`,
          )
          .run(new Date().toISOString(), id, except)
      : this.db
          .prepare(
            `UPDATE sessions
             SET revoked_at = ?
             WHERE user_id = ? AND revoked_at IS NULL`,
          )
          .run(new Date().toISOString(), id);
    return result.changes;
  }

  getUserMfaTotp(userId) {
    const id = requiredString(userId, "userId", 80);
    const row = this.db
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

  savePendingUserMfaTotp(userId, secretCiphertext, pendingExpiresAt) {
    const id = requiredString(userId, "userId", 80);
    const secret = requiredString(secretCiphertext, "secretCiphertext", 2_000);
    const expiresAt = requiredIsoDate(
      pendingExpiresAt,
      "pendingExpiresAt",
    ).toISOString();
    const existing = this.getUserMfaTotp(id);
    if (existing?.enabledAt) {
      throw new ApiError(409, "TOTP is already enabled for this account.");
    }
    const now = new Date().toISOString();
    this.db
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
    return this.getUserMfaTotp(id);
  }

  activateUserMfaTotp(userId, lastUsedStep, recoveryCodeHashes) {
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
    return this.withTransaction(() => {
      const result = this.db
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
      this.db
        .prepare("DELETE FROM mfa_recovery_codes WHERE user_id = ?")
        .run(id);
      const insert = this.db.prepare(
        `INSERT INTO mfa_recovery_codes
          (id, user_id, code_hash, created_at, used_at)
         VALUES (?, ?, ?, ?, NULL)`,
      );
      for (const hash of hashes) {
        insert.run(randomUUID(), id, hash, now);
      }
      return this.getUserMfaTotp(id);
    });
  }

  replaceMfaRecoveryCodes(userId, recoveryCodeHashes) {
    const id = requiredString(userId, "userId", 80);
    if (!Array.isArray(recoveryCodeHashes) || !recoveryCodeHashes.length) {
      throw new ApiError(400, "Recovery codes are required.");
    }
    const hashes = recoveryCodeHashes.map((hash) =>
      requiredHash(hash, "recoveryCodeHash"),
    );
    const now = new Date().toISOString();
    return this.withTransaction(() => {
      const mfa = this.getUserMfaTotp(id);
      if (!mfa?.enabledAt) {
        throw new ApiError(409, "TOTP is not enabled for this account.");
      }
      this.db
        .prepare("DELETE FROM mfa_recovery_codes WHERE user_id = ?")
        .run(id);
      const insert = this.db.prepare(
        `INSERT INTO mfa_recovery_codes
          (id, user_id, code_hash, created_at, used_at)
         VALUES (?, ?, ?, ?, NULL)`,
      );
      for (const hash of hashes) insert.run(randomUUID(), id, hash, now);
      return hashes.length;
    });
  }

  disableUserMfaTotp(userId) {
    const id = requiredString(userId, "userId", 80);
    return this.withTransaction(() => {
      const mfa = this.db
        .prepare("DELETE FROM user_mfa_totp WHERE user_id = ?")
        .run(id);
      const recovery = this.db
        .prepare("DELETE FROM mfa_recovery_codes WHERE user_id = ?")
        .run(id);
      return {
        disabled: mfa.changes > 0,
        recoveryCodesDeleted: recovery.changes,
      };
    });
  }

  consumeMfaTotpStep(userId, step) {
    const id = requiredString(userId, "userId", 80);
    const counter = Number(step);
    if (!Number.isSafeInteger(counter) || counter < 0) return false;
    const result = this.db
      .prepare(
        `UPDATE user_mfa_totp
         SET last_used_step = ?, updated_at = ?
         WHERE user_id = ? AND enabled_at IS NOT NULL
           AND (last_used_step IS NULL OR last_used_step < ?)`,
      )
      .run(counter, new Date().toISOString(), id, counter);
    return result.changes > 0;
  }

  consumeMfaRecoveryCode(userId, codeHash) {
    const id = requiredString(userId, "userId", 80);
    const hash = requiredHash(codeHash, "codeHash");
    const result = this.db
      .prepare(
        `UPDATE mfa_recovery_codes
         SET used_at = ?
         WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`,
      )
      .run(new Date().toISOString(), id, hash);
    return result.changes > 0;
  }

  createMfaLoginChallenge(userId, tokenHash, expiresAt) {
    const id = requiredString(userId, "userId", 80);
    const hash = requiredHash(tokenHash, "tokenHash");
    const expiry = requiredIsoDate(expiresAt, "expiresAt").toISOString();
    const challengeId = randomUUID();
    const now = new Date().toISOString();
    this.db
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

  verifyMfaLoginChallenge(tokenHash, verifier) {
    const hash = requiredHash(tokenHash, "tokenHash");
    if (typeof verifier !== "function") {
      throw new ApiError(400, "An MFA challenge verifier is required.");
    }
    return this.withTransaction(() => {
      const now = new Date().toISOString();
      const row = this.db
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
        this.db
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
      this.db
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

  cleanupExpiredMfaChallenges() {
    const now = new Date().toISOString();
    return this.db
      .prepare(
        `DELETE FROM mfa_login_challenges
         WHERE expires_at <= ? OR consumed_at IS NOT NULL`,
      )
      .run(now).changes;
  }

  cleanupExpiredSessions() {
    const cutoff = new Date().toISOString();
    return this.db
      .prepare(
        `DELETE FROM sessions
         WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)`,
      )
      .run(cutoff, cutoff).changes;
  }

  listWorkspacesForUser(userId) {
    const id = requiredString(userId, "userId", 80);
    return this.db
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

  getWorkspaceMembership(workspaceId, userId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(userId, "userId", 80);
    const row = this.db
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

  listWorkspaceMembers(workspaceId) {
    assertWorkspaceId(workspaceId);
    return this.db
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

  addWorkspaceMember(workspaceId, userId, role) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(userId, "userId", 80);
    const normalizedRole = normalizeWorkspaceRole(role);
    if (!this.getUser(id)) {
      throw new ApiError(404, "User not found.");
    }
    try {
      this.db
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
    return this.getWorkspaceMembership(workspaceId, id);
  }

  removeWorkspaceMember(workspaceId, userId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(userId, "userId", 80);
    return this.withTransaction(() => {
      const membership = this.getWorkspaceMembership(workspaceId, id);
      if (!membership) return false;
      if (membership.role === "owner") {
        const owners = this.db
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
      const result = this.db
        .prepare(
          `DELETE FROM workspace_members
           WHERE workspace_id = ? AND user_id = ?`,
        )
        .run(workspaceId, id);
      return result.changes > 0;
    });
  }

  claimLegacyWorkspaces(userId) {
    const id = requiredString(userId, "userId", 80);
    return this.withTransaction(() => {
      const rows = this.db
        .prepare(
          `SELECT w.id
           FROM workspaces w
           LEFT JOIN workspace_members m ON m.workspace_id = w.id
           WHERE m.workspace_id IS NULL AND w.deleted_at IS NULL`,
        )
        .all();
      const insert = this.db.prepare(
        `INSERT INTO workspace_members
          (workspace_id, user_id, role, created_at)
         VALUES (?, ?, 'owner', ?)`,
      );
      const now = new Date().toISOString();
      for (const row of rows) insert.run(row.id, id, now);
      return rows.map((row) => row.id);
    });
  }

  createWorkspace(input) {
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
      return this.withTransaction(() => {
        this.db
          .prepare(
            `INSERT INTO workspaces
              (id, state_json, revision, created_at, updated_at, name,
               repository_key, deleted_at)
             VALUES (?, ?, 1, ?, ?, ?, ?, NULL)`,
          )
          .run(workspaceId, serialized, now, now, name, repositoryKey);
        this.db
          .prepare(
            `INSERT INTO workspace_members
              (workspace_id, user_id, role, created_at)
             VALUES (?, ?, 'owner', ?)`,
          )
          .run(workspaceId, ownerUserId, now);
        return this.get(workspaceId);
      });
    } catch (error) {
      if (isUniqueConstraint(error)) {
        throw new ApiError(409, "That workspace identifier is already in use.");
      }
      throw error;
    }
  }

  recordAuditEvent(input) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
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

  listAuditEvents(workspaceId, limit = 50) {
    assertWorkspaceId(workspaceId);
    return this.db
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

  listAuditEventsForUser(userId, limit = 50) {
    const id = requiredString(userId, "userId", 80);
    return this.db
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

  recordUsageEvent(input) {
    const id = crypto.randomUUID();
    this.db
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

  listUsageEvents(workspaceId, limit = 50) {
    assertWorkspaceId(workspaceId);
    return this.db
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

  getUsageSummary(workspaceId) {
    assertWorkspaceId(workspaceId);
    const row = this.db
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

  reconcileInterruptedRuns() {
    const now = new Date().toISOString();
    const error = "Run interrupted by a workspace restart.";
    return this.withTransaction(() => {
      const workflowRows = this.db
        .prepare(
          `SELECT id, steps_json
           FROM workflow_runs
           WHERE status = 'running' AND deleted_at IS NULL`,
        )
        .all();
      const updateWorkflow = this.db.prepare(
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

      const agentRuns = this.db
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
      const toolTraces = this.db
        .prepare(
          `UPDATE tool_traces
           SET status = 'failed', error = COALESCE(error, ?), completed_at = ?
           WHERE status = 'running' AND completed_at IS NULL`,
        )
        .run(error, now).changes;
      const specialistExecutions = this.db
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

  createAgentWorkflow(workspaceId, input) {
    assertWorkspaceId(workspaceId);
    const graphKey = requiredString(input?.key, "key", 120);
    const name = requiredString(input?.name, "name", 180);
    const version = clampInteger(input?.version, 1, 100_000, 1);
    const maxConcurrency = clampInteger(input?.maxConcurrency, 1, 32, 4);
    const agentRunId = optionalString(input?.agentRunId, 80);
    if (agentRunId) {
      assertRunId(agentRunId);
      this.requireAgentRun(workspaceId, agentRunId);
    }
    if (!Array.isArray(input?.nodes) || !input.nodes.length) {
      throw new ApiError(400, "A durable workflow requires at least one task.");
    }

    const workflowId = randomUUID();
    const createdAt = new Date().toISOString();
    const graphSnapshot = {
      ...input,
      nodes: input.nodes.map((node) => ({
        ...node,
        input: {},
      })),
    };
    const taskIds = new Map();
    const tasks = input.nodes.map((node) => {
      const id = randomUUID();
      taskIds.set(node.key, id);
      return {
        ...node,
        id,
      };
    });
    const edges = Array.isArray(input.edges) ? input.edges : [];

    this.withTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO agent_workflows
            (id, workspace_id, agent_run_id, graph_key, name, version, status,
             graph_json, checkpoint_json, max_concurrency, error, created_at,
             started_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, ?, NULL, ?, ?, NULL)`,
        )
        .run(
          workflowId,
          workspaceId,
          agentRunId,
          graphKey,
          name,
          version,
          boundedJson(graphSnapshot),
          maxConcurrency,
          createdAt,
          createdAt,
        );

      const insertTask = this.db.prepare(
        `INSERT INTO agent_tasks
          (id, workflow_id, workspace_id, node_key, role, title, sequence,
           status, input_json, output_json, error, max_attempts,
           retry_delay_ms, timeout_ms, available_at, attempt_count, created_at,
           started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, ?, ?, ?, ?,
                 0, ?, NULL, NULL)`,
      );
      for (const task of tasks) {
        insertTask.run(
          task.id,
          workflowId,
          workspaceId,
          requiredString(task.key, "task key", 64),
          requiredString(task.role, "task role", 80),
          requiredString(task.title, "task title", 180),
          clampInteger(task.sequence, 1, 10_000, 1),
          taskJson(task.input || {}),
          clampInteger(task.maxAttempts, 1, 5, 1),
          clampInteger(task.retryDelayMs, 0, 60_000, 1_000),
          clampInteger(task.timeoutMs, 1_000, 600_000, 180_000),
          createdAt,
          createdAt,
        );
      }
      const insertEdge = this.db.prepare(
        `INSERT INTO agent_task_edges (workflow_id, from_task_id, to_task_id)
         VALUES (?, ?, ?)`,
      );
      for (const edge of edges) {
        const fromTaskId = taskIds.get(edge.from);
        const toTaskId = taskIds.get(edge.to);
        if (!fromTaskId || !toTaskId) {
          throw new ApiError(400, "A task edge references an unknown node.");
        }
        insertEdge.run(workflowId, fromTaskId, toTaskId);
      }
      this.appendAgentWorkflowEventInTransaction(workspaceId, workflowId, {
        type: "workflow.started",
        payload: {
          graphKey,
          name,
          version,
          taskCount: tasks.length,
          maxConcurrency,
        },
      });
    });

    return this.getAgentWorkflow(workspaceId, workflowId);
  }

  getAgentWorkflow(workspaceId, workflowId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, agent_run_id, graph_key, name, version, status,
                graph_json, checkpoint_json, max_concurrency, error, created_at,
                started_at, completed_at
         FROM agent_workflows
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    if (!row) return null;
    return this.mapAgentWorkflow(row);
  }

  getAgentWorkflowByRun(workspaceId, agentRunId) {
    assertWorkspaceId(workspaceId);
    assertRunId(agentRunId);
    const row = this.db
      .prepare(
        `SELECT id
         FROM agent_workflows
         WHERE workspace_id = ? AND agent_run_id = ?
         ORDER BY started_at DESC
         LIMIT 1`,
      )
      .get(workspaceId, agentRunId);
    return row ? this.getAgentWorkflow(workspaceId, row.id) : null;
  }

  listAgentWorkflows(workspaceId, limit = 20) {
    assertWorkspaceId(workspaceId);
    const rows = this.db
      .prepare(
        `SELECT id
         FROM agent_workflows
         WHERE workspace_id = ?
         ORDER BY started_at DESC
         LIMIT ?`,
      )
      .all(workspaceId, clampInteger(limit, 1, 100, 20));
    return rows
      .map((row) => this.getAgentWorkflow(workspaceId, row.id))
      .filter(Boolean);
  }

  claimReadyAgentTask(workspaceId, workflowId, input) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    return this.claimAgentTaskInTransaction(workspaceId, input, id);
  }

  claimNextReadyAgentTask(workspaceId, input) {
    assertWorkspaceId(workspaceId);
    return this.claimAgentTaskInTransaction(workspaceId, input, null);
  }

  /**
   * @param {string} workspaceId
   * @param {{ workerId?: string; leaseSeconds?: number; roles?: string[] }} input
   * @param {string | null} [workflowId]
   */
  claimAgentTaskInTransaction(workspaceId, input, workflowId = null) {
    const workerId = requiredString(input?.workerId, "workerId", 120);
    const leaseSeconds = clampInteger(input?.leaseSeconds, 5, 900, 30);
    const roles = Array.isArray(input?.roles)
      ? normalizeWorkerCapabilities({ roles: input.roles }).roles
      : null;
    const roleClause = roles
      ? `AND t.role IN (${roles.map(() => "?").join(", ")})`
      : "";
    const workflowClause = workflowId ? "AND w.id = ?" : "";
    const rawLeaseToken = randomBytes(32).toString("hex");
    const leaseHash = sha256(rawLeaseToken);
    const now = new Date();
    const nowIso = now.toISOString();
    const leaseExpiresAt = new Date(
      now.getTime() + leaseSeconds * 1_000,
    ).toISOString();

    return this.withTransaction(() => {
      const task = this.db
        .prepare(
          `SELECT t.id, t.workflow_id, t.node_key, t.role, t.title, t.sequence,
                  t.input_json, t.max_attempts, t.retry_delay_ms, t.timeout_ms,
                  t.attempt_count
           FROM agent_tasks t
           JOIN agent_workflows w ON w.id = t.workflow_id
           WHERE t.workspace_id = ?
             AND w.workspace_id = ?
             AND w.status = 'running'
             ${workflowClause}
             AND t.status = 'queued'
             AND t.available_at <= ?
             AND t.attempt_count < t.max_attempts
             ${roleClause}
             AND NOT EXISTS (
               SELECT 1
               FROM agent_task_edges e
               JOIN agent_tasks dependency ON dependency.id = e.from_task_id
               WHERE e.to_task_id = t.id
                 AND dependency.status <> 'completed'
             )
           ORDER BY t.sequence ASC
           LIMIT 1`,
        )
        .get(
          workspaceId,
          workspaceId,
          ...(workflowId ? [workflowId] : []),
          nowIso,
          ...(roles || []),
        );
      if (!task) return null;
      const claimedWorkflowId = task.workflow_id;

      const dependencies = this.db
        .prepare(
          `SELECT dependency.node_key, dependency.role, dependency.output_json,
                  dependency.error
           FROM agent_task_edges e
           JOIN agent_tasks dependency ON dependency.id = e.from_task_id
           WHERE e.workflow_id = ? AND e.to_task_id = ?
           ORDER BY dependency.sequence ASC`,
        )
        .all(claimedWorkflowId, task.id)
        .map((dependency) => ({
          key: dependency.node_key,
          role: dependency.role,
          output: dependency.output_json
            ? parseJson(dependency.output_json, null)
            : null,
          error: dependency.error || null,
        }));

      const attemptNumber = Number(task.attempt_count) + 1;
      const attemptId = randomUUID();
      const update = this.db
        .prepare(
          `UPDATE agent_tasks
           SET status = 'running', attempt_count = ?, started_at = COALESCE(started_at, ?),
               completed_at = NULL, error = NULL
           WHERE id = ? AND workflow_id = ? AND workspace_id = ?
             AND status = 'queued'`,
        )
        .run(attemptNumber, nowIso, task.id, claimedWorkflowId, workspaceId);
      if (update.changes !== 1) return null;

      this.db
        .prepare(
          `INSERT INTO task_attempts
            (id, workflow_id, task_id, attempt_number, worker_id,
             lease_token_hash, status, lease_expires_at, heartbeat_at,
             result_json, error, started_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL, NULL, ?, NULL)`,
        )
        .run(
          attemptId,
          claimedWorkflowId,
          task.id,
          attemptNumber,
          workerId,
          leaseHash,
          leaseExpiresAt,
          nowIso,
          nowIso,
        );

      const event = this.appendAgentWorkflowEventInTransaction(
        workspaceId,
        claimedWorkflowId,
        {
          type: "task.started",
          payload: {
            taskId: task.id,
            key: task.node_key,
            role: task.role,
            attempt: attemptNumber,
            workerId,
            leaseExpiresAt,
          },
        },
      );

      return {
        workflowId: claimedWorkflowId,
        workspaceId,
        task: {
          id: task.id,
          key: task.node_key,
          role: task.role,
          title: task.title,
          sequence: Number(task.sequence),
          input: parseJson(task.input_json, {}),
          dependencies,
          attemptCount: attemptNumber,
          maxAttempts: Number(task.max_attempts),
          retryDelayMs: Number(task.retry_delay_ms),
          timeoutMs: Number(task.timeout_ms),
        },
        attempt: {
          id: attemptId,
          number: attemptNumber,
          workerId,
          leaseToken: rawLeaseToken,
          leaseExpiresAt,
        },
        event,
      };
    });
  }

  heartbeatAgentTaskLease(
    workspaceId,
    workflowId,
    attemptId,
    leaseToken,
    input = {},
  ) {
    assertWorkspaceId(workspaceId);
    const workflow = requiredString(workflowId, "workflowId", 120);
    const attempt = requiredString(attemptId, "attemptId", 120);
    const leaseHash = requiredLeaseToken(leaseToken);
    const workerId = optionalString(input.workerId, 120);
    const leaseSeconds = clampInteger(input.leaseSeconds, 5, 900, 30);
    const now = new Date();
    const result = this.db
      .prepare(
        `UPDATE task_attempts
         SET heartbeat_at = ?, lease_expires_at = ?
         WHERE id = ? AND workflow_id = ? AND lease_token_hash = ?
           AND status = 'running' AND lease_expires_at > ?
           AND (? IS NULL OR worker_id = ?)
           AND EXISTS (
             SELECT 1
             FROM agent_workflows w
             WHERE w.id = task_attempts.workflow_id
               AND w.workspace_id = ?
           )`,
      )
      .run(
        now.toISOString(),
        new Date(now.getTime() + leaseSeconds * 1_000).toISOString(),
        attempt,
        workflow,
        leaseHash,
        now.toISOString(),
        workerId,
        workerId,
        workspaceId,
      );
    if (result.changes !== 1) {
      throw new ApiError(409, "The task lease is stale, expired, or fenced.");
    }
    return this.getTaskAttempt(workspaceId, workflow, attempt);
  }

  completeAgentTaskAttempt(
    workspaceId,
    workflowId,
    attemptId,
    leaseToken,
    input = {},
  ) {
    assertWorkspaceId(workspaceId);
    const workflow = requiredString(workflowId, "workflowId", 120);
    const attempt = requiredString(attemptId, "attemptId", 120);
    const leaseHash = requiredLeaseToken(leaseToken);
    const output = boundedJson(input.output ?? {});
    const error = optionalString(input.error, 8_000);
    if (error)
      throw new ApiError(400, "A completed task cannot include an error.");
    const now = new Date().toISOString();

    return this.withTransaction(() => {
      const active = this.getTaskAttemptForOutcomeInTransaction({
        workspaceId,
        workflowId: workflow,
        attemptId: attempt,
        leaseHash,
        workerId: optionalString(input.workerId, 120),
      });
      if (active.attempt_status !== "running") {
        return this.replayCompletedAgentTaskAttemptInTransaction({
          workspaceId,
          workflowId: workflow,
          attempt: active,
          output,
        });
      }
      this.assertAttemptLeaseActiveInTransaction(active);
      const attemptUpdate = this.db
        .prepare(
          `UPDATE task_attempts
           SET status = 'completed', result_json = ?, completed_at = ?
           WHERE id = ? AND lease_token_hash = ? AND status = 'running'`,
        )
        .run(output, now, attempt, leaseHash);
      if (attemptUpdate.changes !== 1) {
        throw new ApiError(409, "The task lease is stale, expired, or fenced.");
      }
      const taskUpdate = this.db
        .prepare(
          `UPDATE agent_tasks
           SET status = 'completed', output_json = ?, error = NULL,
               completed_at = ?
           WHERE id = ? AND workflow_id = ? AND workspace_id = ?
             AND status = 'running'`,
        )
        .run(output, now, active.task_id, workflow, workspaceId);
      if (taskUpdate.changes !== 1) {
        throw new ApiError(409, "The task is not in a completable state.");
      }
      this.refreshAgentWorkflowCheckpointInTransaction(workspaceId, workflow);
      const task = this.getAgentTaskInTransaction(workflow, active.task_id);
      const completedAttempt = this.getTaskAttemptInTransaction(
        workflow,
        attempt,
      );
      const event = this.appendAgentWorkflowEventInTransaction(
        workspaceId,
        workflow,
        {
          type: "task.completed",
          payload: {
            taskId: task.id,
            key: task.key,
            role: task.role,
            attempt: completedAttempt.attemptNumber,
            outputPreview: jsonPreview(task.output),
          },
        },
      );
      return {
        task,
        attempt: completedAttempt,
        event,
        replayed: false,
      };
    });
  }

  failAgentTaskAttempt(
    workspaceId,
    workflowId,
    attemptId,
    leaseToken,
    input = {},
  ) {
    assertWorkspaceId(workspaceId);
    const workflow = requiredString(workflowId, "workflowId", 120);
    const attempt = requiredString(attemptId, "attemptId", 120);
    const leaseHash = requiredLeaseToken(leaseToken);
    const failure =
      optionalString(input.error, 8_000) || "Task execution failed.";
    const cancelled = input.cancelled === true;
    const now = new Date();
    const nowIso = now.toISOString();

    return this.withTransaction(() => {
      const active = this.getTaskAttemptForOutcomeInTransaction({
        workspaceId,
        workflowId: workflow,
        attemptId: attempt,
        leaseHash,
        workerId: optionalString(input.workerId, 120),
      });
      if (active.attempt_status !== "running") {
        return this.replayFailedAgentTaskAttemptInTransaction({
          workspaceId,
          workflowId: workflow,
          attempt: active,
          failure,
          cancelled,
        });
      }
      this.assertAttemptLeaseActiveInTransaction(active);
      const exhausted =
        cancelled ||
        Number(active.attempt_number) >= Number(active.max_attempts);
      const retryDelayMs = Math.min(
        60_000,
        Number(active.retry_delay_ms) *
          2 ** Math.max(0, Number(active.attempt_number) - 1),
      );
      this.db
        .prepare(
          `UPDATE task_attempts
           SET status = ?, error = ?, completed_at = ?
           WHERE id = ? AND lease_token_hash = ? AND status = 'running'`,
        )
        .run(
          cancelled ? "cancelled" : "failed",
          failure,
          nowIso,
          attempt,
          leaseHash,
        );
      this.db
        .prepare(
          `UPDATE agent_tasks
           SET status = ?, error = ?, available_at = ?, completed_at = ?
           WHERE id = ? AND workflow_id = ? AND workspace_id = ?
             AND status = 'running'`,
        )
        .run(
          exhausted ? (cancelled ? "cancelled" : "failed") : "queued",
          failure,
          new Date(
            now.getTime() + (exhausted ? 0 : retryDelayMs),
          ).toISOString(),
          exhausted ? nowIso : null,
          active.task_id,
          workflow,
          workspaceId,
        );
      this.refreshAgentWorkflowCheckpointInTransaction(workspaceId, workflow);
      const task = this.getAgentTaskInTransaction(workflow, active.task_id);
      const failedAttempt = this.getTaskAttemptInTransaction(workflow, attempt);
      const deadLetter =
        exhausted && !cancelled
          ? this.createDeadLetterInTransaction(workspaceId, {
              workflowId: workflow,
              taskId: task.id,
              attemptId: failedAttempt.id,
              failureReason: failure,
              payload: {
                key: task.key,
                role: task.role,
                title: task.title,
                attemptNumber: failedAttempt.attemptNumber,
                maxAttempts: failedAttempt.maxAttempts,
                input: task.input,
              },
            })
          : null;
      const event = this.appendAgentWorkflowEventInTransaction(
        workspaceId,
        workflow,
        {
          type: cancelled ? "task.cancelled" : "task.failed",
          payload: {
            taskId: task.id,
            key: task.key,
            role: task.role,
            attempt: failedAttempt.attemptNumber,
            exhausted,
            retryDelayMs: exhausted ? null : retryDelayMs,
            error: failure,
            deadLetterId: deadLetter?.id || null,
          },
        },
      );
      return {
        exhausted,
        retryDelayMs: exhausted ? null : retryDelayMs,
        task,
        attempt: failedAttempt,
        deadLetter,
        event,
        replayed: false,
      };
    });
  }

  failBlockedAgentTasks(workspaceId, workflowId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    return this.withTransaction(() =>
      this.failBlockedAgentTasksInTransaction(workspaceId, id),
    );
  }

  listWorkspaceIdsWithExpiredAgentAttempts(limit = 100) {
    const maximum = clampInteger(limit, 1, 500, 100);
    const now = new Date().toISOString();
    return this.db
      .prepare(
        `SELECT DISTINCT task.workspace_id
         FROM task_attempts AS attempt
         JOIN agent_tasks AS task ON task.id = attempt.task_id
         WHERE attempt.status = 'running'
           AND attempt.lease_expires_at <= ?
         ORDER BY task.workspace_id
         LIMIT ?`,
      )
      .all(now, maximum)
      .map((row) => String(row.workspace_id));
  }

  failBlockedAgentTasksInTransaction(workspaceId, workflowId) {
    const now = new Date().toISOString();
    const workflow = this.db
      .prepare(
        `SELECT status
         FROM agent_workflows
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(workflowId, workspaceId);
    if (!workflow) throw new ApiError(404, "Agent workflow not found.");
    const failed = [];
    for (let pass = 0; pass < 32; pass += 1) {
      const rows = this.db
        .prepare(
          `SELECT DISTINCT t.id, t.node_key, dependency.node_key AS dependency_key,
                  dependency.status AS dependency_status
           FROM agent_tasks t
           JOIN agent_task_edges e ON e.to_task_id = t.id
           JOIN agent_tasks dependency ON dependency.id = e.from_task_id
           WHERE t.workflow_id = ?
             AND t.workspace_id = ?
             AND t.status = 'queued'
             AND dependency.status IN ('failed', 'cancelled', 'skipped')`,
        )
        .all(workflowId, workspaceId);
      if (!rows.length) break;
      const update = this.db.prepare(
        `UPDATE agent_tasks
         SET status = 'failed', error = ?, completed_at = ?
         WHERE id = ? AND workflow_id = ? AND workspace_id = ?
           AND status = 'queued'`,
      );
      for (const row of rows) {
        const reason = `Blocked by dependency "${row.dependency_key}" (${row.dependency_status}).`;
        const result = update.run(reason, now, row.id, workflowId, workspaceId);
        if (result.changes > 0) {
          const event = this.appendAgentWorkflowEventInTransaction(
            workspaceId,
            workflowId,
            {
              type: "task.blocked",
              payload: {
                taskId: row.id,
                key: row.node_key,
                dependencyKey: row.dependency_key,
                dependencyStatus: row.dependency_status,
                error: reason,
              },
            },
          );
          failed.push({
            taskId: row.id,
            key: row.node_key,
            error: reason,
            event,
          });
        }
      }
    }
    if (failed.length) {
      this.refreshAgentWorkflowCheckpointInTransaction(workspaceId, workflowId);
    }
    return failed;
  }

  /**
   * @param {string} workspaceId
   * @param {string | null} [workflowId]
   */
  expireAgentTaskLeases(workspaceId, workflowId = null, limit = 500) {
    assertWorkspaceId(workspaceId);
    const workflow = workflowId
      ? requiredString(workflowId, "workflowId", 120)
      : null;
    return this.withTransaction(() =>
      this.expireAgentTaskLeasesInTransaction(workspaceId, workflow, limit),
    );
  }

  /**
   * @param {string} workspaceId
   * @param {string | null} [workflowId]
   */
  expireAgentTaskLeasesInTransaction(workspaceId, workflowId = null, limit = 500) {
    const now = new Date().toISOString();
    const maximum = clampInteger(limit, 1, 500, 500);
    const rows = this.db
      .prepare(
        `SELECT a.id, a.workflow_id, a.task_id, a.attempt_number,
                t.max_attempts, t.retry_delay_ms
         FROM task_attempts a
         JOIN agent_tasks t ON t.id = a.task_id AND t.workspace_id = ?
         JOIN agent_workflows w ON w.id = a.workflow_id AND w.workspace_id = ?
         WHERE a.status = 'running'
           AND a.lease_expires_at <= ?
           AND (? IS NULL OR a.workflow_id = ?)
         ORDER BY a.lease_expires_at
         LIMIT ?`,
      )
      .all(workspaceId, workspaceId, now, workflowId, workflowId, maximum);
    const expired = [];
    for (const row of rows) {
      const attemptUpdate = this.db
        .prepare(
          `UPDATE task_attempts
           SET status = 'expired', error = 'Task lease expired.',
               completed_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(now, row.id);
      if (!attemptUpdate.changes) continue;
      const exhausted = Number(row.attempt_number) >= Number(row.max_attempts);
      const retryDelayMs = Math.min(
        60_000,
        Number(row.retry_delay_ms) *
          2 ** Math.max(0, Number(row.attempt_number) - 1),
      );
      this.db
        .prepare(
          `UPDATE agent_tasks
           SET status = ?, error = 'Task lease expired.',
               available_at = ?, completed_at = ?
           WHERE id = ? AND workflow_id = ? AND workspace_id = ?
             AND status = 'running'`,
        )
        .run(
          exhausted ? "failed" : "queued",
          new Date(Date.now() + (exhausted ? 0 : retryDelayMs)).toISOString(),
          exhausted ? now : null,
          row.task_id,
          row.workflow_id,
          workspaceId,
        );
      const event = this.appendAgentWorkflowEventInTransaction(
        workspaceId,
        row.workflow_id,
        {
          type: "task.lease_expired",
          payload: {
            taskId: row.task_id,
            attemptId: row.id,
            exhausted,
          },
        },
      );
      const deadLetter = exhausted
        ? this.createDeadLetterInTransaction(workspaceId, {
            workflowId: row.workflow_id,
            taskId: row.task_id,
            attemptId: row.id,
            failureReason: "Task lease expired.",
            payload: {
              attemptNumber: Number(row.attempt_number),
              maxAttempts: Number(row.max_attempts),
              source: "lease_expiry",
            },
          })
        : null;
      expired.push({
        attemptId: row.id,
        workflowId: row.workflow_id,
        taskId: row.task_id,
        exhausted,
        deadLetter,
        event,
      });
    }
    return expired;
  }

  finishAgentWorkflow(workspaceId, workflowId, input = {}) {
    return this.finishAgentWorkflowWithEvent(workspaceId, workflowId, input)
      .workflow;
  }

  finishAgentWorkflowWithEvent(workspaceId, workflowId, input = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    const status = ["failed", "cancelled"].includes(input.status)
      ? input.status
      : "completed";
    const error = optionalString(input.error, 8_000);
    const now = new Date().toISOString();
    let event = null;
    this.withTransaction(() => {
      const result = this.db
        .prepare(
          `UPDATE agent_workflows
           SET status = ?, error = ?, completed_at = ?,
               checkpoint_json = COALESCE(checkpoint_json, ?)
           WHERE id = ? AND workspace_id = ?
             AND status IN ('running', 'interrupted')`,
        )
        .run(status, error, now, boundedJson({}), id, workspaceId);
      if (!result.changes) {
        const existing = this.getAgentWorkflow(workspaceId, id);
        if (!existing) throw new ApiError(404, "Agent workflow not found.");
        return;
      }
      event = this.appendAgentWorkflowEventInTransaction(workspaceId, id, {
        type: `workflow.${status}`,
        payload: { error: error || null },
      });
    });
    return {
      workflow: this.getAgentWorkflow(workspaceId, id),
      event,
    };
  }

  cancelAgentWorkflow(workspaceId, workflowId, reason = "Workflow cancelled.") {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    const failure = optionalString(reason, 8_000) || "Workflow cancelled.";
    const now = new Date().toISOString();
    this.withTransaction(() => {
      const workflow = this.db
        .prepare(
          `SELECT status
           FROM agent_workflows
           WHERE id = ? AND workspace_id = ?`,
        )
        .get(id, workspaceId);
      if (!workflow) throw new ApiError(404, "Agent workflow not found.");
      if (
        !["running", "interrupted"].includes(
          sqliteText(workflow.status, "agent workflow status"),
        )
      ) {
        return;
      }

      this.db
        .prepare(
          `UPDATE task_attempts
           SET status = 'cancelled', error = ?, completed_at = ?
           WHERE workflow_id = ? AND status = 'running'
             AND EXISTS (
               SELECT 1 FROM agent_workflows w
               WHERE w.id = task_attempts.workflow_id
                 AND w.workspace_id = ?
             )`,
        )
        .run(failure, now, id, workspaceId);
      this.db
        .prepare(
          `UPDATE agent_tasks
           SET status = CASE
                 WHEN status = 'completed' THEN status
                 ELSE 'cancelled'
               END,
               error = CASE WHEN status = 'completed' THEN error ELSE ? END,
               completed_at = CASE WHEN status = 'completed' THEN completed_at ELSE ? END
           WHERE workflow_id = ? AND workspace_id = ?
             AND status IN ('queued', 'running', 'failed')`,
        )
        .run(failure, now, id, workspaceId);
      this.db
        .prepare(
          `UPDATE agent_workflows
           SET status = 'cancelled', error = ?, completed_at = ?
           WHERE id = ? AND workspace_id = ?
             AND status IN ('running', 'interrupted')`,
        )
        .run(failure, now, id, workspaceId);
      this.appendAgentWorkflowEventInTransaction(workspaceId, id, {
        type: "workflow.cancelled",
        payload: { error: failure },
      });
    });
    return this.getAgentWorkflow(workspaceId, id);
  }

  resumeAgentWorkflow(workspaceId, workflowId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    const now = new Date().toISOString();
    this.withTransaction(() => {
      const workflow = this.db
        .prepare(
          `SELECT id
           FROM agent_workflows
           WHERE id = ? AND workspace_id = ? AND status IN ('running', 'interrupted', 'failed')`,
        )
        .get(id, workspaceId);
      if (!workflow) {
        throw new ApiError(
          409,
          "Only interrupted, failed, or running workflows can resume.",
        );
      }
      this.expireAgentTaskLeasesInTransaction(workspaceId, id);
      const live = this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM task_attempts a
           JOIN agent_workflows w ON w.id = a.workflow_id
           WHERE a.workflow_id = ? AND w.workspace_id = ?
             AND a.status = 'running' AND a.lease_expires_at > ?`,
        )
        .get(id, workspaceId, new Date().toISOString());
      if (Number(live?.count || 0) > 0) {
        throw new ApiError(
          409,
          "The workflow still has a live lease and cannot be resumed concurrently.",
        );
      }
      this.db
        .prepare(
          `UPDATE agent_workflows
           SET status = 'running', error = NULL, completed_at = NULL
           WHERE id = ? AND workspace_id = ?`,
        )
        .run(id, workspaceId);
      const reopened = this.db
        .prepare(
          `UPDATE agent_tasks
           SET status = 'queued', error = NULL, available_at = ?,
               max_attempts = CASE
                 WHEN attempt_count >= max_attempts
                   THEN attempt_count + 1
                 ELSE max_attempts
               END,
               completed_at = NULL
           WHERE workflow_id = ? AND workspace_id = ?
             AND status IN ('running', 'failed')`,
        )
        .run(now, id, workspaceId);
      this.appendAgentWorkflowEventInTransaction(workspaceId, id, {
        type: "workflow.resumed",
        payload: { reopenedTasks: reopened.changes },
      });
    });
    return this.getAgentWorkflow(workspaceId, id);
  }

  reconcileAgentWorkflowStatus(workspaceId, workflowId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    this.withTransaction(() => {
      const workflow = this.db
        .prepare(
          `SELECT status
           FROM agent_workflows
           WHERE id = ? AND workspace_id = ?`,
        )
        .get(id, workspaceId);
      if (!workflow) throw new ApiError(404, "Agent workflow not found.");
      if (workflow.status !== "running") return;

      this.failBlockedAgentTasksInTransaction(workspaceId, id);
      const progress = this.getAgentWorkflowProgress(workspaceId, id);
      let status = null;
      let error = null;
      if (progress.total > 0 && progress.completed === progress.total) {
        status = "completed";
      } else if (
        progress.running === 0 &&
        progress.queued === 0 &&
        progress.failed > 0
      ) {
        status = "failed";
        error = "One or more required tasks failed.";
      } else if (
        progress.running === 0 &&
        progress.queued === 0 &&
        progress.cancelled > 0
      ) {
        status = "cancelled";
        error = "Workflow cancelled.";
      }
      if (!status) {
        this.refreshAgentWorkflowCheckpointInTransaction(workspaceId, id);
        return;
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE agent_workflows
           SET status = ?, error = ?, completed_at = ?,
               checkpoint_json = COALESCE(checkpoint_json, ?)
           WHERE id = ? AND workspace_id = ? AND status = 'running'`,
        )
        .run(status, error, now, boundedJson({}), id, workspaceId);
      this.refreshAgentWorkflowCheckpointInTransaction(workspaceId, id);
      this.appendAgentWorkflowEventInTransaction(workspaceId, id, {
        type: `workflow.${status}`,
        payload: { error },
      });
    });
    return this.getAgentWorkflow(workspaceId, id);
  }

  appendAgentWorkflowEvent(workspaceId, workflowId, input) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    return this.withTransaction(() =>
      this.appendAgentWorkflowEventInTransaction(workspaceId, id, input),
    );
  }

  listAgentWorkflowEvents(
    workspaceId,
    workflowId,
    afterSequence = 0,
    limit = 500,
  ) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    const after = clampInteger(afterSequence, 0, Number.MAX_SAFE_INTEGER, 0);
    const rows = this.db
      .prepare(
        `SELECT sequence, event_type, payload_json, created_at
         FROM run_events
         WHERE workspace_id = ? AND workflow_id = ? AND sequence > ?
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(workspaceId, id, after, clampInteger(limit, 1, 2_000, 500));
    return rows.map((row) => ({
      sequence: Number(row.sequence),
      type: row.event_type,
      payload: parseJson(row.payload_json, {}),
      createdAt: row.created_at,
    }));
  }

  createWorker(workspaceId, input) {
    assertWorkspaceId(workspaceId);
    const id =
      input?.id === undefined
        ? randomUUID()
        : requiredString(input.id, "workerId", 120);
    const name = requiredString(input?.name, "name", 120);
    const tokenHash = requiredHash(input?.tokenHash, "tokenHash");
    const capabilities = normalizeWorkerCapabilities(input?.capabilities);
    const leaseSeconds = clampInteger(input?.leaseSeconds, 5, 900, 30);
    const now = new Date().toISOString();
    return this.withTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT workspace_id, token_hash
           FROM workers
           WHERE id = ?`,
        )
        .get(id);
      if (existing && existing.workspace_id !== workspaceId) {
        throw new ApiError(409, "The worker ID belongs to another workspace.");
      }
      const tokenOwner = this.db
        .prepare("SELECT id FROM workers WHERE token_hash = ?")
        .get(tokenHash);
      if (tokenOwner && tokenOwner.id !== id) {
        throw new ApiError(
          409,
          "The worker token is already assigned to another worker.",
        );
      }
      this.db
        .prepare(
          `INSERT INTO workers
            (id, workspace_id, name, token_hash, capabilities_json, status,
             lease_seconds, last_heartbeat_at, created_at, disabled_at)
           VALUES (?, ?, ?, ?, ?, 'online', ?, ?, ?, NULL)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             token_hash = excluded.token_hash,
             capabilities_json = excluded.capabilities_json,
             status = 'online',
             lease_seconds = excluded.lease_seconds,
             last_heartbeat_at = excluded.last_heartbeat_at,
             disabled_at = NULL`,
        )
        .run(
          id,
          workspaceId,
          name,
          tokenHash,
          boundedJson(capabilities),
          leaseSeconds,
          now,
          now,
        );
      return this.getWorkerById(workspaceId, id);
    });
  }

  getWorkerById(workspaceId, workerId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workerId, "workerId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, name, capabilities_json, status, lease_seconds,
                last_heartbeat_at, created_at, disabled_at
         FROM workers
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    return row ? mapWorker(row) : null;
  }

  getWorkerByTokenHash(workspaceId, tokenHash) {
    assertWorkspaceId(workspaceId);
    const hash = requiredHash(tokenHash, "tokenHash");
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, name, capabilities_json, status, lease_seconds,
                last_heartbeat_at, created_at, disabled_at
         FROM workers
         WHERE workspace_id = ? AND token_hash = ? AND disabled_at IS NULL`,
      )
      .get(workspaceId, hash);
    return row ? mapWorker(row) : null;
  }

  getWorkerByTokenHashGlobal(tokenHash) {
    const hash = requiredHash(tokenHash, "tokenHash");
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, name, capabilities_json, status, lease_seconds,
                last_heartbeat_at, created_at, disabled_at
         FROM workers
         WHERE token_hash = ? AND disabled_at IS NULL`,
      )
      .get(hash);
    return row ? mapWorker(row) : null;
  }

  listWorkers(workspaceId) {
    assertWorkspaceId(workspaceId);
    return this.db
      .prepare(
        `SELECT id, workspace_id, name, capabilities_json, status, lease_seconds,
                last_heartbeat_at, created_at, disabled_at
         FROM workers
         WHERE workspace_id = ? AND disabled_at IS NULL
         ORDER BY created_at DESC`,
      )
      .all(workspaceId)
      .map(mapWorker);
  }

  heartbeatWorker(workspaceId, workerId, input = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workerId, "workerId", 120);
    const now = new Date().toISOString();
    const leaseSeconds = input.leaseSeconds
      ? clampInteger(input.leaseSeconds, 5, 900, 30)
      : null;
    const result = this.db
      .prepare(
        `UPDATE workers
         SET status = 'online', last_heartbeat_at = ?,
             lease_seconds = COALESCE(?, lease_seconds)
         WHERE id = ? AND workspace_id = ? AND disabled_at IS NULL`,
      )
      .run(now, leaseSeconds, id, workspaceId);
    if (!result.changes) throw new ApiError(404, "Worker not found.");
    return this.getWorkerById(workspaceId, id);
  }

  registerWorkerSigningKey(workspaceId, workerId, input) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workerId, "workerId", 120);
    const publicKeyPem = requiredString(
      input?.publicKeyPem,
      "publicKeyPem",
      4_096,
      true,
    );
    const fingerprint = requiredHash(input?.fingerprint, "fingerprint");
    const now = new Date().toISOString();

    return this.withTransaction(() => {
      const worker = this.db
        .prepare(
          `SELECT id
           FROM workers
           WHERE id = ? AND workspace_id = ? AND disabled_at IS NULL`,
        )
        .get(id, workspaceId);
      if (!worker) throw new ApiError(404, "Worker not found.");

      const active = this.db
        .prepare(
          `SELECT id, workspace_id, worker_id, public_key_pem, fingerprint,
                  created_at, revoked_at
           FROM worker_signing_keys
           WHERE worker_id = ? AND revoked_at IS NULL`,
        )
        .get(id);
      if (active) {
        if (active.fingerprint === fingerprint) {
          return mapWorkerSigningKey(active);
        }
        throw new ApiError(
          409,
          "The worker already has a different active signing key.",
          { code: "worker_signing_key_conflict" },
        );
      }

      const keyId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO worker_signing_keys
            (id, workspace_id, worker_id, public_key_pem, fingerprint,
             created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(keyId, workspaceId, id, publicKeyPem, fingerprint, now);
      return this.getWorkerSigningKey(workspaceId, id, keyId);
    });
  }

  getWorkerSigningKey(workspaceId, workerId, keyId) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    const id = requiredString(keyId, "keyId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, worker_id, public_key_pem, fingerprint,
                created_at, revoked_at
         FROM worker_signing_keys
         WHERE id = ? AND worker_id = ? AND workspace_id = ?`,
      )
      .get(id, worker, workspaceId);
    return row ? mapWorkerSigningKey(row) : null;
  }

  getActiveWorkerSigningKey(workspaceId, workerId, keyId) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    const id = requiredString(keyId, "keyId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, worker_id, public_key_pem, fingerprint,
                created_at, revoked_at
         FROM worker_signing_keys
         WHERE id = ? AND worker_id = ? AND workspace_id = ?
           AND revoked_at IS NULL`,
      )
      .get(id, worker, workspaceId);
    return row ? mapWorkerSigningKey(row) : null;
  }

  listWorkerSigningKeys(workspaceId, workerId) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    return this.db
      .prepare(
        `SELECT id, workspace_id, worker_id, public_key_pem, fingerprint,
                created_at, revoked_at
         FROM worker_signing_keys
         WHERE worker_id = ? AND workspace_id = ?
         ORDER BY created_at DESC`,
      )
      .all(worker, workspaceId)
      .map(mapWorkerSigningKey);
  }

  revokeWorkerSigningKey(workspaceId, workerId, keyId) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    const id = requiredString(keyId, "keyId", 120);
    const now = new Date().toISOString();
    return this.withTransaction(() => {
      const result = this.db
        .prepare(
          `UPDATE worker_signing_keys
           SET revoked_at = ?
           WHERE id = ? AND worker_id = ? AND workspace_id = ?
             AND revoked_at IS NULL`,
        )
        .run(now, id, worker, workspaceId);
      if (!result.changes) return false;
      this.db
        .prepare(
          `UPDATE worker_attestations
           SET revoked_at = COALESCE(revoked_at, ?)
           WHERE key_id = ? AND worker_id = ? AND workspace_id = ?
             AND revoked_at IS NULL`,
        )
        .run(now, id, worker, workspaceId);
      return true;
    });
  }

  createWorkerAttestationChallenge(workspaceId, workerId, input) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    const keyId = requiredString(input?.keyId, "keyId", 120);
    const nonce = requiredString(input?.nonce, "nonce", 256);
    const protocolVersion = requiredString(
      input?.protocolVersion,
      "protocolVersion",
      120,
    );
    const nonceDigest = requiredHash(input?.nonceHash, "nonceHash");
    const createdAt = requiredIsoDate(
      input?.createdAt || new Date(),
      "createdAt",
    );
    const expiresAt = requiredIsoDate(input?.expiresAt, "expiresAt");
    if (expiresAt.getTime() <= createdAt.getTime()) {
      throw new ApiError(400, "The attestation challenge expiry is invalid.");
    }
    const key = this.getActiveWorkerSigningKey(workspaceId, worker, keyId);
    if (!key) {
      throw new ApiError(403, "The worker signing key is inactive.");
    }

    const id = randomUUID();
    const createdAtIso = createdAt.toISOString();
    const expiresAtIso = expiresAt.toISOString();
    this.withTransaction(() => {
      this.db
        .prepare(
          `DELETE FROM worker_attestation_challenges
           WHERE expires_at <= ? OR consumed_at IS NOT NULL`,
        )
        .run(createdAtIso);
      this.db
        .prepare(
          `INSERT INTO worker_attestation_challenges
            (id, workspace_id, worker_id, key_id, nonce_hash, protocol_version,
             created_at, expires_at, consumed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          workspaceId,
          worker,
          keyId,
          nonceDigest,
          protocolVersion,
          createdAtIso,
          expiresAtIso,
        );
    });
    return {
      id,
      nonce,
      keyId,
      protocolVersion,
      createdAt: createdAtIso,
      expiresAt: expiresAtIso,
    };
  }

  getWorkerAttestationChallenge(workspaceId, workerId, challengeId) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    const id = requiredString(challengeId, "challengeId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, worker_id, key_id, nonce_hash,
                protocol_version, created_at, expires_at, consumed_at
         FROM worker_attestation_challenges
         WHERE id = ? AND worker_id = ? AND workspace_id = ?`,
      )
      .get(id, worker, workspaceId);
    return row
      ? {
          id: row.id,
          workspaceId: row.workspace_id,
          workerId: row.worker_id,
          keyId: row.key_id,
          nonceHash: row.nonce_hash,
          protocolVersion: row.protocol_version,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          consumedAt: row.consumed_at,
        }
      : null;
  }

  recordWorkerAttestation(workspaceId, workerId, input) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    const challengeId = requiredString(input?.challengeId, "challengeId", 120);
    const keyId = requiredString(input?.keyId, "keyId", 120);
    const claimsJson = boundedJson(input?.claims);
    const signature = requiredString(input?.signature, "signature", 256);
    const now = new Date().toISOString();
    const attestationId = randomUUID();

    return this.withTransaction(() => {
      const key = this.db
        .prepare(
          `SELECT id
           FROM worker_signing_keys
           WHERE id = ? AND worker_id = ? AND workspace_id = ?
             AND revoked_at IS NULL`,
        )
        .get(keyId, worker, workspaceId);
      if (!key) {
        throw new ApiError(403, "The worker signing key is inactive.", {
          code: "worker_signing_key_revoked",
        });
      }
      const consumed = this.db
        .prepare(
          `UPDATE worker_attestation_challenges
           SET consumed_at = ?
           WHERE id = ? AND worker_id = ? AND workspace_id = ? AND key_id = ?
             AND consumed_at IS NULL AND expires_at > ?`,
        )
        .run(now, challengeId, worker, workspaceId, keyId, now);
      if (consumed.changes !== 1) {
        throw new ApiError(
          409,
          "The attestation challenge is expired, consumed, or does not match.",
          { code: "attestation_challenge_rejected" },
        );
      }
      const claims = input.claims;
      this.db
        .prepare(
          `INSERT INTO worker_attestations
            (id, workspace_id, worker_id, key_id, protocol_version, claims_json,
             signature, runtime, server_version, sandbox, image_reference,
             image_id, issued_at, expires_at, verified_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          attestationId,
          workspaceId,
          worker,
          keyId,
          claims.protocolVersion,
          claimsJson,
          signature,
          claims.runtime,
          claims.serverVersion,
          claims.sandbox,
          claims.image,
          claims.imageId,
          claims.issuedAt,
          claims.expiresAt,
          now,
        );
      return this.getWorkerAttestation(workspaceId, worker, attestationId);
    });
  }

  getWorkerAttestation(workspaceId, workerId, attestationId) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    const id = requiredString(attestationId, "attestationId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, worker_id, key_id, protocol_version,
                claims_json, signature, runtime, server_version, sandbox,
                image_reference, image_id, issued_at, expires_at, verified_at,
                revoked_at
         FROM worker_attestations
         WHERE id = ? AND worker_id = ? AND workspace_id = ?`,
      )
      .get(id, worker, workspaceId);
    return row ? mapWorkerAttestation(row) : null;
  }

  getCurrentWorkerAttestation(workspaceId, workerId, now = new Date()) {
    assertWorkspaceId(workspaceId);
    const worker = requiredString(workerId, "workerId", 120);
    const nowIso = requiredIsoDate(now, "now").toISOString();
    const row = this.db
      .prepare(
        `SELECT a.id, a.workspace_id, a.worker_id, a.key_id,
                a.protocol_version, a.claims_json, a.signature, a.runtime,
                a.server_version, a.sandbox, a.image_reference, a.image_id,
                a.issued_at, a.expires_at, a.verified_at, a.revoked_at
         FROM worker_attestations a
         JOIN worker_signing_keys k ON k.id = a.key_id
         JOIN workers w ON w.id = a.worker_id
         WHERE a.workspace_id = ? AND a.worker_id = ?
           AND a.revoked_at IS NULL AND a.expires_at > ?
           AND a.sandbox = 'container'
           AND k.revoked_at IS NULL AND k.worker_id = a.worker_id
           AND w.workspace_id = a.workspace_id AND w.disabled_at IS NULL
         ORDER BY a.expires_at DESC
         LIMIT 1`,
      )
      .get(workspaceId, worker, nowIso);
    return row ? mapWorkerAttestation(row) : null;
  }

  acquireAdmissionLease(input) {
    const scope = requiredScope(input?.scope);
    const ownerId = requiredString(input?.ownerId, "ownerId", 120);
    const capacity = clampInteger(input?.capacity, 1, 10_000, 1);
    const ttlMs = clampInteger(input?.ttlMs, 5_000, 900_000, 30_000);
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

    return this.withTransaction(() => {
      this.db
        .prepare("DELETE FROM admission_leases WHERE expires_at <= ?")
        .run(nowIso);
      const existing = this.db
        .prepare(
          `SELECT id, scope, owner_id, acquired_at, expires_at
           FROM admission_leases
           WHERE scope = ? AND owner_id = ?`,
        )
        .get(scope, ownerId);
      if (existing) {
        this.db
          .prepare(
            `UPDATE admission_leases
             SET expires_at = ?
             WHERE id = ?`,
          )
          .run(expiresAt, existing.id);
        return {
          acquired: true,
          lease: mapAdmissionLease({
            ...existing,
            expires_at: expiresAt,
          }),
          active: this.countAdmissionLeases(scope, nowIso),
          capacity,
          retryAfterSeconds: 0,
        };
      }
      const active = this.countAdmissionLeases(scope, nowIso);
      if (active >= capacity) {
        return {
          acquired: false,
          lease: null,
          active,
          capacity,
          retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1_000)),
        };
      }
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO admission_leases
            (id, scope, owner_id, acquired_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, scope, ownerId, nowIso, expiresAt);
      return {
        acquired: true,
        lease: {
          id,
          scope,
          ownerId,
          acquiredAt: nowIso,
          expiresAt,
        },
        active: active + 1,
        capacity,
        retryAfterSeconds: 0,
      };
    });
  }

  renewAdmissionLease(leaseId, ownerId, ttlMs) {
    const id = requiredString(leaseId, "leaseId", 120);
    const owner = requiredString(ownerId, "ownerId", 120);
    const ttl = clampInteger(ttlMs, 5_000, 900_000, 30_000);
    const now = new Date();
    const result = this.db
      .prepare(
        `UPDATE admission_leases
         SET expires_at = ?
         WHERE id = ? AND owner_id = ? AND expires_at > ?`,
      )
      .run(
        new Date(now.getTime() + ttl).toISOString(),
        id,
        owner,
        now.toISOString(),
      );
    return result.changes === 1;
  }

  releaseAdmissionLease(leaseId, ownerId) {
    const id = requiredString(leaseId, "leaseId", 120);
    const owner = requiredString(ownerId, "ownerId", 120);
    const result = this.db
      .prepare("DELETE FROM admission_leases WHERE id = ? AND owner_id = ?")
      .run(id, owner);
    return result.changes === 1;
  }

  getAdmissionSnapshot(now = new Date()) {
    const nowIso = requiredIsoDate(now, "now").toISOString();
    return this.withTransaction(() => {
      this.db
        .prepare("DELETE FROM admission_leases WHERE expires_at <= ?")
        .run(nowIso);
      return this.db
        .prepare(
          `SELECT scope, COUNT(*) AS active
           FROM admission_leases
           WHERE expires_at > ?
           GROUP BY scope
           ORDER BY scope`,
        )
        .all(nowIso)
        .map((row) => ({
          scope: row.scope,
          active: Number(row.active),
        }));
    });
  }

  getRuntimeMetricsSnapshot(now = new Date()) {
    const nowDate = requiredIsoDate(now, "now");
    const nowIso = nowDate.toISOString();
    const workflowStatuses = statusCounts(
      this.db
        .prepare(
          `SELECT status, COUNT(*) AS count
           FROM agent_workflows
           GROUP BY status`,
        )
        .all(),
      ["running", "interrupted", "completed", "failed", "cancelled"],
    );
    const taskStatuses = statusCounts(
      this.db
        .prepare(
          `SELECT status, COUNT(*) AS count
           FROM agent_tasks
           GROUP BY status`,
        )
        .all(),
      ["queued", "running", "completed", "failed", "cancelled", "skipped"],
    );
    const attemptStatuses = statusCounts(
      this.db
        .prepare(
          `SELECT status, COUNT(*) AS count
           FROM task_attempts
           GROUP BY status`,
        )
        .all(),
      ["running", "completed", "failed", "cancelled", "expired"],
    );
    const ready = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM agent_tasks t
           JOIN agent_workflows w ON w.id = t.workflow_id
           WHERE w.status = 'running'
             AND t.status = 'queued'
             AND t.available_at <= ?
             AND t.attempt_count < t.max_attempts
             AND NOT EXISTS (
               SELECT 1
               FROM agent_task_edges e
               JOIN agent_tasks dependency ON dependency.id = e.from_task_id
               WHERE e.to_task_id = t.id
                 AND dependency.status <> 'completed'
             )`,
        )
        .get(nowIso)?.count || 0,
    );
    const retryDelayed = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM agent_tasks t
           JOIN agent_workflows w ON w.id = t.workflow_id
           WHERE w.status = 'running'
             AND t.status = 'queued'
             AND t.available_at > ?`,
        )
        .get(nowIso)?.count || 0,
    );
    const latencyRows = this.db
      .prepare(
        `SELECT t.available_at, a.started_at
         FROM task_attempts a
         JOIN agent_tasks t ON t.id = a.task_id
         ORDER BY a.started_at DESC
         LIMIT 5000`,
      )
      .all();
    const claimLatencies = latencyRows
      .map((row) => {
        const availableAt = tryParseStoredTimestamp(row.available_at);
        const startedAt = tryParseStoredTimestamp(row.started_at);
        if (availableAt === null || startedAt === null) {
          return null;
        }
        return Math.max(0, startedAt - availableAt);
      })
      .filter((value) => value !== null);
    const retryEvents = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM run_events
           WHERE event_type = 'task.failed'
             AND json_extract(payload_json, '$.exhausted') = 0`,
        )
        .get()?.count || 0,
    );
    const leaseExpiredEvents = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM run_events
           WHERE event_type = 'task.lease_expired'`,
        )
        .get()?.count || 0,
    );
    const workers = {
      statuses: { online: 0, stale: 0, disabled: 0 },
      runningTasks: 0,
      saturated: 0,
    };
    const workerRows = this.db
      .prepare(
        `SELECT w.status, w.lease_seconds, w.last_heartbeat_at, w.disabled_at,
                w.capabilities_json,
                SUM(CASE WHEN a.status = 'running' THEN 1 ELSE 0 END)
                  AS running_tasks
         FROM workers w
         LEFT JOIN task_attempts a ON a.worker_id = w.id
         GROUP BY w.id`,
      )
      .all();
    for (const row of workerRows) {
      const disabled =
        Boolean(row.disabled_at) || String(row.status || "") === "disabled";
      if (disabled) {
        workers.statuses.disabled += 1;
        continue;
      }
      const heartbeatAt = tryParseStoredTimestamp(row.last_heartbeat_at);
      const leaseMs = clampInteger(row.lease_seconds, 5, 900, 30) * 1_000;
      const online =
        heartbeatAt !== null && heartbeatAt > nowDate.getTime() - leaseMs;
      if (online) {
        workers.statuses.online += 1;
      } else {
        workers.statuses.stale += 1;
      }
      const runningTasks = Number(row.running_tasks) || 0;
      workers.runningTasks += runningTasks;
      const capabilities = parseJson(row.capabilities_json, {});
      const maxConcurrency = clampInteger(
        capabilities?.maxConcurrency,
        1,
        32,
        1,
      );
      if (online && runningTasks >= maxConcurrency) {
        workers.saturated += 1;
      }
    }
    const admissionLeases = this.db
      .prepare(
        `SELECT scope, COUNT(*) AS active
         FROM admission_leases
         WHERE expires_at > ?
         GROUP BY scope
         ORDER BY scope`,
      )
      .all(nowIso)
      .map((row) => ({
        scope: row.scope,
        active: Number(row.active),
      }));
    const sandboxRuns = { success: 0, failure: 0, unknown: 0 };
    const completedResults = this.db
      .prepare(
        `SELECT result_json
         FROM task_attempts
         WHERE status = 'completed'
         ORDER BY completed_at DESC
         LIMIT 50000`,
      )
      .all();
    for (const row of completedResults) {
      const result = parseJson(row.result_json, null);
      const exitCode = result?.sandbox?.exitCode;
      if (typeof exitCode !== "number" || !Number.isFinite(exitCode)) {
        sandboxRuns.unknown += 1;
      } else if (exitCode === 0) {
        sandboxRuns.success += 1;
      } else {
        sandboxRuns.failure += 1;
      }
    }
    return {
      agentWorkflows: workflowStatuses,
      agentTasks: taskStatuses,
      taskAttempts: attemptStatuses,
      queue: { ready, retryDelayed },
      taskClaimLatencyMs: durationPercentiles(claimLatencies),
      taskEvents: {
        retry: retryEvents,
        leaseExpired: leaseExpiredEvents,
      },
      workers,
      admissionLeases,
      sandboxRuns,
    };
  }

  countAdmissionLeases(scope, nowIso) {
    return Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS active
           FROM admission_leases
           WHERE scope = ? AND expires_at > ?`,
        )
        .get(scope, nowIso)?.active || 0,
    );
  }

  disableWorker(workspaceId, workerId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workerId, "workerId", 120);
    const now = new Date().toISOString();
    return this.withTransaction(() => {
      const result = this.db
        .prepare(
          `UPDATE workers
           SET status = 'disabled', disabled_at = ?
           WHERE id = ? AND workspace_id = ? AND disabled_at IS NULL`,
        )
        .run(now, id, workspaceId);
      if (!result.changes) return false;
      this.db
        .prepare(
          `UPDATE worker_signing_keys
           SET revoked_at = COALESCE(revoked_at, ?)
           WHERE worker_id = ? AND workspace_id = ?`,
        )
        .run(now, id, workspaceId);
      this.db
        .prepare(
          `UPDATE worker_attestations
           SET revoked_at = COALESCE(revoked_at, ?)
           WHERE worker_id = ? AND workspace_id = ?`,
        )
        .run(now, id, workspaceId);
      return true;
    });
  }

  reconcileInterruptedAgentWorkflows(workspaceId = null) {
    const normalizedWorkspaceId = String(workspaceId || "").trim() || null;
    return this.withTransaction(() => {
      const now = new Date().toISOString();
      const workflows = this.db
        .prepare(
          `SELECT id, workspace_id
           FROM agent_workflows
           WHERE status = 'running'
             AND (? IS NULL OR workspace_id = ?)`,
        )
        .all(normalizedWorkspaceId, normalizedWorkspaceId);
      for (const workflow of workflows) {
        this.db
          .prepare(
            `UPDATE task_attempts
             SET status = 'expired', error = 'Worker interrupted by a runtime restart.',
                 completed_at = ?
             WHERE workflow_id = ? AND status = 'running'`,
          )
          .run(now, workflow.id);
        this.db
          .prepare(
            `UPDATE agent_tasks
             SET status = CASE
                   WHEN attempt_count >= max_attempts THEN 'failed'
                   ELSE 'queued'
                 END,
                 error = CASE
                   WHEN attempt_count >= max_attempts
                     THEN 'Interrupted after the final allowed attempt.'
                   ELSE NULL
                 END,
                 available_at = ?,
                 completed_at = CASE
                   WHEN attempt_count >= max_attempts THEN ?
                   ELSE NULL
                 END
             WHERE workflow_id = ? AND status = 'running'`,
          )
          .run(now, now, workflow.id);
        this.failBlockedAgentTasksInTransaction(
          workflow.workspace_id,
          workflow.id,
        );
        const progress = this.getAgentWorkflowProgress(
          workflow.workspace_id,
          workflow.id,
        );
        const terminalStatus =
          progress.completed === progress.total ? "completed" : "interrupted";
        this.db
          .prepare(
            `UPDATE agent_workflows
             SET status = ?,
                 error = ?,
                 completed_at = ?,
                 checkpoint_json = COALESCE(checkpoint_json, ?)
             WHERE id = ? AND status = 'running'`,
          )
          .run(
            terminalStatus,
            terminalStatus === "completed"
              ? null
              : "Interrupted by a runtime restart.",
            terminalStatus === "completed" ? now : null,
            boundedJson({
              version: 1,
              capturedAt: now,
              reason: "runtime-restart",
            }),
            workflow.id,
          );
        this.refreshAgentWorkflowCheckpointInTransaction(
          workflow.workspace_id,
          workflow.id,
        );
        this.appendAgentWorkflowEventInTransaction(
          workflow.workspace_id,
          workflow.id,
          {
            type: `workflow.${terminalStatus}`,
            payload: {
              recoverable: terminalStatus !== "completed",
              reason: "runtime-restart",
            },
          },
        );
      }
      return workflows.length;
    });
  }

  getAgentWorkflowProgress(workspaceId, workflowId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(workflowId, "workflowId", 120);
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM agent_tasks
         WHERE workflow_id = ? AND workspace_id = ?
         GROUP BY status`,
      )
      .all(id, workspaceId);
    const counts = Object.fromEntries(
      rows.map((row) => [row.status, Number(row.count)]),
    );
    return {
      queued: counts.queued || 0,
      running: counts.running || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      cancelled: counts.cancelled || 0,
      total: Object.values(counts).reduce((sum, count) => sum + count, 0),
    };
  }

  mapAgentWorkflow(row) {
    const tasks = this.db
      .prepare(
        `SELECT id, workflow_id, workspace_id, node_key, role, title, sequence,
                status, input_json, output_json, error, max_attempts,
                retry_delay_ms, timeout_ms, available_at, attempt_count,
                created_at, started_at, completed_at
         FROM agent_tasks
         WHERE workflow_id = ? AND workspace_id = ?
         ORDER BY sequence ASC`,
      )
      .all(row.id, row.workspace_id)
      .map((task) =>
        mapAgentTask(task, this.loadTaskDependencies(row.id, task.id)),
      );
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      agentRunId: row.agent_run_id || null,
      key: row.graph_key,
      name: row.name,
      version: Number(row.version),
      status: row.status,
      graph: parseJson(row.graph_json, {}),
      checkpoint: row.checkpoint_json
        ? parseJson(row.checkpoint_json, null)
        : null,
      maxConcurrency: Number(row.max_concurrency),
      error: row.error,
      createdAt: row.created_at,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      tasks,
      progress: this.getAgentWorkflowProgress(row.workspace_id, row.id),
    };
  }

  loadTaskDependencies(workflowId, taskId) {
    return this.db
      .prepare(
        `SELECT dependency.node_key
         FROM agent_task_edges e
         JOIN agent_tasks dependency ON dependency.id = e.from_task_id
         WHERE e.workflow_id = ? AND e.to_task_id = ?
         ORDER BY dependency.sequence ASC`,
      )
      .all(workflowId, taskId)
      .map((row) => row.node_key);
  }

  getTaskAttempt(workspaceId, workflowId, attemptId) {
    const row = this.db
      .prepare(
        `SELECT a.id, a.workflow_id, a.task_id, a.attempt_number, a.worker_id,
                a.status, a.lease_expires_at, a.heartbeat_at, a.result_json,
                a.error, a.started_at, a.completed_at
         FROM task_attempts a
         JOIN agent_workflows w ON w.id = a.workflow_id
         WHERE a.id = ? AND a.workflow_id = ? AND w.workspace_id = ?`,
      )
      .get(attemptId, workflowId, workspaceId);
    return row ? mapTaskAttempt(row) : null;
  }

  /**
   * @param {{
   *   workspaceId: string,
   *   workflowId: string,
   *   attemptId: string,
   *   leaseHash: string,
   *   workerId?: string | null
   * }} input
   */
  getTaskAttemptForOutcomeInTransaction({
    workspaceId,
    workflowId: workflow,
    attemptId,
    leaseHash,
    workerId = null,
  }) {
    const row = this.db
      .prepare(
        `SELECT a.id, a.task_id, a.attempt_number, a.status AS attempt_status,
                a.lease_expires_at, a.result_json, a.error,
                t.max_attempts, t.retry_delay_ms
         FROM task_attempts a
         JOIN agent_tasks t ON t.id = a.task_id
         JOIN agent_workflows w ON w.id = a.workflow_id
         WHERE a.id = ? AND a.workflow_id = ? AND w.workspace_id = ?
           AND a.lease_token_hash = ?
           AND (? IS NULL OR a.worker_id = ?)`,
      )
      .get(attemptId, workflow, workspaceId, leaseHash, workerId, workerId);
    if (!row) throw new ApiError(404, "Task attempt not found.");
    return row;
  }

  assertAttemptLeaseActiveInTransaction(attempt) {
    if (
      parseStoredTimestamp(attempt.lease_expires_at, "task lease_expires_at") <=
      Date.now()
    ) {
      throw new ApiError(409, "The task lease has expired.");
    }
  }

  replayCompletedAgentTaskAttemptInTransaction({
    workspaceId,
    workflowId,
    attempt,
    output,
  }) {
    const storedOutput = parseJson(attempt.result_json, undefined);
    const requestedOutput = parseJson(output, undefined);
    if (
      attempt.attempt_status !== "completed" ||
      !jsonValuesEqual(storedOutput, requestedOutput)
    ) {
      throw taskAttemptOutcomeConflict();
    }
    return this.replayTaskAttemptEventInTransaction({
      workspaceId,
      workflowId,
      attempt,
      eventType: "task.completed",
    });
  }

  replayFailedAgentTaskAttemptInTransaction({
    workspaceId,
    workflowId,
    attempt,
    failure,
    cancelled,
  }) {
    const expectedStatus = cancelled ? "cancelled" : "failed";
    if (
      attempt.attempt_status !== expectedStatus ||
      attempt.error !== failure
    ) {
      throw taskAttemptOutcomeConflict();
    }
    return this.replayTaskAttemptEventInTransaction({
      workspaceId,
      workflowId,
      attempt,
      eventType: cancelled ? "task.cancelled" : "task.failed",
    });
  }

  replayTaskAttemptEventInTransaction({
    workspaceId,
    workflowId,
    attempt,
    eventType,
  }) {
    const task = this.getAgentTaskInTransaction(workflowId, attempt.task_id);
    const record = this.getTaskAttemptInTransaction(workflowId, attempt.id);
    const event = this.getTaskAttemptTerminalEventInTransaction({
      workspaceId,
      workflowId,
      taskId: attempt.task_id,
      attemptNumber: record.attemptNumber,
      eventType,
    });
    return {
      task,
      attempt: record,
      event,
      replayed: true,
    };
  }

  getTaskAttemptTerminalEventInTransaction({
    workspaceId,
    workflowId,
    taskId,
    attemptNumber,
    eventType,
  }) {
    const rows = this.db
      .prepare(
        `SELECT sequence, event_type, payload_json, created_at
         FROM run_events
         WHERE workspace_id = ? AND workflow_id = ?
           AND event_type IN ('task.completed', 'task.failed', 'task.cancelled')
         ORDER BY sequence DESC`,
      )
      .all(workspaceId, workflowId);
    const event = rows
      .map((row) => ({
        sequence: Number(row.sequence),
        type: row.event_type,
        payload: parseJson(row.payload_json, {}),
        createdAt: row.created_at,
      }))
      .find(
        (candidate) =>
          candidate.type === eventType &&
          candidate.payload?.taskId === taskId &&
          Number(candidate.payload?.attempt) === Number(attemptNumber),
      );
    if (!event) {
      throw new ApiError(500, "The committed task attempt event is missing.", {
        code: "task_attempt_event_missing",
      });
    }
    return event;
  }

  getAgentTaskInTransaction(workflowId, taskId) {
    const row = this.db
      .prepare(
        `SELECT id, workflow_id, workspace_id, node_key, role, title, sequence,
                status, input_json, output_json, error, max_attempts,
                retry_delay_ms, timeout_ms, available_at, attempt_count,
                created_at, started_at, completed_at
         FROM agent_tasks
         WHERE workflow_id = ? AND id = ?`,
      )
      .get(workflowId, taskId);
    if (!row) throw new ApiError(404, "Agent task not found.");
    return mapAgentTask(row, this.loadTaskDependencies(workflowId, taskId));
  }

  getTaskAttemptInTransaction(workflowId, attemptId) {
    const row = this.db
      .prepare(
        `SELECT id, workflow_id, task_id, attempt_number, worker_id, status,
                lease_expires_at, heartbeat_at, result_json, error, started_at,
                completed_at
         FROM task_attempts
         WHERE workflow_id = ? AND id = ?`,
      )
      .get(workflowId, attemptId);
    if (!row) throw new ApiError(404, "Task attempt not found.");
    return mapTaskAttempt(row);
  }

  appendAgentWorkflowEventInTransaction(workspaceId, workflowId, input) {
    const type = requiredString(input?.type, "event type", 120);
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
         FROM run_events
         WHERE workflow_id = ?`,
      )
      .get(workflowId);
    const sequence = Number(row?.sequence || 1);
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO run_events
          (workflow_id, workspace_id, sequence, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workflowId,
        workspaceId,
        sequence,
        type,
        boundedJson(input?.payload ?? {}),
        createdAt,
      );
    return { sequence, type, payload: input?.payload ?? {}, createdAt };
  }

  refreshAgentWorkflowCheckpointInTransaction(workspaceId, workflowId) {
    const tasks = this.db
      .prepare(
        `SELECT node_key, role, status, output_json, error, completed_at
         FROM agent_tasks
         WHERE workflow_id = ? AND workspace_id = ?
         ORDER BY sequence ASC`,
      )
      .all(workflowId, workspaceId);
    const checkpoint = {
      version: 1,
      capturedAt: new Date().toISOString(),
      completedTasks: Object.fromEntries(
        tasks
          .filter((task) => task.status === "completed")
          .map((task) => [
            task.node_key,
            {
              role: task.role,
              output: parseJson(task.output_json, {}),
              completedAt: task.completed_at,
            },
          ]),
      ),
      failedTasks: Object.fromEntries(
        tasks
          .filter((task) => task.status === "failed")
          .map((task) => [
            task.node_key,
            { error: task.error, completedAt: task.completed_at },
          ]),
      ),
    };
    this.db
      .prepare(
        "UPDATE agent_workflows SET checkpoint_json = ? WHERE id = ? AND workspace_id = ?",
      )
      .run(boundedJson(checkpoint), workflowId, workspaceId);
  }

  runHousekeeping(options = {}) {
    const now = Date.now();
    const currentTime = new Date(now).toISOString();
    const cutoffs = {
      workflowRuns: retentionCutoff(now, options.workflowRetentionDays, 90),
      agentRuns: retentionCutoff(now, options.agentRetentionDays, 90),
      knowledge: retentionCutoff(now, options.knowledgeRetentionDays, 30),
      proposals: retentionCutoff(now, options.proposalRetentionDays, 90),
      audit: retentionCutoff(now, options.auditRetentionDays, 365),
      usage: retentionCutoff(now, options.usageRetentionDays, 365),
    };
    return this.withTransaction(() => {
      const expiredProposals = this.expireRepositoryProposalsInTransaction({
        now: currentTime,
        source: "housekeeping",
      });
      const sessions = this.cleanupExpiredSessions();
      const mfaChallenges = this.cleanupExpiredMfaChallenges();
      const workflowRuns = this.db
        .prepare(
          `UPDATE workflow_runs
           SET deleted_at = ?
           WHERE deleted_at IS NULL
             AND status NOT IN ('running', 'queued')
             AND started_at < ?`,
        )
        .run(new Date().toISOString(), cutoffs.workflowRuns).changes;
      const agentRuns = this.db
        .prepare(
          `UPDATE agent_runs
           SET deleted_at = ?
           WHERE deleted_at IS NULL
             AND status NOT IN ('running', 'queued')
             AND started_at < ?`,
        )
        .run(new Date().toISOString(), cutoffs.agentRuns).changes;
      const knowledge = this.db
        .prepare(
          `UPDATE knowledge_chunks
           SET deleted_at = ?
           WHERE deleted_at IS NULL AND created_at < ?`,
        )
        .run(new Date().toISOString(), cutoffs.knowledge).changes;
      const proposals = this.db
        .prepare(
          `UPDATE repository_proposals
           SET deleted_at = ?
           WHERE deleted_at IS NULL
             AND status IN ('expired', 'rejected', 'failed', 'applied')
             AND created_at < ?`,
        )
        .run(new Date().toISOString(), cutoffs.proposals).changes;
      const audit = this.db
        .prepare("DELETE FROM audit_log WHERE created_at < ?")
        .run(cutoffs.audit).changes;
      const usage = this.db
        .prepare("DELETE FROM usage_events WHERE created_at < ?")
        .run(cutoffs.usage).changes;
      return {
        expiredProposals,
        sessions,
        mfaChallenges,
        workflowRuns,
        agentRuns,
        knowledge,
        proposals,
        audit,
        usage,
        cutoffs,
      };
    });
  }

  getDatabaseHealth() {
    if (this.closed) {
      return {
        ok: false,
        schema: this.schemaInfo || null,
        error: "The database connection is closed.",
      };
    }
    try {
      const ok = this.db.prepare("SELECT 1 AS ok").get()?.ok === 1;
      return {
        ok,
        schema: getSchemaInfo(this.db),
        journalMode: this.db.prepare("PRAGMA journal_mode").get()?.journal_mode,
        foreignKeys:
          this.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys === 1,
      };
    } catch (error) {
      return {
        ok: false,
        schema: this.schemaInfo || null,
        error:
          error instanceof Error
            ? error.message
            : "Database health check failed.",
      };
    }
  }

  get(workspaceId) {
    assertWorkspaceId(workspaceId);
    const row = this.db
      .prepare(
        `SELECT id, name, state_json, revision, created_at, updated_at,
                repository_key
         FROM workspaces
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(workspaceId);

    if (!row) return null;

    return {
      id: row.id,
      name: row.name,
      state: JSON.parse(sqliteText(row.state_json, "workspace state_json")),
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      repositoryKey: row.repository_key,
    };
  }

  save(workspaceId, state, expectedRevision = 0) {
    assertWorkspaceId(workspaceId);
    assertWorkspaceState(state);
    const revision = Number(expectedRevision);
    if (!Number.isInteger(revision) || revision < 0) {
      throw new ApiError(400, "The workspace revision is invalid.");
    }

    const now = new Date().toISOString();
    const serialized = JSON.stringify(state);

    return this.withTransaction(() => {
      const current = this.db
        .prepare(
          "SELECT revision FROM workspaces WHERE id = ? AND deleted_at IS NULL",
        )
        .get(workspaceId);

      if (!current) {
        throw new ApiError(404, "Workspace not found.");
      }

      if (current.revision !== revision) {
        throw new ApiError(409, "The workspace changed in another session.", {
          revision: current.revision,
        });
      }

      this.db
        .prepare(
          `UPDATE workspaces
           SET state_json = ?, revision = ?, updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(serialized, revision + 1, now, workspaceId, revision);
      return {
        id: workspaceId,
        state: JSON.parse(serialized),
        revision: revision + 1,
        updatedAt: now,
      };
    });
  }

  delete(workspaceId) {
    assertWorkspaceId(workspaceId);
    return this.withTransaction(() => {
      const now = new Date().toISOString();
      const workspace = this.db
        .prepare(
          `UPDATE workspaces
           SET deleted_at = ?, updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .run(now, now, workspaceId);
      if (!workspace.changes) return false;
      for (const table of [
        "workflow_runs",
        "knowledge_chunks",
        "agent_runs",
        "repository_proposals",
      ]) {
        this.db
          .prepare(
            `UPDATE ${table}
             SET deleted_at = ?
             WHERE workspace_id = ? AND deleted_at IS NULL`,
          )
          .run(now, workspaceId);
      }
      return true;
    });
  }

  createWorkflowRun(workspaceId, input) {
    assertWorkspaceId(workspaceId);
    const workflowId = requiredString(input?.workflowId, "workflowId", 120);
    const workflowName = requiredString(
      input?.workflowName,
      "workflowName",
      180,
    );
    const trigger = requiredString(input?.trigger, "trigger", 500);
    const steps = normalizeSteps(input?.steps);
    const agentRunId = optionalString(input?.agentRunId, 80);
    if (agentRunId) assertRunId(agentRunId);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const runSteps = steps.map((label, index) => ({
      index,
      label,
      status: "queued",
    }));

    this.db
      .prepare(
        `INSERT INTO workflow_runs
          (id, workspace_id, agent_run_id, workflow_id, workflow_name, trigger, status, steps_json, result, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, ?, NULL)`,
      )
      .run(
        id,
        workspaceId,
        agentRunId,
        workflowId,
        workflowName,
        trigger,
        JSON.stringify(runSteps),
        now,
      );

    return this.getWorkflowRun(workspaceId, id);
  }

  updateWorkflowStep(workspaceId, runId, index, status) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    const stepIndex = Number(index);
    if (!Number.isInteger(stepIndex) || stepIndex < 0) {
      throw new ApiError(400, "The workflow step index is invalid.");
    }
    if (
      !["queued", "running", "done", "failed", "cancelled"].includes(status)
    ) {
      throw new ApiError(400, "The workflow step status is invalid.");
    }

    const row = this.db
      .prepare(
        `SELECT steps_json
         FROM workflow_runs
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .get(runId, workspaceId);
    if (!row) throw new ApiError(404, "Workflow run not found.");

    const parsedSteps = JSON.parse(
      sqliteText(row.steps_json, "workflow steps_json"),
    );
    if (!Array.isArray(parsedSteps)) {
      throw new ApiError(500, "The stored workflow steps are invalid.");
    }
    const steps = parsedSteps;
    if (!steps[stepIndex]) {
      throw new ApiError(400, "The workflow step does not exist.");
    }
    steps[stepIndex].status = status;
    this.db
      .prepare(
        "UPDATE workflow_runs SET steps_json = ? WHERE id = ? AND workspace_id = ?",
      )
      .run(JSON.stringify(steps), runId, workspaceId);
    return this.getWorkflowRun(workspaceId, runId);
  }

  completeWorkflowRun(workspaceId, runId, input) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    const status = ["failed", "cancelled"].includes(input?.status)
      ? input.status
      : "completed";
    const result = optionalString(input?.result, 2000);
    const now = new Date().toISOString();
    const update = this.db
      .prepare(
        `UPDATE workflow_runs
         SET status = ?, result = ?, completed_at = ?
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .run(status, result, now, runId, workspaceId);
    if (!update.changes) throw new ApiError(404, "Workflow run not found.");
    return this.getWorkflowRun(workspaceId, runId);
  }

  getWorkflowRun(workspaceId, runId) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, workflow_id, workflow_name, trigger, status,
                steps_json, result, started_at, completed_at, agent_run_id
         FROM workflow_runs
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .get(runId, workspaceId);
    return row ? mapWorkflowRun(row) : null;
  }

  listWorkflowRuns(workspaceId, workflowId = null, limit = 20) {
    assertWorkspaceId(workspaceId);
    const safeLimit = clampInteger(limit, 1, 100, 20);
    const rows = workflowId
      ? this.db
          .prepare(
            `SELECT id, workspace_id, workflow_id, workflow_name, trigger, status,
                    steps_json, result, started_at, completed_at, agent_run_id
             FROM workflow_runs
             WHERE workspace_id = ? AND workflow_id = ? AND deleted_at IS NULL
             ORDER BY started_at DESC
             LIMIT ?`,
          )
          .all(workspaceId, String(workflowId), safeLimit)
      : this.db
          .prepare(
            `SELECT id, workspace_id, workflow_id, workflow_name, trigger, status,
                    steps_json, result, started_at, completed_at, agent_run_id
             FROM workflow_runs
             WHERE workspace_id = ? AND deleted_at IS NULL
             ORDER BY started_at DESC
             LIMIT ?`,
          )
          .all(workspaceId, safeLimit);
    return rows.map(mapWorkflowRun);
  }

  /**
   * @param {string} workspaceId
   * @param {any} input
   * @param {any} [index]
   */
  ingestKnowledge(workspaceId, input, index = null) {
    assertWorkspaceId(workspaceId);
    const itemId = requiredString(input?.itemId, "itemId", 120);
    const name = requiredString(input?.name, "name", 240);
    const content = requiredString(input?.content, "content", 250_000, true);
    const chunks = splitKnowledgeContent(content);
    if (index?.chunks && index.chunks.length !== chunks.length) {
      throw new ApiError(400, "Knowledge embeddings do not match content.");
    }
    const preparedChunks = chunks.map((chunk, chunkIndex) => {
      const candidate = index?.chunks?.[chunkIndex];
      if (candidate && candidate.content !== chunk) {
        throw new ApiError(400, "Knowledge embeddings do not match content.");
      }
      let embedding;
      try {
        embedding = candidate?.embedding
          ? normalizeEmbedding(candidate.embedding)
          : createLocalEmbedding(
              `${name}\n${chunk}`,
              LOCAL_EMBEDDING_DIMENSIONS,
            );
      } catch {
        throw new ApiError(400, "Knowledge embedding is invalid.");
      }
      return {
        content: chunk,
        embedding,
        provider: candidate?.embeddingProvider || LOCAL_EMBEDDING_PROVIDER,
        model: candidate?.embeddingModel || LOCAL_EMBEDDING_MODEL,
        dimension: embedding.length,
      };
    });
    const now = new Date().toISOString();

    this.withTransaction(() => {
      this.db
        .prepare(
          `UPDATE knowledge_chunks
           SET deleted_at = ?
           WHERE workspace_id = ? AND item_id = ? AND deleted_at IS NULL`,
        )
        .run(now, workspaceId, itemId);
      const insert = this.db.prepare(
        `INSERT INTO knowledge_chunks
          (workspace_id, item_id, name, content, chunk_index, created_at,
           embedding_json, embedding_provider, embedding_model,
           embedding_dimension)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      preparedChunks.forEach((chunk, chunkIndex) => {
        insert.run(
          workspaceId,
          itemId,
          name,
          chunk.content,
          chunkIndex,
          now,
          JSON.stringify(chunk.embedding),
          chunk.provider,
          chunk.model,
          chunk.dimension,
        );
      });
    });

    return {
      itemId,
      name,
      chunks: preparedChunks.length,
      characters: content.length,
      indexedAt: now,
      retrieval: index?.retrieval || localRetrievalMetadata(),
    };
  }

  /**
   * @param {string} workspaceId
   * @param {string} query
   * @param {number} [limit]
   * @param {any} [retrieval]
   */
  searchKnowledge(workspaceId, query, limit = 6, retrieval = null) {
    assertWorkspaceId(workspaceId);
    const normalizedQuery = requiredString(query, "query", 500, true);
    const safeLimit = clampInteger(limit, 1, 20, 6);
    const terms =
      Array.isArray(retrieval?.terms) && retrieval.terms.length
        ? retrieval.terms
        : tokenizeKnowledgeText(normalizedQuery);
    if (!terms.length) return [];
    const queryEmbedding = validEmbedding(retrieval?.embedding);
    const localQueryEmbedding =
      validEmbedding(retrieval?.localEmbedding) ||
      createLocalEmbedding(normalizedQuery, LOCAL_EMBEDDING_DIMENSIONS);
    const queryProvider = retrieval?.provider || LOCAL_EMBEDDING_PROVIDER;
    const queryModel = retrieval?.model || LOCAL_EMBEDDING_MODEL;
    const queryDimension =
      Number(retrieval?.dimensions) ||
      queryEmbedding?.length ||
      LOCAL_EMBEDDING_DIMENSIONS;
    const effectiveQueryEmbedding =
      queryEmbedding && queryEmbedding.length === queryDimension
        ? queryEmbedding
        : localQueryEmbedding;
    const effectiveProvider = queryEmbedding
      ? queryProvider
      : LOCAL_EMBEDDING_PROVIDER;
    const effectiveModel = queryEmbedding ? queryModel : LOCAL_EMBEDDING_MODEL;
    const effectiveDimension = queryEmbedding
      ? queryDimension
      : LOCAL_EMBEDDING_DIMENSIONS;

    const rows = this.db
      .prepare(
        `SELECT item_id, name, content, chunk_index, created_at,
                embedding_json, embedding_provider, embedding_model,
                embedding_dimension
         FROM knowledge_chunks
         WHERE workspace_id = ? AND deleted_at IS NULL`,
      )
      .all(workspaceId);

    return rows
      .map((row) => {
        const itemId = sqliteText(row.item_id, "knowledge item id");
        const name = sqliteText(row.name, "knowledge chunk name");
        const content = sqliteText(row.content, "knowledge chunk content");
        const chunkIndex = Number(row.chunk_index);
        const haystack = `${name}\n${content}`.toLowerCase();
        const lexicalScore = terms.reduce((total, term) => {
          const occurrences = countOccurrences(haystack, term);
          return (
            total +
            Math.min(occurrences, 8) *
              (name.toLowerCase().includes(term) ? 3 : 1)
          );
        }, 0);
        const storedEmbedding = validEmbedding(
          parseJson(row.embedding_json, null),
        );
        const storedDimension = Number(row.embedding_dimension) || 0;
        const compatible =
          storedEmbedding &&
          storedDimension === storedEmbedding.length &&
          row.embedding_provider === effectiveProvider &&
          row.embedding_model === effectiveModel &&
          storedDimension === effectiveDimension;
        const documentEmbedding =
          compatible && storedEmbedding
            ? storedEmbedding
            : createLocalEmbedding(
                `${name}\n${content}`,
                LOCAL_EMBEDDING_DIMENSIONS,
              );
        const selectedQueryEmbedding = compatible
          ? effectiveQueryEmbedding
          : localQueryEmbedding;
        const semanticScore = Math.max(
          0,
          cosineSimilarity(selectedQueryEmbedding, documentEmbedding),
        );
        const score = Math.log1p(lexicalScore) * 1.8 + semanticScore * 8;
        const embeddingProvider = compatible
          ? effectiveProvider
          : LOCAL_EMBEDDING_PROVIDER;
        const embeddingModel = compatible
          ? effectiveModel
          : LOCAL_EMBEDDING_MODEL;
        const embeddingDimension = compatible
          ? effectiveDimension
          : LOCAL_EMBEDDING_DIMENSIONS;
        return {
          itemId,
          name,
          chunkIndex,
          score: roundScore(score),
          lexicalScore: roundScore(lexicalScore),
          semanticScore: roundScore(semanticScore),
          snippet: buildKnowledgeSnippet(content, terms),
          indexedAt: row.created_at,
          embeddingProvider,
          embeddingModel,
          embeddingDimension,
        };
      })
      .filter(
        (result) => result.lexicalScore > 0 || result.semanticScore >= 0.08,
      )
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.lexicalScore - left.lexicalScore ||
          right.semanticScore - left.semanticScore ||
          left.itemId.localeCompare(right.itemId) ||
          left.chunkIndex - right.chunkIndex,
      )
      .slice(0, safeLimit);
  }

  deleteKnowledge(workspaceId, itemId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(itemId, "itemId", 120);
    const result = this.db
      .prepare(
        `UPDATE knowledge_chunks
         SET deleted_at = ?
         WHERE workspace_id = ? AND item_id = ? AND deleted_at IS NULL`,
      )
      .run(new Date().toISOString(), workspaceId, id);
    return result.changes > 0;
  }

  createAgentRun(workspaceId, input) {
    assertWorkspaceId(workspaceId);
    const conversationId = optionalString(input?.conversationId, 120);
    const mode = requiredString(input?.mode, "mode", 20);
    if (!["live", "demo"].includes(mode)) {
      throw new ApiError(400, "The agent run mode is invalid.");
    }
    const provider = requiredString(input?.provider, "provider", 80);
    const model = requiredString(input?.model, "model", 160);
    const inputText = optionalString(input?.input, 120_000);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO agent_runs
          (id, workspace_id, conversation_id, mode, provider, model, status, input, result, error, tool_call_count, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, NULL, 0, ?, NULL)`,
      )
      .run(
        id,
        workspaceId,
        conversationId,
        mode,
        provider,
        model,
        inputText,
        now,
      );

    return this.getAgentRun(workspaceId, id);
  }

  createSpecialistExecution(workspaceId, runId, input) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    this.requireAgentRun(workspaceId, runId);
    const role = requiredString(input?.role, "role", 80);
    const sequence = clampInteger(input?.sequence, 0, 10_000, 0);
    const provider = requiredString(input?.provider, "provider", 80);
    const model = requiredString(input?.model, "model", 160);
    const pid =
      input?.pid === undefined || input?.pid === null
        ? null
        : clampInteger(input.pid, 1, Number.MAX_SAFE_INTEGER, null);
    const inputText = optionalString(input?.input, 120_000);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    const executionId = this.withTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id
           FROM specialist_executions
           WHERE workspace_id = ? AND run_id = ? AND sequence = ?`,
        )
        .get(workspaceId, runId, sequence);
      if (existing) {
        this.db
          .prepare(
            `UPDATE specialist_executions
             SET role = ?, status = 'running', pid = ?, provider = ?, model = ?,
                 input = ?, output = NULL, error = NULL, tool_call_count = 0,
                 usage_json = NULL, started_at = ?, completed_at = NULL
             WHERE id = ? AND workspace_id = ? AND run_id = ?`,
          )
          .run(
            role,
            pid,
            provider,
            model,
            inputText,
            now,
            existing.id,
            workspaceId,
            runId,
          );
        return existing.id;
      }

      this.db
        .prepare(
          `INSERT INTO specialist_executions
            (id, workspace_id, run_id, role, sequence, status, pid, provider, model,
             input, output, error, tool_call_count, usage_json, started_at, completed_at)
           VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, NULL)`,
        )
        .run(
          id,
          workspaceId,
          runId,
          role,
          sequence,
          pid,
          provider,
          model,
          inputText,
          now,
        );
      return id;
    });

    return this.getSpecialistExecution(workspaceId, runId, executionId);
  }

  finishSpecialistExecution(workspaceId, runId, executionId, input = {}) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    const id = requiredString(executionId, "executionId", 120);
    const status = ["failed", "cancelled"].includes(input.status)
      ? input.status
      : "completed";
    const output = optionalString(input.output, 120_000);
    const error = optionalString(input.error, 4_000);
    const toolCallCount = clampInteger(input.toolCallCount, 0, 10_000, 0);
    const usageJson =
      input.usage === undefined || input.usage === null
        ? null
        : boundedJson(input.usage);
    const update = this.db
      .prepare(
        `UPDATE specialist_executions
         SET status = ?, output = ?, error = ?, tool_call_count = ?,
             usage_json = ?, completed_at = ?
         WHERE id = ? AND workspace_id = ? AND run_id = ?`,
      )
      .run(
        status,
        output,
        error,
        toolCallCount,
        usageJson,
        new Date().toISOString(),
        id,
        workspaceId,
        runId,
      );
    if (!update.changes) {
      throw new ApiError(404, "Specialist execution not found.");
    }
    return this.getSpecialistExecution(workspaceId, runId, id);
  }

  recordHandoff(workspaceId, runId, input) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    this.requireAgentRun(workspaceId, runId);
    const producerRole = requiredString(
      input?.producerRole,
      "producerRole",
      80,
    );
    const consumerRole = requiredString(
      input?.consumerRole,
      "consumerRole",
      80,
    );
    const sequence = clampInteger(input?.sequence, 0, 10_000, 0);
    const payloadJson = boundedJson(input?.payload ?? {});
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO handoffs
          (id, workspace_id, run_id, producer_role, consumer_role, sequence,
           payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceId,
        runId,
        producerRole,
        consumerRole,
        sequence,
        payloadJson,
        now,
      );
    return this.listHandoffs(workspaceId, runId).find(
      (handoff) => handoff.id === id,
    );
  }

  finishAgentRun(workspaceId, runId, input = {}) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    const status = ["failed", "cancelled"].includes(input.status)
      ? input.status
      : "completed";
    const result = optionalString(input.result, 120_000);
    const error = optionalString(input.error, 4_000);
    const toolCallCount = clampInteger(input.toolCallCount, 0, 10_000, 0);
    const update = this.db
      .prepare(
        `UPDATE agent_runs
         SET status = ?, result = ?, error = ?, tool_call_count = ?, completed_at = ?
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .run(
        status,
        result,
        error,
        toolCallCount,
        new Date().toISOString(),
        runId,
        workspaceId,
      );
    if (!update.changes) throw new ApiError(404, "Agent run not found.");
    return this.getAgentRun(workspaceId, runId);
  }

  recordToolStart(workspaceId, runId, input) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    this.requireAgentRun(workspaceId, runId);
    const executionId = input?.executionId
      ? requiredString(input.executionId, "executionId", 120)
      : null;
    if (executionId) {
      const execution = this.db
        .prepare(
          `SELECT id
           FROM specialist_executions
           WHERE id = ? AND workspace_id = ? AND run_id = ?`,
        )
        .get(executionId, workspaceId, runId);
      if (!execution) {
        throw new ApiError(404, "Specialist execution not found.");
      }
    }
    const callId = requiredString(input?.callId, "callId", 160);
    const name = requiredString(input?.name, "name", 120);
    const sequence = clampInteger(input?.sequence, 0, 10_000, 0);
    const argumentsJson = boundedJson(input?.arguments ?? {});
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO tool_traces
          (workspace_id, run_id, execution_id, call_id, sequence, name, status,
           arguments_json, result_json, error, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, NULL, ?, NULL)`,
      )
      .run(
        workspaceId,
        runId,
        executionId,
        callId,
        sequence,
        name,
        argumentsJson,
        now,
      );

    return this.getToolTrace(workspaceId, runId, callId);
  }

  recordToolEnd(workspaceId, runId, input) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    const callId = requiredString(input?.callId, "callId", 160);
    const status = ["completed", "failed", "denied"].includes(input?.status)
      ? input.status
      : "completed";
    const resultJson =
      input?.result === undefined ? null : boundedJson(input.result);
    const error = optionalString(input?.error, 4_000);
    const update = this.db
      .prepare(
        `UPDATE tool_traces
         SET status = ?, result_json = ?, error = ?, completed_at = ?
         WHERE workspace_id = ? AND run_id = ? AND call_id = ?`,
      )
      .run(
        status,
        resultJson,
        error,
        new Date().toISOString(),
        workspaceId,
        runId,
        callId,
      );
    if (!update.changes) throw new ApiError(404, "Tool trace not found.");
    return this.getToolTrace(workspaceId, runId, callId);
  }

  getAgentRun(workspaceId, runId) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, conversation_id, mode, provider, model, status,
                input, result, error, tool_call_count, started_at, completed_at
         FROM agent_runs
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .get(runId, workspaceId);
    if (!row) return null;
    const traces = this.db
      .prepare(
        `SELECT execution_id, call_id, sequence, name, status, arguments_json,
                result_json, error, started_at, completed_at
         FROM tool_traces
         WHERE workspace_id = ? AND run_id = ?
         ORDER BY sequence ASC, id ASC`,
      )
      .all(workspaceId, runId)
      .map(mapToolTrace);
    return {
      ...mapAgentRun(row),
      traces,
      specialistExecutions: this.listSpecialistExecutions(workspaceId, runId),
      handoffs: this.listHandoffs(workspaceId, runId),
    };
  }

  getSpecialistExecution(workspaceId, runId, executionId) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    const id = requiredString(executionId, "executionId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, run_id, role, sequence, status, pid, provider,
                model, input, output, error, tool_call_count, usage_json,
                started_at, completed_at
         FROM specialist_executions
         WHERE id = ? AND workspace_id = ? AND run_id = ?`,
      )
      .get(id, workspaceId, runId);
    return row ? mapSpecialistExecution(row) : null;
  }

  listSpecialistExecutions(workspaceId, runId) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    return this.db
      .prepare(
        `SELECT id, workspace_id, run_id, role, sequence, status, pid, provider,
                model, input, output, error, tool_call_count, usage_json,
                started_at, completed_at
         FROM specialist_executions
         WHERE workspace_id = ? AND run_id = ?
         ORDER BY sequence ASC, started_at ASC`,
      )
      .all(workspaceId, runId)
      .map(mapSpecialistExecution);
  }

  listHandoffs(workspaceId, runId) {
    assertWorkspaceId(workspaceId);
    assertRunId(runId);
    return this.db
      .prepare(
        `SELECT id, workspace_id, run_id, producer_role, consumer_role,
                sequence, payload_json, created_at
         FROM handoffs
         WHERE workspace_id = ? AND run_id = ?
         ORDER BY sequence ASC, created_at ASC`,
      )
      .all(workspaceId, runId)
      .map(mapHandoff);
  }

  listAgentRuns(workspaceId, conversationId = null, limit = 20) {
    assertWorkspaceId(workspaceId);
    const safeLimit = clampInteger(limit, 1, 100, 20);
    const normalizedConversationId = conversationId
      ? requiredString(conversationId, "conversationId", 120)
      : null;
    const rows = normalizedConversationId
      ? this.db
          .prepare(
            `SELECT id, workspace_id, conversation_id, mode, provider, model, status,
                    input, result, error, tool_call_count, started_at, completed_at
             FROM agent_runs
             WHERE workspace_id = ? AND conversation_id = ?
               AND deleted_at IS NULL
             ORDER BY started_at DESC
             LIMIT ?`,
          )
          .all(workspaceId, normalizedConversationId, safeLimit)
      : this.db
          .prepare(
            `SELECT id, workspace_id, conversation_id, mode, provider, model, status,
                    input, result, error, tool_call_count, started_at, completed_at
             FROM agent_runs
             WHERE workspace_id = ? AND deleted_at IS NULL
             ORDER BY started_at DESC
             LIMIT ?`,
          )
          .all(workspaceId, safeLimit);
    return rows.map(mapAgentRun);
  }

  listConversations(workspaceId, options = {}) {
    assertWorkspaceId(workspaceId);
    const limit = clampInteger(options.limit, 1, 100, 30);
    const before = options.before
      ? requiredIsoDate(options.before, "before").toISOString()
      : null;
    const includeArchived = options.includeArchived === true;
    const statusClause = includeArchived
      ? ""
      : "AND status = 'active'";
    return this.db
      .prepare(
        `SELECT id, workspace_id, title, status, summary, message_count,
                last_message_at, created_at, updated_at
         FROM conversations
         WHERE workspace_id = ? AND deleted_at IS NULL
           ${statusClause}
           ${before ? "AND updated_at < ?" : ""}
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(
        workspaceId,
        ...(before ? [before] : []),
        limit,
      )
      .map(mapConversation);
  }

  getConversation(workspaceId, conversationId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(conversationId, "conversationId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, title, status, summary, message_count,
                last_message_at, created_at, updated_at
         FROM conversations
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .get(id, workspaceId);
    return row ? mapConversation(row) : null;
  }

  ensureConversation(workspaceId, input = {}) {
    assertWorkspaceId(workspaceId);
    const requestedId = optionalString(input.conversationId, 120);
    const title = requiredString(input.title || "New task", "title", 240);
    const now = new Date().toISOString();

    return this.withTransaction(() => {
      if (requestedId) {
        const existing = this.db
          .prepare(
            `SELECT id, workspace_id, title, status, summary, message_count,
                    last_message_at, created_at, updated_at
             FROM conversations
             WHERE id = ? AND deleted_at IS NULL`,
          )
          .get(requestedId);
        if (existing && existing.workspace_id !== workspaceId) {
          throw new ApiError(409, "The conversation identifier is unavailable.");
        }
        if (existing) {
          if (existing.status === "active") {
            if (existing.title === "New task" && title !== existing.title) {
              this.db
                .prepare(
                  `UPDATE conversations
                   SET title = ?, updated_at = ?
                   WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
                )
                .run(title, now, requestedId, workspaceId);
              return this.getConversation(workspaceId, requestedId);
            }
            return mapConversation(existing);
          }
          this.db
            .prepare(
              `UPDATE conversations
               SET status = 'active', title = ?, updated_at = ?
               WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
            )
            .run(title, now, requestedId, workspaceId);
          return this.getConversation(workspaceId, requestedId);
        }
      }

      const id = requestedId || randomUUID();

      this.db
        .prepare(
          `INSERT INTO conversations
            (id, workspace_id, title, status, summary, message_count,
             last_message_at, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, 'active', NULL, 0, NULL, ?, ?, NULL)`,
        )
        .run(id, workspaceId, title, now, now);
      return this.getConversation(workspaceId, id);
    });
  }

  updateConversation(workspaceId, conversationId, input = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(conversationId, "conversationId", 120);
    return this.withTransaction(() => {
      const fields = [];
      const values = [];
      if (input.title !== undefined) {
        fields.push("title = ?");
        values.push(requiredString(input.title, "title", 240));
      }
      if (input.summary !== undefined) {
        fields.push("summary = ?");
        values.push(optionalString(input.summary, 8_000));
      }
      if (input.status !== undefined) {
        if (!["active", "archived"].includes(input.status)) {
          throw new ApiError(400, "The conversation status is invalid.");
        }
        fields.push("status = ?");
        values.push(input.status);
      }
      if (!fields.length) return this.getConversation(workspaceId, id);
      fields.push("updated_at = ?");
      values.push(new Date().toISOString());
      const result = this.db
        .prepare(
          `UPDATE conversations
           SET ${fields.join(", ")}
           WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        )
        .run(...values, id, workspaceId);
      if (result.changes !== 1) {
        throw new ApiError(404, "Conversation not found.");
      }
      return this.getConversation(workspaceId, id);
    });
  }

  appendConversationMessage(workspaceId, conversationId, input = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(conversationId, "conversationId", 120);
    const role = requiredString(input.role, "role", 20);
    if (!["user", "assistant", "system"].includes(role)) {
      throw new ApiError(400, "The conversation message role is invalid.");
    }
    const content =
      typeof input.content === "string" && input.content.length <= 120_000
        ? input.content
        : null;
    if (content === null || (role !== "assistant" && !content.trim())) {
      throw new ApiError(
        400,
        "The conversation message content is required and bounded.",
      );
    }
    const status = ["pending", "complete", "failed", "cancelled"].includes(
      input.status,
    )
      ? input.status
      : "complete";
    const attachments = Array.isArray(input.attachments)
      ? input.attachments.slice(0, 12)
      : [];
    const attachmentsJson = boundedJson(attachments);
    if (attachmentsJson.length > 750_000) {
      throw new ApiError(413, "Conversation attachments are too large.");
    }
    const runId = optionalString(input.agentRunId, 120);
    const inputTokens = clampInteger(input.inputTokens, 0, 10_000_000, 0);
    const outputTokens = clampInteger(input.outputTokens, 0, 10_000_000, 0);
    const now = new Date().toISOString();

    return this.withTransaction(() => {
      const conversation = this.db
        .prepare(
          `SELECT id
           FROM conversations
           WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        )
        .get(id, workspaceId);
      if (!conversation) throw new ApiError(404, "Conversation not found.");
      const sequence =
        Number(
          this.db
            .prepare(
              `SELECT COALESCE(MAX(sequence), 0) + 1 AS next
               FROM conversation_messages
               WHERE workspace_id = ? AND conversation_id = ?`,
            )
            .get(workspaceId, id)?.next || 1,
        );
      const messageId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO conversation_messages
            (id, workspace_id, conversation_id, sequence, role, content,
             attachments_json, agent_run_id, input_tokens, output_tokens, status,
             error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          workspaceId,
          id,
          sequence,
          role,
          content,
          attachmentsJson,
          runId,
          inputTokens,
          outputTokens,
          status,
          optionalString(input.error, 8_000),
          now,
        );
      this.db
        .prepare(
          `UPDATE conversations
           SET message_count = message_count + 1, last_message_at = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        )
        .run(now, now, id, workspaceId);
      return this.getConversationMessage(workspaceId, messageId);
    });
  }

  getConversationMessage(workspaceId, messageId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(messageId, "messageId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, conversation_id, sequence, role, content,
                attachments_json, agent_run_id, input_tokens, output_tokens,
                status, error, created_at
         FROM conversation_messages
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    return row ? mapConversationMessage(row) : null;
  }

  updateConversationMessage(workspaceId, messageId, input = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(messageId, "messageId", 120);
    const fields = [];
    const values = [];
    if (input.content !== undefined) {
      if (typeof input.content !== "string" || input.content.length > 120_000) {
        throw new ApiError(400, "The conversation message content is invalid.");
      }
      fields.push("content = ?");
      values.push(input.content);
    }
    if (input.status !== undefined) {
      if (!["pending", "complete", "failed", "cancelled"].includes(input.status)) {
        throw new ApiError(400, "The conversation message status is invalid.");
      }
      fields.push("status = ?");
      values.push(input.status);
    }
    if (input.error !== undefined) {
      fields.push("error = ?");
      values.push(optionalString(input.error, 8_000));
    }
    if (input.inputTokens !== undefined) {
      fields.push("input_tokens = ?");
      values.push(clampInteger(input.inputTokens, 0, 10_000_000, 0));
    }
    if (input.outputTokens !== undefined) {
      fields.push("output_tokens = ?");
      values.push(clampInteger(input.outputTokens, 0, 10_000_000, 0));
    }
    if (!fields.length) return this.getConversationMessage(workspaceId, id);
    const result = this.db
      .prepare(
        `UPDATE conversation_messages
         SET ${fields.join(", ")}
         WHERE id = ? AND workspace_id = ?`,
      )
      .run(...values, id, workspaceId);
    if (result.changes !== 1) {
      throw new ApiError(404, "Conversation message not found.");
    }
    return this.getConversationMessage(workspaceId, id);
  }

  listConversationMessages(workspaceId, conversationId, options = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(conversationId, "conversationId", 120);
    const limit = clampInteger(options.limit, 1, 200, 50);
    const beforeSequence = options.beforeSequence
      ? clampInteger(options.beforeSequence, 1, Number.MAX_SAFE_INTEGER, null)
      : null;
    if (!this.getConversation(workspaceId, id)) {
      throw new ApiError(404, "Conversation not found.");
    }
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id, conversation_id, sequence, role, content,
                attachments_json, agent_run_id, input_tokens, output_tokens,
                status, error, created_at
         FROM conversation_messages
         WHERE workspace_id = ? AND conversation_id = ?
           ${beforeSequence ? "AND sequence < ?" : ""}
         ORDER BY sequence DESC
         LIMIT ?`,
      )
      .all(workspaceId, id, ...(beforeSequence ? [beforeSequence] : []), limit + 1);
    const hasMore = rows.length > limit;
    const messages = rows
      .slice(0, limit)
      .reverse()
      .map(mapConversationMessage);
    return {
      messages,
      hasMore,
      nextBeforeSequence: hasMore ? messages[0]?.sequence || null : null,
    };
  }

  getConversationHistory(workspaceId, conversationId, limit = 24) {
    const result = this.listConversationMessages(workspaceId, conversationId, {
      limit: clampInteger(limit, 1, 50, 24),
    });
    return result.messages.filter(
      (message) =>
        ["user", "assistant"].includes(message.role) &&
        message.status !== "pending" &&
        message.content.trim(),
    );
  }

  getConversationMemory(workspaceId, conversationId, query, options = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(conversationId, "conversationId", 120);
    const conversation = this.getConversation(workspaceId, id);
    if (!conversation) throw new ApiError(404, "Conversation not found.");

    const recentLimit = clampInteger(options.recentLimit, 1, 50, 24);
    const scanLimit = clampInteger(options.scanLimit, 1, 200, 160);
    const maxRelevant = clampInteger(options.maxRelevant, 0, 12, 4);
    const maxDurable = clampInteger(options.maxDurable, 0, 12, 6);
    const maxItems = clampInteger(options.maxItems, 1, 20, 10);
    const maxChars = clampInteger(options.maxChars, 400, 16_000, 6_400);
    const excerptChars = clampInteger(
      options.excerptChars,
      160,
      2_000,
      900,
    );
    const recent = this.listConversationMessages(workspaceId, id, {
      limit: recentLimit,
    });
    const oldestRecentSequence = recent.messages[0]?.sequence;
    if (!oldestRecentSequence) return [];

    const older = this.listConversationMessages(workspaceId, id, {
      limit: scanLimit,
      beforeSequence: oldestRecentSequence,
    });
    const stable = older.messages.filter(
      (message) =>
        ["user", "assistant"].includes(message.role) &&
        message.status !== "pending" &&
        typeof message.content === "string" &&
        message.content.trim(),
    );
    if (!stable.length) return [];

    const selected = new Map();
    const durableFacts = maxDurable
      ? stable
          .filter(
            (message) =>
              message.role === "user" &&
              isDurableConversationFact(message.content),
          )
          .slice(-maxDurable)
      : [];
    for (const message of durableFacts) {
      selected.set(message.sequence, {
        sequence: message.sequence,
        role: message.role,
        content: boundedMemoryExcerpt(message.content, excerptChars),
        kind: "durable",
        score: 1,
      });
    }

    const queryTerms = tokenizeKnowledgeText(query, { limit: 32 });
    const queryEmbedding = createLocalEmbedding(
      query,
      LOCAL_EMBEDDING_DIMENSIONS,
    );
    const ranked = stable
      .map((message) => {
        const candidateTerms = new Set(
          tokenizeKnowledgeText(message.content, { limit: 64 }),
        );
        const lexicalMatches = queryTerms.filter((term) =>
          candidateTerms.has(term),
        ).length;
        const lexicalScore = queryTerms.length
          ? lexicalMatches / queryTerms.length
          : 0;
        const semanticScore = Math.max(
          0,
          cosineSimilarity(
            queryEmbedding,
            createLocalEmbedding(
              message.content,
              LOCAL_EMBEDDING_DIMENSIONS,
            ),
          ),
        );
        return {
          message,
          lexicalMatches,
          score: lexicalScore * 0.7 + semanticScore * 0.3,
        };
      })
      .filter(
        (candidate) =>
          candidate.lexicalMatches > 0 || candidate.score >= 0.16,
      )
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.message.sequence - left.message.sequence,
      )
      .slice(0, maxRelevant);
    for (const candidate of ranked) {
      if (selected.has(candidate.message.sequence)) continue;
      selected.set(candidate.message.sequence, {
        sequence: candidate.message.sequence,
        role: candidate.message.role,
        content: boundedMemoryExcerpt(
          candidate.message.content,
          excerptChars,
        ),
        kind: "relevant",
        score: roundScore(candidate.score),
      });
    }

    let remaining = maxChars;
    const bounded = [];
    for (const item of [...selected.values()]
      .sort((left, right) => left.sequence - right.sequence)
      .slice(0, maxItems)) {
      if (remaining < 160) break;
      const content = truncateToBudget(item.content, remaining);
      if (!content.trim()) continue;
      bounded.push({ ...item, content });
      remaining -= content.length;
    }
    return bounded;
  }

  createPlannerRun(workspaceId, input = {}) {
    assertWorkspaceId(workspaceId);
    const id = randomUUID();
    const prompt = requiredString(input.prompt, "prompt", 120_000);
    const source = ["model", "fallback"].includes(input.source)
      ? input.source
      : "fallback";
    const conversationId = optionalString(input.conversationId, 120);
    if (conversationId && !this.getConversation(workspaceId, conversationId)) {
      throw new ApiError(404, "Conversation not found.");
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO planner_runs
          (id, workspace_id, conversation_id, prompt, graph_json, source, status,
           provider, model, error, created_at, completed_at)
         VALUES (?, ?, ?, ?, NULL, ?, 'running', ?, ?, NULL, ?, NULL)`,
      )
      .run(
        id,
        workspaceId,
        conversationId,
        prompt,
        source,
        optionalString(input.provider, 80),
        optionalString(input.model, 160),
        now,
      );
    return this.getPlannerRun(workspaceId, id);
  }

  finishPlannerRun(workspaceId, plannerRunId, input = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(plannerRunId, "plannerRunId", 120);
    const status = ["completed", "failed"].includes(input.status)
      ? input.status
      : "completed";
    const graphJson =
      input.graph === undefined ? null : boundedJson(input.graph);
    const error = optionalString(input.error, 8_000);
    const source = ["model", "fallback"].includes(input.source)
      ? input.source
      : null;
    const update = this.db
      .prepare(
        `UPDATE planner_runs
         SET graph_json = ?, source = COALESCE(?, source), status = ?,
             error = ?, completed_at = ?
         WHERE id = ? AND workspace_id = ? AND status = 'running'`,
      )
      .run(
        graphJson,
        source,
        status,
        error,
        new Date().toISOString(),
        id,
        workspaceId,
      );
    if (!update.changes) {
      throw new ApiError(409, "The planner run is no longer running.");
    }
    return this.getPlannerRun(workspaceId, id);
  }

  getPlannerRun(workspaceId, plannerRunId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(plannerRunId, "plannerRunId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, conversation_id, prompt, graph_json, source,
                status, provider, model, error, created_at, completed_at
         FROM planner_runs
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    return row ? mapPlannerRun(row) : null;
  }

  listPlannerRuns(workspaceId, limit = 20) {
    assertWorkspaceId(workspaceId);
    return this.db
      .prepare(
        `SELECT id, workspace_id, conversation_id, prompt, graph_json, source,
                status, provider, model, error, created_at, completed_at
         FROM planner_runs
         WHERE workspace_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(workspaceId, clampInteger(limit, 1, 100, 20))
      .map(mapPlannerRun);
  }

  createDeadLetterInTransaction(workspaceId, input = {}) {
    const workflowId = requiredString(input.workflowId, "workflowId", 120);
    const taskId = requiredString(input.taskId, "taskId", 120);
    const attemptId = requiredString(input.attemptId, "attemptId", 120);
    const failureReason = requiredString(
      input.failureReason,
      "failureReason",
      8_000,
    );
    const payloadJson = boundedJson(input.payload || {});
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO dead_letters
          (id, workspace_id, workflow_id, task_id, attempt_id, failure_reason,
           payload_json, replay_status, retry_count, created_at, replayed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL)
         ON CONFLICT(workspace_id, attempt_id) DO NOTHING`,
      )
      .run(
        randomUUID(),
        workspaceId,
        workflowId,
        taskId,
        attemptId,
        failureReason,
        payloadJson,
        now,
      );
    return this.getDeadLetterByAttemptInTransaction(workspaceId, attemptId);
  }

  getDeadLetterByAttemptInTransaction(workspaceId, attemptId) {
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, workflow_id, task_id, attempt_id,
                failure_reason, payload_json, replay_status, retry_count,
                created_at, replayed_at
         FROM dead_letters
         WHERE workspace_id = ? AND attempt_id = ?`,
      )
      .get(workspaceId, attemptId);
    return row ? mapDeadLetter(row) : null;
  }

  listDeadLetters(workspaceId, options = {}) {
    assertWorkspaceId(workspaceId);
    const status = options.status
      ? requiredString(options.status, "status", 20)
      : null;
    if (status && !["pending", "replayed", "ignored"].includes(status)) {
      throw new ApiError(400, "The dead-letter status is invalid.");
    }
    return this.db
      .prepare(
        `SELECT id, workspace_id, workflow_id, task_id, attempt_id,
                failure_reason, payload_json, replay_status, retry_count,
                created_at, replayed_at
         FROM dead_letters
         WHERE workspace_id = ?
           ${status ? "AND replay_status = ?" : ""}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(
        workspaceId,
        ...(status ? [status] : []),
        clampInteger(options.limit, 1, 100, 50),
      )
      .map(mapDeadLetter);
  }

  markDeadLetterReplay(workspaceId, deadLetterId, input = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(deadLetterId, "deadLetterId", 120);
    const status = input.status === "ignored" ? "ignored" : "replayed";
    return this.withTransaction(() => {
      const deadLetter = this.getDeadLetterInTransaction(workspaceId, id);
      if (!deadLetter) throw new ApiError(404, "Dead letter not found.");
      if (deadLetter.replayStatus !== "pending") {
        if (deadLetter.replayStatus === status) return deadLetter;
        throw new ApiError(409, "The dead letter has already been resolved.");
      }

      const now = new Date().toISOString();
      if (status === "replayed") {
        const workflow = this.db
          .prepare(
            `SELECT status
             FROM agent_workflows
             WHERE id = ? AND workspace_id = ?`,
          )
          .get(deadLetter.workflowId, workspaceId);
        if (!workflow) throw new ApiError(404, "Agent workflow not found.");
        if (["completed", "cancelled"].includes(String(workflow.status))) {
          throw new ApiError(
            409,
            "A completed or cancelled workflow cannot replay its dead letter.",
          );
        }
        const task = this.db
          .prepare(
            `SELECT id, attempt_count, max_attempts
             FROM agent_tasks
             WHERE id = ? AND workflow_id = ? AND workspace_id = ?`,
          )
          .get(deadLetter.taskId, deadLetter.workflowId, workspaceId);
        if (!task) throw new ApiError(404, "Agent task not found.");
        this.db
          .prepare(
            `UPDATE agent_workflows
             SET status = 'running', error = NULL, completed_at = NULL
             WHERE id = ? AND workspace_id = ?`,
          )
          .run(deadLetter.workflowId, workspaceId);
        this.db
          .prepare(
            `UPDATE agent_tasks
             SET status = 'queued', error = NULL, available_at = ?,
                 max_attempts = CASE
                   WHEN attempt_count >= max_attempts
                     THEN attempt_count + 1
                   ELSE max_attempts
                 END,
                 completed_at = NULL
             WHERE id = ? AND workflow_id = ? AND workspace_id = ?`,
          )
          .run(now, task.id, deadLetter.workflowId, workspaceId);
        this.appendAgentWorkflowEventInTransaction(
          workspaceId,
          deadLetter.workflowId,
          {
            type: "dead_letter.replayed",
            payload: {
              deadLetterId: deadLetter.id,
              taskId: deadLetter.taskId,
              attemptId: deadLetter.attemptId,
              retryCount: deadLetter.retryCount + 1,
            },
          },
        );
        this.refreshAgentWorkflowCheckpointInTransaction(
          workspaceId,
          deadLetter.workflowId,
        );
      } else {
        this.appendAgentWorkflowEventInTransaction(
          workspaceId,
          deadLetter.workflowId,
          {
            type: "dead_letter.ignored",
            payload: {
              deadLetterId: deadLetter.id,
              taskId: deadLetter.taskId,
              attemptId: deadLetter.attemptId,
            },
          },
        );
      }

      this.db
        .prepare(
          `UPDATE dead_letters
           SET replay_status = ?, replayed_at = ?, retry_count = retry_count + ?
           WHERE id = ? AND workspace_id = ? AND replay_status = 'pending'`,
        )
        .run(
          status,
          now,
          status === "replayed" ? 1 : 0,
          id,
          workspaceId,
        );
      return this.getDeadLetterInTransaction(workspaceId, id);
    });
  }

  getDeadLetter(workspaceId, deadLetterId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(deadLetterId, "deadLetterId", 120);
    return this.getDeadLetterInTransaction(workspaceId, id);
  }

  getDeadLetterInTransaction(workspaceId, deadLetterId) {
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, workflow_id, task_id, attempt_id,
                failure_reason, payload_json, replay_status, retry_count,
                created_at, replayed_at
         FROM dead_letters
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(deadLetterId, workspaceId);
    return row ? mapDeadLetter(row) : null;
  }

  getWorkspaceProviderState(workspaceId) {
    assertWorkspaceId(workspaceId);
    const row = this.db
      .prepare(
        `SELECT workspace_id, mode, provider, model, reason, revision,
                updated_by, updated_at
         FROM workspace_provider_state
         WHERE workspace_id = ?`,
      )
      .get(workspaceId);
    return row ? mapWorkspaceProviderState(row) : null;
  }

  setWorkspaceProviderState(workspaceId, input = {}) {
    assertWorkspaceId(workspaceId);
    const mode = input.mode === "live" ? "live" : "demo";
    const provider = requiredString(input.provider, "provider", 80);
    const model = requiredString(input.model, "model", 160);
    const reason = requiredString(input.reason, "reason", 1_000);
    const updatedBy = optionalString(input.updatedBy, 80);
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workspace_provider_state
          (workspace_id, mode, provider, model, reason, revision, updated_by,
           updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           mode = excluded.mode,
           provider = excluded.provider,
           model = excluded.model,
           reason = excluded.reason,
           revision = workspace_provider_state.revision + 1,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(workspaceId, mode, provider, model, reason, updatedBy, updatedAt);
    return this.getWorkspaceProviderState(workspaceId);
  }

  clearWorkspaceProviderState(workspaceId) {
    assertWorkspaceId(workspaceId);
    const state = this.getWorkspaceProviderState(workspaceId);
    if (!state) return null;
    this.db
      .prepare("DELETE FROM workspace_provider_state WHERE workspace_id = ?")
      .run(workspaceId);
    return state;
  }

  recordProviderTransition(workspaceId, input = {}) {
    assertWorkspaceId(workspaceId);
    const result = ["applied", "rejected", "rolled_back"].includes(input.result)
      ? input.result
      : "applied";
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO provider_transitions
          (id, workspace_id, from_provider, from_model, to_provider, to_model,
           reason, rollback_target_json, actor_user_id, result,
           rollback_of_transition_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceId,
        optionalString(input.fromProvider, 80),
        optionalString(input.fromModel, 160),
        requiredString(input.toProvider, "toProvider", 80),
        requiredString(input.toModel, "toModel", 160),
        requiredString(input.reason, "reason", 1_000),
        boundedJson(input.rollbackTarget || {}),
        optionalString(input.actorUserId, 80),
        result,
        optionalString(input.rollbackOfTransitionId, 120),
        new Date().toISOString(),
      );
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, from_provider, from_model, to_provider,
                to_model, reason, rollback_target_json, actor_user_id, result,
                rollback_of_transition_id, created_at
         FROM provider_transitions
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    return row ? mapProviderTransition(row) : null;
  }

  getProviderTransition(workspaceId, transitionId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(transitionId, "transitionId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, from_provider, from_model, to_provider,
                to_model, reason, rollback_target_json, actor_user_id, result,
                rollback_of_transition_id, created_at
         FROM provider_transitions
         WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    return row ? mapProviderTransition(row) : null;
  }

  getProviderRollbackForTransition(workspaceId, transitionId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(transitionId, "transitionId", 120);
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, from_provider, from_model, to_provider,
                to_model, reason, rollback_target_json, actor_user_id, result,
                rollback_of_transition_id, created_at
         FROM provider_transitions
         WHERE workspace_id = ? AND rollback_of_transition_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(workspaceId, id);
    return row ? mapProviderTransition(row) : null;
  }

  listProviderTransitions(workspaceId, limit = 50) {
    assertWorkspaceId(workspaceId);
    return this.db
      .prepare(
        `SELECT id, workspace_id, from_provider, from_model, to_provider,
                to_model, reason, rollback_target_json, actor_user_id, result,
                rollback_of_transition_id, created_at
         FROM provider_transitions
         WHERE workspace_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(workspaceId, clampInteger(limit, 1, 100, 50))
      .map(mapProviderTransition);
  }

  recordExternalMetricSnapshot(workspaceId, input = {}) {
    assertWorkspaceId(workspaceId);
    const collectorId = requiredString(input.collectorId, "collectorId", 120);
    const observedProcess = requiredString(
      input.observedProcess,
      "observedProcess",
      240,
    );
    const metricsJson = boundedJson(input.metrics || {});
    if (metricsJson.length > 512_000) {
      throw new ApiError(413, "The external metric snapshot is too large.");
    }
    const observedAt = requiredIsoDate(
      input.observedAt || new Date(),
      "observedAt",
    ).toISOString();
    const receivedAt = new Date().toISOString();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO external_metric_snapshots
          (id, workspace_id, collector_id, observed_process, metrics_json,
           observed_at, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, collector_id, observed_process, observed_at)
         DO UPDATE SET metrics_json = excluded.metrics_json,
                       received_at = excluded.received_at`,
      )
      .run(
        id,
        workspaceId,
        collectorId,
        observedProcess,
        metricsJson,
        observedAt,
        receivedAt,
      );
    const row = this.db
      .prepare(
        `SELECT id, workspace_id, collector_id, observed_process, metrics_json,
                observed_at, received_at
         FROM external_metric_snapshots
         WHERE workspace_id = ? AND collector_id = ? AND observed_process = ?
           AND observed_at = ?`,
      )
      .get(workspaceId, collectorId, observedProcess, observedAt);
    return row ? mapExternalMetricSnapshot(row) : null;
  }

  listExternalMetricSnapshots(workspaceId, options = {}) {
    assertWorkspaceId(workspaceId);
    const since = options.since
      ? requiredIsoDate(options.since, "since").toISOString()
      : null;
    return this.db
      .prepare(
        `SELECT id, workspace_id, collector_id, observed_process, metrics_json,
                observed_at, received_at
         FROM external_metric_snapshots
         WHERE workspace_id = ?
           ${since ? "AND observed_at >= ?" : ""}
         ORDER BY observed_at DESC
         LIMIT ?`,
      )
      .all(
        workspaceId,
        ...(since ? [since] : []),
        clampInteger(options.limit, 1, 500, 100),
      )
      .map(mapExternalMetricSnapshot);
  }

  aggregateExternalMetrics(workspaceId, options = {}) {
    assertWorkspaceId(workspaceId);
    const snapshots = this.listExternalMetricSnapshots(workspaceId, options);
    const grouped = new Map();
    // The store returns newest-first for display. Aggregate oldest-first so
    // first/last have stable chronological meanings.
    for (const snapshot of [...snapshots].reverse()) {
      walkMetricValues(snapshot.metrics, (key, value) => {
        const bucket = grouped.get(key) || {
          key,
          samples: 0,
          sum: 0,
          first: value,
          min: value,
          max: value,
          last: value,
        };
        bucket.samples += 1;
        bucket.sum += value;
        bucket.min = Math.min(bucket.min, value);
        bucket.max = Math.max(bucket.max, value);
        bucket.last = value;
        grouped.set(key, bucket);
      });
    }
    return {
      snapshotCount: snapshots.length,
      collectors: [...new Set(snapshots.map((item) => item.collectorId))],
      metrics: [...grouped.values()]
        .map((bucket) => ({
          ...bucket,
          sum: roundMetric(bucket.sum),
          min: roundMetric(bucket.min),
          max: roundMetric(bucket.max),
          last: roundMetric(bucket.last),
          first: roundMetric(bucket.first),
        }))
        .sort((left, right) => left.key.localeCompare(right.key)),
    };
  }

  requireAgentRun(workspaceId, runId) {
    const row = this.db
      .prepare(
        `SELECT id
         FROM agent_runs
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .get(runId, workspaceId);
    if (!row) throw new ApiError(404, "Agent run not found.");
    return row;
  }

  getToolTrace(workspaceId, runId, callId) {
    const row = this.db
      .prepare(
        `SELECT execution_id, call_id, sequence, name, status, arguments_json,
                result_json, error, started_at, completed_at
         FROM tool_traces
         WHERE workspace_id = ? AND run_id = ? AND call_id = ?`,
      )
      .get(workspaceId, runId, callId);
    return row ? mapToolTrace(row) : null;
  }

  expireRepositoryProposalsInTransaction(options = {}) {
    const now = requiredIsoDate(
      options.now || new Date().toISOString(),
      "expiration time",
    ).toISOString();
    const workspaceId = options.workspaceId
      ? assertWorkspaceId(options.workspaceId)
      : null;
    const proposalId = options.proposalId
      ? requiredString(options.proposalId, "proposal id", 120)
      : null;
    const conditions = [
      "status = 'pending'",
      "expires_at IS NOT NULL",
      "expires_at <= ?",
      "deleted_at IS NULL",
    ];
    const parameters = [now];
    if (workspaceId) {
      conditions.push("workspace_id = ?");
      parameters.push(workspaceId);
    }
    if (proposalId) {
      conditions.push("id = ?");
      parameters.push(proposalId);
    }
    const candidates = this.db
      .prepare(
        `SELECT id, workspace_id, expires_at
         FROM repository_proposals
         WHERE ${conditions.join(" AND ")}`,
      )
      .all(...parameters);
    let expired = 0;
    for (const candidate of candidates) {
      const result = this.db
        .prepare(
          `UPDATE repository_proposals
           SET status = 'expired'
           WHERE id = ? AND workspace_id = ? AND status = 'pending'
             AND deleted_at IS NULL`,
        )
        .run(candidate.id, candidate.workspace_id);
      if (!result.changes) continue;
      expired += 1;
      this.recordAuditEvent({
        workspaceId: candidate.workspace_id,
        actorUserId: options.actorUserId,
        action: "repository.proposal_expired",
        resourceType: "repository_proposal",
        resourceId: candidate.id,
        metadata: {
          expiresAt: candidate.expires_at,
          source: options.source || "lazy_read",
        },
        requestId: options.requestId,
      });
    }
    return expired;
  }

  saveRepositoryProposal(workspaceId, proposal) {
    assertWorkspaceId(workspaceId);
    if (!proposal || typeof proposal !== "object") {
      throw new ApiError(400, "A repository proposal is required.");
    }
    const id = requiredString(proposal.id, "proposal id", 120);
    const createdAt = requiredString(proposal.createdAt, "createdAt", 80);
    const expiresAt = requiredIsoDate(
      proposal.expiresAt ||
        new Date(Date.parse(createdAt) + 24 * 60 * 60 * 1000),
      "expiresAt",
    ).toISOString();
    const stored = {
      ...proposal,
      status: proposal.status || "pending",
      expiresAt,
    };
    const serialized = JSON.stringify(stored);
    this.db
      .prepare(
        `INSERT INTO repository_proposals
          (id, workspace_id, proposal_json, created_at, status, expires_at,
           approved_by, approved_at, applied_at, deleted_at)
         VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL)
         ON CONFLICT(id) DO UPDATE SET
           proposal_json = excluded.proposal_json,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at
         WHERE repository_proposals.workspace_id = excluded.workspace_id
           AND repository_proposals.status = 'pending'`,
      )
      .run(id, workspaceId, serialized, createdAt, expiresAt);
    return this.getRepositoryProposal(workspaceId, id);
  }

  getRepositoryProposal(workspaceId, proposalId, options = {}) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(proposalId, "proposal id", 120);
    return this.withTransaction(() => {
      this.expireRepositoryProposalsInTransaction({
        workspaceId,
        proposalId: id,
        source: "proposal_read",
        requestId: options.requestId,
      });
      return this.selectRepositoryProposal(workspaceId, id);
    });
  }

  listRepositoryProposals(workspaceId, limit = 50, options = {}) {
    assertWorkspaceId(workspaceId);
    return this.withTransaction(() => {
      this.expireRepositoryProposalsInTransaction({
        workspaceId,
        source: "proposal_list",
        requestId: options.requestId,
      });
      return this.db
        .prepare(
          `SELECT id, proposal_json, status, created_at, expires_at, approved_by,
                  approved_at, applied_at
           FROM repository_proposals
           WHERE workspace_id = ? AND deleted_at IS NULL
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(workspaceId, clampInteger(limit, 1, 200, 50))
        .map((row) => {
          const proposal = parseJson(row.proposal_json, {});
          return {
            id: row.id,
            workspaceId,
            status: row.status,
            createdAt: row.created_at,
            expiresAt: row.expires_at,
            approvedBy: row.approved_by,
            approvedAt: row.approved_at,
            appliedAt: row.applied_at,
            fileCount: Array.isArray(proposal.files)
              ? proposal.files.length
              : 0,
            files: Array.isArray(proposal.files)
              ? proposal.files.map((file) => ({
                  path: file.path,
                  additions: file.additions,
                  deletions: file.deletions,
                }))
              : [],
          };
        });
    });
  }

  markRepositoryProposal(workspaceId, proposalId, input) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(proposalId, "proposal id", 120);
    const allowed = new Set([
      "pending",
      "approved",
      "applying",
      "applied",
      "rejected",
      "expired",
      "failed",
    ]);
    const status = requiredString(input?.status, "status", 30);
    if (!allowed.has(status)) {
      throw new ApiError(400, "The repository proposal status is invalid.");
    }
    const now = new Date().toISOString();
    const allowedCurrent = Array.isArray(input?.fromStatuses)
      ? input.fromStatuses.filter((status) => allowed.has(status))
      : [];
    const statusClause = allowedCurrent.length
      ? `AND status IN (${allowedCurrent.map(() => "?").join(", ")})`
      : "";
    this.withTransaction(() => {
      const result = this.db
        .prepare(
          `UPDATE repository_proposals
           SET status = ?,
               approved_by = COALESCE(?, approved_by),
               approved_at = CASE
                 WHEN ? IN ('approved', 'applying') THEN COALESCE(approved_at, ?)
                 ELSE approved_at
               END,
               applied_at = CASE WHEN ? = 'applied' THEN ? ELSE applied_at END
           WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL
             ${statusClause}`,
        )
        .run(
          status,
          optionalString(input?.approvedBy, 80),
          status,
          now,
          status,
          now,
          id,
          workspaceId,
          ...allowedCurrent,
        );
      if (!result.changes) {
        throw new ApiError(
          409,
          "The repository proposal is no longer available for this action.",
        );
      }
      if (input?.audit) {
        this.recordAuditEvent({
          workspaceId,
          actorUserId: input.audit.actorUserId,
          action: requiredString(input.audit.action, "action", 120),
          resourceType: "repository_proposal",
          resourceId: id,
          metadata: input.audit.metadata || {},
          requestId: input.audit.requestId,
        });
      }
    });
    return this.selectRepositoryProposal(workspaceId, id);
  }

  selectRepositoryProposal(workspaceId, proposalId) {
    const row = this.db
      .prepare(
        `SELECT proposal_json, status, expires_at, approved_by, approved_at,
                applied_at, deleted_at
         FROM repository_proposals
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .get(proposalId, workspaceId);
    if (!row) return null;
    const proposal = parseJson(row.proposal_json, null);
    if (!proposal) return null;
    return {
      ...proposal,
      status: row.status,
      expiresAt: row.expires_at,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      appliedAt: row.applied_at,
    };
  }

  deleteRepositoryProposal(workspaceId, proposalId) {
    assertWorkspaceId(workspaceId);
    const id = requiredString(proposalId, "proposal id", 120);
    const result = this.db
      .prepare(
        `UPDATE repository_proposals
         SET status = 'rejected'
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .run(id, workspaceId);
    return result.changes > 0;
  }

  checkHealth() {
    if (this.closed) return false;
    try {
      return this.db.prepare("SELECT 1 AS ok").get()?.ok === 1;
    } catch {
      return false;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(status, message, details = undefined) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

export function assertWorkspaceId(workspaceId) {
  if (
    typeof workspaceId !== "string" ||
    !workspaceIdPattern.test(workspaceId)
  ) {
    throw new ApiError(
      400,
      "A valid workspace identifier is required. Use 8-64 letters, numbers, underscores, or hyphens.",
    );
  }
  return workspaceId;
}

export function assertWorkspaceState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new ApiError(400, "The workspace snapshot must be an object.");
  }

  const requiredArrays = [
    "conversations",
    "agents",
    "workflows",
    "projects",
    "library",
  ];
  for (const key of requiredArrays) {
    if (!Array.isArray(state[key])) {
      throw new ApiError(
        400,
        `The workspace snapshot is missing the ${key} list.`,
      );
    }
  }

  if (!state.settings || typeof state.settings !== "object") {
    throw new ApiError(400, "The workspace snapshot is missing settings.");
  }

  if (typeof state.activeConversationId !== "string") {
    throw new ApiError(
      400,
      "The workspace snapshot is missing its active conversation.",
    );
  }

  if (state.schemaVersion !== 1) {
    throw new ApiError(400, "The workspace snapshot version is unsupported.");
  }
}

function assertRunId(runId) {
  if (typeof runId !== "string" || !runIdPattern.test(runId)) {
    throw new ApiError(400, "The workflow run identifier is invalid.");
  }
}

function requiredString(value, field, maxLength, preserveWhitespace = false) {
  if (typeof value !== "string") {
    throw new ApiError(400, `The ${field} field must be a string.`);
  }
  const normalized = preserveWhitespace ? value : value.trim();
  if (!normalized) {
    throw new ApiError(400, `The ${field} field cannot be empty.`);
  }
  if (normalized.length > maxLength) {
    throw new ApiError(400, `The ${field} field is too long.`);
  }
  return normalized;
}

function optionalString(value, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new ApiError(400, "The value must be a string.");
  }
  if (value.length > maxLength) {
    throw new ApiError(400, "The value is too long.");
  }
  return value;
}

function sqliteText(value, field) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  throw new ApiError(500, `The stored ${field} value is not text.`);
}

function parseStoredTimestamp(value, field) {
  const timestamp = Date.parse(sqliteText(value, field));
  if (!Number.isFinite(timestamp)) {
    throw new ApiError(
      500,
      `The stored ${field} value is not a valid timestamp.`,
    );
  }
  return timestamp;
}

function tryParseStoredTimestamp(value) {
  if (typeof value !== "string") return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function normalizeEmail(value) {
  const email = requiredString(value, "email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError(400, "A valid email address is required.");
  }
  return email;
}

function requiredHash(value, field) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new ApiError(400, `The ${field} value is invalid.`);
  }
  return value.toLowerCase();
}

function requiredIsoDate(value, field) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new ApiError(400, `The ${field} value must be a valid date.`);
  }
  return date;
}

function normalizedWorkspaceId(value) {
  assertWorkspaceId(value);
  return value;
}

function normalizeWorkspaceRole(value) {
  if (value !== "owner" && value !== "viewer") {
    throw new ApiError(400, "The workspace role must be owner or viewer.");
  }
  return value;
}

function assertRepositoryKey(value) {
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/.test(value)
  ) {
    throw new ApiError(400, "The repository key is invalid.");
  }
  return value;
}

function mapUser(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    disabledAt: row.disabled_at,
  };
}

function mapWorkspaceSummary(row) {
  return {
    id: row.id,
    name: row.name,
    revision: row.revision,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isBusyError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return message.includes("database is locked") || message.includes("busy");
}

function isUniqueConstraint(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return (
    message.includes("unique constraint") ||
    message.includes("constraint failed")
  );
}

function sleepSync(milliseconds) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new ApiError(400, "A workflow must include at least one step.");
  }
  if (steps.length > 12) {
    throw new ApiError(400, "A workflow can include at most 12 steps.");
  }
  return steps.map((step, index) =>
    requiredString(step, `steps[${index}]`, 500),
  );
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function statusCounts(rows, knownStatuses) {
  const counts = Object.fromEntries(knownStatuses.map((status) => [status, 0]));
  for (const row of rows) {
    const status = String(row.status || "unknown");
    counts[status] = (counts[status] || 0) + Number(row.count || 0);
  }
  return counts;
}

function durationPercentiles(values) {
  const durations = values
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  const percentile = (quantile) => {
    if (!durations.length) return 0;
    const index = Math.min(
      durations.length - 1,
      Math.max(0, Math.ceil(quantile * durations.length) - 1),
    );
    return Math.round(durations[index]);
  };
  return {
    count: durations.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

function retentionCutoff(now, configuredDays, fallbackDays) {
  const days = clampInteger(configuredDays, 1, 3_650, fallbackDays);
  return new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
}

function mapWorkflowRun(row) {
  return {
    id: row.id,
    agentRunId: row.agent_run_id || null,
    workflowId: row.workflow_id,
    workflowName: row.workflow_name,
    trigger: row.trigger,
    status: row.status,
    steps: JSON.parse(row.steps_json),
    result: row.result,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function mapAgentRun(row) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    mode: row.mode,
    provider: row.provider,
    model: row.model,
    status: row.status,
    input: row.input,
    result: row.result,
    error: row.error,
    toolCallCount: row.tool_call_count,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapConversation(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    status: row.status,
    summary: row.summary,
    messageCount: Number(row.message_count || 0),
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapConversationMessage(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    conversationId: row.conversation_id,
    sequence: Number(row.sequence),
    role: row.role,
    content: row.content,
    attachments: parseJson(row.attachments_json, []),
    agentRunId: row.agent_run_id,
    inputTokens: Number(row.input_tokens || 0),
    outputTokens: Number(row.output_tokens || 0),
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
  };
}

function mapPlannerRun(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    conversationId: row.conversation_id,
    prompt: row.prompt,
    graph: row.graph_json ? parseJson(row.graph_json, null) : null,
    source: row.source,
    status: row.status,
    provider: row.provider,
    model: row.model,
    error: row.error,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function mapDeadLetter(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    failureReason: row.failure_reason,
    payload: parseJson(row.payload_json, {}),
    replayStatus: row.replay_status,
    retryCount: Number(row.retry_count || 0),
    createdAt: row.created_at,
    replayedAt: row.replayed_at,
  };
}

function mapProviderTransition(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    fromProvider: row.from_provider,
    fromModel: row.from_model,
    toProvider: row.to_provider,
    toModel: row.to_model,
    reason: row.reason,
    rollbackTarget: parseJson(row.rollback_target_json, {}),
    actorUserId: row.actor_user_id,
    result: row.result,
    rollbackOfTransitionId: row.rollback_of_transition_id,
    createdAt: row.created_at,
  };
}

function mapWorkspaceProviderState(row) {
  return {
    workspaceId: row.workspace_id,
    mode: row.mode,
    provider: row.provider,
    model: row.model,
    reason: row.reason,
    revision: Number(row.revision || 1),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function mapExternalMetricSnapshot(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    collectorId: row.collector_id,
    observedProcess: row.observed_process,
    metrics: parseJson(row.metrics_json, {}),
    observedAt: row.observed_at,
    receivedAt: row.received_at,
  };
}

function mapToolTrace(row) {
  return {
    executionId: row.execution_id || null,
    callId: row.call_id,
    sequence: row.sequence,
    name: row.name,
    status: row.status,
    arguments: parseJson(row.arguments_json, {}),
    result: row.result_json ? parseJson(row.result_json, null) : null,
    error: row.error,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapSpecialistExecution(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    runId: row.run_id,
    role: row.role,
    sequence: row.sequence,
    status: row.status,
    pid: row.pid === null ? null : Number(row.pid),
    provider: row.provider,
    model: row.model,
    input: row.input,
    output: row.output,
    error: row.error,
    toolCallCount: Number(row.tool_call_count || 0),
    usage: row.usage_json ? parseJson(row.usage_json, null) : null,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapHandoff(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    runId: row.run_id,
    producerRole: row.producer_role,
    consumerRole: row.consumer_role,
    sequence: row.sequence,
    payload: parseJson(row.payload_json, {}),
    createdAt: row.created_at,
  };
}

function mapAgentTask(row, dependencies = []) {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    workspaceId: row.workspace_id,
    key: row.node_key,
    role: row.role,
    title: row.title,
    sequence: Number(row.sequence),
    status: row.status,
    input: parseJson(row.input_json, {}),
    output: row.output_json ? parseJson(row.output_json, null) : null,
    error: row.error,
    dependsOn: dependencies,
    maxAttempts: Number(row.max_attempts),
    retryDelayMs: Number(row.retry_delay_ms),
    timeoutMs: Number(row.timeout_ms),
    availableAt: row.available_at,
    attemptCount: Number(row.attempt_count || 0),
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapTaskAttempt(row) {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    attemptNumber: Number(row.attempt_number),
    workerId: row.worker_id,
    status: row.status,
    leaseExpiresAt: row.lease_expires_at,
    heartbeatAt: row.heartbeat_at,
    result: row.result_json ? parseJson(row.result_json, null) : null,
    error: row.error,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapWorker(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    capabilities: parseJson(row.capabilities_json, { roles: [] }),
    status: row.status,
    leaseSeconds: Number(row.lease_seconds),
    lastHeartbeatAt: row.last_heartbeat_at,
    createdAt: row.created_at,
    disabledAt: row.disabled_at,
  };
}

function mapWorkerSigningKey(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workerId: row.worker_id,
    publicKeyPem: row.public_key_pem,
    fingerprint: row.fingerprint,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

function mapWorkerAttestation(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workerId: row.worker_id,
    keyId: row.key_id,
    protocolVersion: row.protocol_version,
    claims: parseJson(row.claims_json, null),
    signature: row.signature,
    runtime: row.runtime,
    serverVersion: row.server_version,
    sandbox: row.sandbox,
    imageReference: row.image_reference,
    imageId: row.image_id,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    verifiedAt: row.verified_at,
    revokedAt: row.revoked_at,
  };
}

function mapAdmissionLease(row) {
  return {
    id: row.id,
    scope: row.scope,
    ownerId: row.owner_id,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
  };
}

function requiredScope(value) {
  const scope = requiredString(value, "scope", 80);
  if (!["chat", "workflow"].includes(scope)) {
    throw new ApiError(400, "The admission scope is unsupported.");
  }
  return scope;
}

function normalizeWorkerCapabilities(value) {
  const roles = Array.isArray(value?.roles)
    ? [
        ...new Set(
          value.roles.map((role) => String(role).trim()).filter(Boolean),
        ),
      ]
    : [];
  const allowedRoles = ["researcher", "coder", "reviewer", "synthesizer"];
  if (!roles.length || roles.some((role) => !allowedRoles.includes(role))) {
    throw new ApiError(
      400,
      `Worker capabilities.roles must include one or more of: ${allowedRoles.join(", ")}.`,
    );
  }
  const labels = Array.isArray(value?.labels)
    ? [
        ...new Set(
          value.labels.map((label) => String(label).trim()).filter(Boolean),
        ),
      ]
    : [];
  return {
    roles,
    labels,
    maxConcurrency: clampInteger(value?.maxConcurrency, 1, 32, 1),
    sandbox: value?.sandbox === "container" ? "container" : "process-only",
  };
}

function requiredLeaseToken(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new ApiError(400, "The task lease token is invalid.");
  }
  return sha256(value);
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function boundedJson(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value ?? null);
  } catch {
    serialized = JSON.stringify({
      truncated: true,
      reason: "The tool trace value could not be serialized.",
    });
  }
  if (serialized.length <= 64_000) return serialized;
  return JSON.stringify({
    truncated: true,
    originalCharacters: serialized.length,
    preview: serialized.slice(0, 63_500),
  });
}

function taskJson(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value ?? {});
  } catch {
    throw new ApiError(400, "Task input could not be serialized.");
  }
  if (serialized.length > 120_000) {
    throw new ApiError(400, "Task input exceeds the 120,000 character limit.");
  }
  return serialized;
}

function jsonPreview(value) {
  let serialized;
  try {
    serialized =
      typeof value === "string" ? value : JSON.stringify(value ?? null);
  } catch {
    serialized = "[unserializable]";
  }
  return serialized.length <= 600
    ? serialized
    : `${serialized.slice(0, 600)}...`;
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function walkMetricValues(
  value,
  callback,
  path = "",
  depth = 0,
  state = { count: 0 },
) {
  if (depth > 8 || state.count >= 4_096) return;
  if (typeof value === "number") {
    if (Number.isFinite(value) && path) {
      callback(path, value);
      state.count += 1;
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [segment, child] of Object.entries(value)) {
    const safeSegment =
      String(segment).replaceAll(".", "_").slice(0, 120) || "value";
    walkMetricValues(
      child,
      callback,
      path ? `${path}.${safeSegment}` : safeSegment,
      depth + 1,
      state,
    );
    if (state.count >= 4_096) return;
  }
}

function roundMetric(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function taskAttemptOutcomeConflict() {
  return new ApiError(
    409,
    "The task attempt already has a different terminal outcome.",
    { code: "task_attempt_outcome_conflict" },
  );
}

function jsonValuesEqual(left, right) {
  if (Object.is(left, right)) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return false;
  }
  const leftIsArray = Array.isArray(left);
  if (leftIsArray !== Array.isArray(right)) return false;
  if (leftIsArray) {
    return (
      left.length === right.length &&
      left.every((value, index) => jsonValuesEqual(value, right[index]))
    );
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] && jsonValuesEqual(left[key], right[key]),
    )
  );
}

function validEmbedding(value) {
  try {
    return normalizeEmbedding(value);
  } catch {
    return null;
  }
}

function localRetrievalMetadata() {
  return {
    provider: LOCAL_EMBEDDING_PROVIDER,
    model: LOCAL_EMBEDDING_MODEL,
    dimensions: LOCAL_EMBEDDING_DIMENSIONS,
    requestedProvider: "local",
    fallback: false,
    reason: null,
    hybrid: true,
  };
}

function isDurableConversationFact(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return false;
  return (
    /\b(?:remember|from now on|always|never|do not|don't|call me)\b/i.test(
      text,
    ) ||
    /\bmy name is\b/i.test(text) ||
    /\bi(?:'m| am)\b/i.test(text) ||
    /\bi (?:prefer|like|use|work|live|need|want)\b/i.test(text) ||
    /\bmy\b.{0,40}\b(?:is|are|prefer|preferred)\b/i.test(text)
  );
}

function boundedMemoryExcerpt(value, maximum) {
  const text = String(value || "").trim();
  if (text.length <= maximum) return text;
  return `${text.slice(0, Math.max(1, maximum - 3)).trimEnd()}...`;
}

function truncateToBudget(value, maximum) {
  const text = String(value || "").trim();
  if (text.length <= maximum) return text;
  return `${text.slice(0, Math.max(1, maximum - 3)).trimEnd()}...`;
}

function roundScore(value) {
  return Math.round(value * 10_000) / 10_000;
}
