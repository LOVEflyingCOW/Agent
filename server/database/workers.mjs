import {
  ApiError,
  assertWorkspaceId,
  boundedJson,
  clampInteger,
  durationPercentiles,
  mapAdmissionLease,
  mapWorker,
  mapWorkerAttestation,
  mapWorkerSigningKey,
  normalizeWorkerCapabilities,
  parseJson,
  randomUUID,
  requiredHash,
  requiredIsoDate,
  requiredScope,
  requiredString,
  statusCounts,
  tryParseStoredTimestamp,
} from "./helpers.mjs";

export function implCreateWorker(store, workspaceId, input) {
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
  return store.withTransaction(() => {
    const existing = store.db
      .prepare(
        `SELECT workspace_id, token_hash
         FROM workers
         WHERE id = ?`,
      )
      .get(id);
    if (existing && existing.workspace_id !== workspaceId) {
      throw new ApiError(409, "The worker ID belongs to another workspace.");
    }
    const tokenOwner = store.db
      .prepare("SELECT id FROM workers WHERE token_hash = ?")
      .get(tokenHash);
    if (tokenOwner && tokenOwner.id !== id) {
      throw new ApiError(
        409,
        "The worker token is already assigned to another worker.",
      );
    }
    store.db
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
    return store.getWorkerById(workspaceId, id);
  });
}

export function implGetWorkerById(store, workspaceId, workerId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workerId, "workerId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, name, capabilities_json, status, lease_seconds,
              last_heartbeat_at, created_at, disabled_at
       FROM workers
       WHERE id = ? AND workspace_id = ?`,
    )
    .get(id, workspaceId);
  return row ? mapWorker(row) : null;
}

export function implGetWorkerByTokenHash(store, workspaceId, tokenHash) {
  assertWorkspaceId(workspaceId);
  const hash = requiredHash(tokenHash, "tokenHash");
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, name, capabilities_json, status, lease_seconds,
              last_heartbeat_at, created_at, disabled_at
       FROM workers
       WHERE workspace_id = ? AND token_hash = ? AND disabled_at IS NULL`,
    )
    .get(workspaceId, hash);
  return row ? mapWorker(row) : null;
}

export function implGetWorkerByTokenHashGlobal(store, tokenHash) {
  const hash = requiredHash(tokenHash, "tokenHash");
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, name, capabilities_json, status, lease_seconds,
              last_heartbeat_at, created_at, disabled_at
       FROM workers
       WHERE token_hash = ? AND disabled_at IS NULL`,
    )
    .get(hash);
  return row ? mapWorker(row) : null;
}

export function implListWorkers(store, workspaceId) {
  assertWorkspaceId(workspaceId);
  return store.db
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

export function implHeartbeatWorker(store, workspaceId, workerId, input = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workerId, "workerId", 120);
  const now = new Date().toISOString();
  const leaseSeconds = input.leaseSeconds
    ? clampInteger(input.leaseSeconds, 5, 900, 30)
    : null;
  const result = store.db
    .prepare(
      `UPDATE workers
       SET status = 'online', last_heartbeat_at = ?,
           lease_seconds = COALESCE(?, lease_seconds)
       WHERE id = ? AND workspace_id = ? AND disabled_at IS NULL`,
    )
    .run(now, leaseSeconds, id, workspaceId);
  if (!result.changes) throw new ApiError(404, "Worker not found.");
  return store.getWorkerById(workspaceId, id);
}

export function implRegisterWorkerSigningKey(store, workspaceId, workerId, input) {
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

  return store.withTransaction(() => {
    const worker = store.db
      .prepare(
        `SELECT id
         FROM workers
         WHERE id = ? AND workspace_id = ? AND disabled_at IS NULL`,
      )
      .get(id, workspaceId);
    if (!worker) throw new ApiError(404, "Worker not found.");

    const active = store.db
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
    store.db
      .prepare(
        `INSERT INTO worker_signing_keys
          (id, workspace_id, worker_id, public_key_pem, fingerprint,
           created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(keyId, workspaceId, id, publicKeyPem, fingerprint, now);
    return store.getWorkerSigningKey(workspaceId, id, keyId);
  });
}

export function implGetWorkerSigningKey(store, workspaceId, workerId, keyId) {
  assertWorkspaceId(workspaceId);
  const worker = requiredString(workerId, "workerId", 120);
  const id = requiredString(keyId, "keyId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, worker_id, public_key_pem, fingerprint,
              created_at, revoked_at
       FROM worker_signing_keys
       WHERE id = ? AND worker_id = ? AND workspace_id = ?`,
    )
    .get(id, worker, workspaceId);
  return row ? mapWorkerSigningKey(row) : null;
}

export function implGetActiveWorkerSigningKey(store, workspaceId, workerId, keyId) {
  assertWorkspaceId(workspaceId);
  const worker = requiredString(workerId, "workerId", 120);
  const id = requiredString(keyId, "keyId", 120);
  const row = store.db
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

export function implListWorkerSigningKeys(store, workspaceId, workerId) {
  assertWorkspaceId(workspaceId);
  const worker = requiredString(workerId, "workerId", 120);
  return store.db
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

export function implRevokeWorkerSigningKey(store, workspaceId, workerId, keyId) {
  assertWorkspaceId(workspaceId);
  const worker = requiredString(workerId, "workerId", 120);
  const id = requiredString(keyId, "keyId", 120);
  const now = new Date().toISOString();
  return store.withTransaction(() => {
    const result = store.db
      .prepare(
        `UPDATE worker_signing_keys
         SET revoked_at = ?
         WHERE id = ? AND worker_id = ? AND workspace_id = ?
           AND revoked_at IS NULL`,
      )
      .run(now, id, worker, workspaceId);
    if (!result.changes) return false;
    store.db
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

export function implCreateWorkerAttestationChallenge(store, workspaceId, workerId, input) {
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
  const key = store.getActiveWorkerSigningKey(workspaceId, worker, keyId);
  if (!key) {
    throw new ApiError(403, "The worker signing key is inactive.");
  }

  const id = randomUUID();
  const createdAtIso = createdAt.toISOString();
  const expiresAtIso = expiresAt.toISOString();
  store.withTransaction(() => {
    store.db
      .prepare(
        `DELETE FROM worker_attestation_challenges
         WHERE expires_at <= ? OR consumed_at IS NOT NULL`,
      )
      .run(createdAtIso);
    store.db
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

export function implGetWorkerAttestationChallenge(store, workspaceId, workerId, challengeId) {
  assertWorkspaceId(workspaceId);
  const worker = requiredString(workerId, "workerId", 120);
  const id = requiredString(challengeId, "challengeId", 120);
  const row = store.db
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

export function implRecordWorkerAttestation(store, workspaceId, workerId, input) {
  assertWorkspaceId(workspaceId);
  const worker = requiredString(workerId, "workerId", 120);
  const challengeId = requiredString(input?.challengeId, "challengeId", 120);
  const keyId = requiredString(input?.keyId, "keyId", 120);
  const claimsJson = boundedJson(input?.claims);
  const signature = requiredString(input?.signature, "signature", 256);
  const now = new Date().toISOString();
  const attestationId = randomUUID();

  return store.withTransaction(() => {
    const key = store.db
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
    const consumed = store.db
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
    store.db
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
    return store.getWorkerAttestation(workspaceId, worker, attestationId);
  });
}

export function implGetWorkerAttestation(store, workspaceId, workerId, attestationId) {
  assertWorkspaceId(workspaceId);
  const worker = requiredString(workerId, "workerId", 120);
  const id = requiredString(attestationId, "attestationId", 120);
  const row = store.db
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

export function implGetCurrentWorkerAttestation(store, workspaceId, workerId, now = new Date()) {
  assertWorkspaceId(workspaceId);
  const worker = requiredString(workerId, "workerId", 120);
  const nowIso = requiredIsoDate(now, "now").toISOString();
  const row = store.db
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

export function implAcquireAdmissionLease(store, input) {
  const scope = requiredScope(input?.scope);
  const ownerId = requiredString(input?.ownerId, "ownerId", 120);
  const capacity = clampInteger(input?.capacity, 1, 10_000, 1);
  const ttlMs = clampInteger(input?.ttlMs, 5_000, 900_000, 30_000);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

  return store.withTransaction(() => {
    store.db
      .prepare("DELETE FROM admission_leases WHERE expires_at <= ?")
      .run(nowIso);
    const existing = store.db
      .prepare(
        `SELECT id, scope, owner_id, acquired_at, expires_at
         FROM admission_leases
         WHERE scope = ? AND owner_id = ?`,
      )
      .get(scope, ownerId);
    if (existing) {
      store.db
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
        active: store.countAdmissionLeases(scope, nowIso),
        capacity,
        retryAfterSeconds: 0,
      };
    }
    const active = store.countAdmissionLeases(scope, nowIso);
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
    store.db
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

export function implRenewAdmissionLease(store, leaseId, ownerId, ttlMs) {
  const id = requiredString(leaseId, "leaseId", 120);
  const owner = requiredString(ownerId, "ownerId", 120);
  const ttl = clampInteger(ttlMs, 5_000, 900_000, 30_000);
  const now = new Date();
  const result = store.db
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

export function implReleaseAdmissionLease(store, leaseId, ownerId) {
  const id = requiredString(leaseId, "leaseId", 120);
  const owner = requiredString(ownerId, "ownerId", 120);
  const result = store.db
    .prepare("DELETE FROM admission_leases WHERE id = ? AND owner_id = ?")
    .run(id, owner);
  return result.changes === 1;
}

export function implGetAdmissionSnapshot(store, now = new Date()) {
  const nowIso = requiredIsoDate(now, "now").toISOString();
  return store.withTransaction(() => {
    store.db
      .prepare("DELETE FROM admission_leases WHERE expires_at <= ?")
      .run(nowIso);
    return store.db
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

export function implGetRuntimeMetricsSnapshot(store, now = new Date()) {
  const nowDate = requiredIsoDate(now, "now");
  const nowIso = nowDate.toISOString();
  const workflowStatuses = statusCounts(
    store.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM agent_workflows
         GROUP BY status`,
      )
      .all(),
    ["running", "interrupted", "completed", "failed", "cancelled"],
  );
  const taskStatuses = statusCounts(
    store.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM agent_tasks
         GROUP BY status`,
      )
      .all(),
    ["queued", "running", "completed", "failed", "cancelled", "skipped"],
  );
  const attemptStatuses = statusCounts(
    store.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM task_attempts
         GROUP BY status`,
      )
      .all(),
    ["running", "completed", "failed", "cancelled", "expired"],
  );
  const ready = Number(
    store.db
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
    store.db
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
  const latencyRows = store.db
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
    store.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM run_events
         WHERE event_type = 'task.failed'
           AND json_extract(payload_json, '$.exhausted') = 0`,
      )
      .get()?.count || 0,
  );
  const leaseExpiredEvents = Number(
    store.db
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
  const workerRows = store.db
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
  const admissionLeases = store.db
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
  const completedResults = store.db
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

export function implCountAdmissionLeases(store, scope, nowIso) {
  return Number(
    store.db
      .prepare(
        `SELECT COUNT(*) AS active
         FROM admission_leases
         WHERE scope = ? AND expires_at > ?`,
      )
      .get(scope, nowIso)?.active || 0,
  );
}

export function implDisableWorker(store, workspaceId, workerId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(workerId, "workerId", 120);
  const now = new Date().toISOString();
  return store.withTransaction(() => {
    const result = store.db
      .prepare(
        `UPDATE workers
         SET status = 'disabled', disabled_at = ?
         WHERE id = ? AND workspace_id = ? AND disabled_at IS NULL`,
      )
      .run(now, id, workspaceId);
    if (!result.changes) return false;
    store.db
      .prepare(
        `UPDATE worker_signing_keys
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE worker_id = ? AND workspace_id = ?`,
      )
      .run(now, id, workspaceId);
    store.db
      .prepare(
        `UPDATE worker_attestations
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE worker_id = ? AND workspace_id = ?`,
      )
      .run(now, id, workspaceId);
    return true;
  });
}
