import {
  DistributedStoreError,
  assertEffectIdentity,
  assertIdempotencyIdentity,
  boundedJson,
  clampInteger,
  mapDeadLetter,
  mapEffect,
  mapIdempotency,
  optionalText,
  randomUUID,
  requiredHash,
  requiredText,
  toIso,
} from "./helpers.mjs";

export async function implListDeadLetters(store, workspaceId, limit = 100) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT * FROM distributed_dead_letters
         WHERE workspace_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [normalizedWorkspaceId, clampInteger(limit, 1, 500, 100)],
      );
      return result.rows.map(mapDeadLetter);
    },
    { workspaceId: normalizedWorkspaceId },
  );
}

export async function implConsumeRateLimit(store, {
    workspaceId,
    bucketKey,
    limit,
    windowMs,
  }) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  const max = clampInteger(limit, 1, 1_000_000, 60);
  const window = clampInteger(windowMs, 1_000, 86_400_000, 60_000);
  const result = await store.withTransaction(
    (client) =>
      client.query(
        `INSERT INTO distributed_rate_limits
          (bucket_key, workspace_id, window_started_at, count)
         VALUES ($1, $2, clock_timestamp(), 1)
         ON CONFLICT (workspace_id, bucket_key) DO UPDATE
         SET window_started_at = CASE
               WHEN distributed_rate_limits.window_started_at
                      <= clock_timestamp() - ($3::text || ' milliseconds')::interval
                 THEN clock_timestamp()
               ELSE distributed_rate_limits.window_started_at
             END,
             count = CASE
               WHEN distributed_rate_limits.window_started_at
                      <= clock_timestamp() - ($3::text || ' milliseconds')::interval
                 THEN 1
               ELSE distributed_rate_limits.count + 1
             END
         RETURNING count, window_started_at,
                   window_started_at + ($3::text || ' milliseconds')::interval AS reset_at`,
        [requiredText(bucketKey, "bucketKey", 512), normalizedWorkspaceId, window],
      ),
    { workspaceId: normalizedWorkspaceId },
  );
  const row = result.rows[0];
  return {
    allowed: Number(row.count) <= max,
    limit: max,
    remaining: Math.max(0, max - Number(row.count)),
    resetAt: toIso(row.reset_at),
  };
}

export async function implAcquireStreamLease(store, {
    workspaceId,
    ownerId,
    workflowId = null,
    maxStreams = 1000,
    ttlMs = 90_000,
  }) {
  return store.withTransaction(
    async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1), 71031)",
        [workspaceId],
      );
      await client.query(
        `DELETE FROM distributed_stream_leases
         WHERE workspace_id = $1 AND expires_at <= clock_timestamp()`,
        [workspaceId],
      );
      const count = await client.query(
        `SELECT COUNT(*)::int AS count
         FROM distributed_stream_leases WHERE workspace_id = $1`,
        [workspaceId],
      );
      if (Number(count.rows[0]?.count || 0) >= maxStreams) {
        throw new DistributedStoreError(429, "The stream admission limit was reached.");
      }
      const id = randomUUID();
      const result = await client.query(
        `INSERT INTO distributed_stream_leases
          (id, workspace_id, owner_id, workflow_id, acquired_at, expires_at)
         VALUES ($1, $2, $3, $4, clock_timestamp(),
                 clock_timestamp() + ($5::text || ' milliseconds')::interval)
         RETURNING id, acquired_at, expires_at`,
        [id, workspaceId, ownerId, workflowId, clampInteger(ttlMs, 5_000, 300_000, 90_000)],
      );
      return {
        id: result.rows[0].id,
        acquiredAt: toIso(result.rows[0].acquired_at),
        expiresAt: toIso(result.rows[0].expires_at),
      };
    },
    { workspaceId },
  );
}

export async function implReleaseStreamLease(store, workspaceId, leaseId) {
  await store.withTransaction(
    (client) =>
      client.query(
        `DELETE FROM distributed_stream_leases
         WHERE id = $1 AND workspace_id = $2`,
        [leaseId, workspaceId],
      ),
    { workspaceId },
  );
}

export async function implClaimIdempotencyKey(store, {
    workspaceId,
    operationKey,
    operationType,
    requestHash,
  }) {
  const key = requiredText(operationKey, "operationKey", 240);
  const type = requiredText(operationType, "operationType", 120);
  const hash = requiredHash(requestHash);
  return store.withTransaction(
    async (client) => {
      const inserted = await client.query(
        `INSERT INTO distributed_idempotency_keys
          (workspace_id, operation_key, operation_type, request_hash, status,
           result_json, created_at, completed_at)
         VALUES ($1, $2, $3, $4, 'running', NULL, clock_timestamp(), NULL)
         ON CONFLICT (workspace_id, operation_key) DO NOTHING
         RETURNING *`,
        [workspaceId, key, type, hash],
      );
      if (inserted.rows[0]) {
        return { owner: true, record: mapIdempotency(inserted.rows[0]) };
      }
      const existing = await client.query(
        `SELECT * FROM distributed_idempotency_keys
         WHERE workspace_id = $1 AND operation_key = $2`,
        [workspaceId, key],
      );
      const record = mapIdempotency(existing.rows[0]);
      assertIdempotencyIdentity(record, type, hash);
      return { owner: false, record };
    },
    { workspaceId },
  );
}

export async function implCompleteIdempotencyKey(store, {
    workspaceId,
    operationKey,
    operationType,
    requestHash,
    result,
    status = "completed",
  }) {
  const key = requiredText(operationKey, "operationKey", 240);
  const type = operationType
    ? requiredText(operationType, "operationType", 120)
    : null;
  const hash = requestHash ? requiredHash(requestHash) : null;
  return store.withTransaction(
    async (client) => {
      if (type || hash) {
        const existing = await client.query(
          `SELECT * FROM distributed_idempotency_keys
           WHERE workspace_id = $1 AND operation_key = $2
           FOR UPDATE`,
          [workspaceId, key],
        );
        if (!existing.rows[0]) return null;
        assertIdempotencyIdentity(
          mapIdempotency(existing.rows[0]),
          type || existing.rows[0].operation_type,
          hash || existing.rows[0].request_hash,
        );
      }
      const updated = await client.query(
        `UPDATE distributed_idempotency_keys
         SET status = $3, result_json = $4::jsonb, completed_at = clock_timestamp()
         WHERE workspace_id = $1 AND operation_key = $2
         RETURNING *`,
        [
          workspaceId,
          key,
          status === "failed" ? "failed" : "completed",
          JSON.stringify(result ?? {}),
        ],
      );
      return updated.rows[0] ? mapIdempotency(updated.rows[0]) : null;
    },
    { workspaceId },
  );
}

export async function implClaimEffect(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const operationKey = requiredText(
    input?.operationKey,
    "operationKey",
    240,
  );
  const operationType = requiredText(
    input?.operationType,
    "operationType",
    120,
  );
  const requestHash = requiredHash(input?.requestHash);
  const ownerToken = requiredText(
    input?.ownerToken || randomUUID(),
    "ownerToken",
    120,
  );
  const leaseMs = clampInteger(
    input?.leaseMs,
    100,
    900_000,
    90_000,
  );
  return store.withTransaction(
    async (client) => {
      const inserted = await client.query(
        `INSERT INTO distributed_effect_outbox
          (workspace_id, operation_key, operation_type, request_hash, status,
           owner_token, lease_expires_at, attempt_count, result_json, error,
           created_at, updated_at, completed_at)
         VALUES ($1, $2, $3, $4, 'in_flight', $5,
                 clock_timestamp() + ($6::text || ' milliseconds')::interval,
                 1, NULL, NULL, clock_timestamp(), clock_timestamp(), NULL)
         ON CONFLICT (workspace_id, operation_key) DO NOTHING
         RETURNING *`,
        [
          workspaceId,
          operationKey,
          operationType,
          requestHash,
          ownerToken,
          leaseMs,
        ],
      );
      if (inserted.rows[0]) {
        return {
          owner: true,
          record: mapEffect(inserted.rows[0]),
        };
      }

      const existing = await client.query(
        `SELECT * FROM distributed_effect_outbox
         WHERE workspace_id = $1 AND operation_key = $2
         FOR UPDATE`,
        [workspaceId, operationKey],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new DistributedStoreError(409, "The effect claim was lost.");
      }
      assertEffectIdentity(row, operationType, requestHash);
      if (row.status === "succeeded") {
        return { owner: false, record: mapEffect(row) };
      }
      const reclaimed = await client.query(
        `UPDATE distributed_effect_outbox
         SET status = 'in_flight', owner_token = $3,
             lease_expires_at =
               clock_timestamp() + ($4::text || ' milliseconds')::interval,
             attempt_count = attempt_count + 1,
             result_json = NULL, error = NULL,
             updated_at = clock_timestamp(), completed_at = NULL
         WHERE workspace_id = $1 AND operation_key = $2
           AND (
             status <> 'in_flight'
             OR lease_expires_at IS NULL
             OR lease_expires_at <= clock_timestamp()
           )
         RETURNING *`,
        [workspaceId, operationKey, ownerToken, leaseMs],
      );
      if (reclaimed.rows[0]) {
        return {
          owner: true,
          record: mapEffect(reclaimed.rows[0]),
        };
      }
      return { owner: false, record: mapEffect(row) };
    },
    { workspaceId },
  );
}

export async function implCompleteEffect(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const operationKey = requiredText(
    input?.operationKey,
    "operationKey",
    240,
  );
  const ownerToken = requiredText(input?.ownerToken, "ownerToken", 120);
  return store.withTransaction(
    async (client) => {
      const updated = await client.query(
        `UPDATE distributed_effect_outbox
         SET status = 'succeeded', result_json = $4::jsonb,
             owner_token = NULL, lease_expires_at = NULL, error = NULL,
             updated_at = clock_timestamp(), completed_at = clock_timestamp()
         WHERE workspace_id = $1 AND operation_key = $2
           AND owner_token = $3 AND status = 'in_flight'
         RETURNING *`,
        [workspaceId, operationKey, ownerToken, boundedJson(input?.result)],
      );
      if (updated.rows[0]) return mapEffect(updated.rows[0]);
      const existing = await client.query(
        `SELECT * FROM distributed_effect_outbox
         WHERE workspace_id = $1 AND operation_key = $2`,
        [workspaceId, operationKey],
      );
      if (existing.rows[0]?.status === "succeeded") {
        return mapEffect(existing.rows[0]);
      }
      throw new DistributedStoreError(
        409,
        existing.rows[0]
          ? "The effect lease is no longer owned by this request."
          : "The effect record was not found.",
      );
    },
    { workspaceId },
  );
}

export async function implFailEffect(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const operationKey = requiredText(
    input?.operationKey,
    "operationKey",
    240,
  );
  const ownerToken = requiredText(input?.ownerToken, "ownerToken", 120);
  return store.withTransaction(
    async (client) => {
      const updated = await client.query(
        `UPDATE distributed_effect_outbox
         SET status = 'failed', error = $4, owner_token = NULL,
             lease_expires_at = NULL, updated_at = clock_timestamp(),
             completed_at = clock_timestamp()
         WHERE workspace_id = $1 AND operation_key = $2
           AND owner_token = $3 AND status = 'in_flight'
         RETURNING *`,
        [
          workspaceId,
          operationKey,
          ownerToken,
          optionalText(input?.error, 8_000),
        ],
      );
      if (updated.rows[0]) return mapEffect(updated.rows[0]);
      const existing = await client.query(
        `SELECT * FROM distributed_effect_outbox
         WHERE workspace_id = $1 AND operation_key = $2`,
        [workspaceId, operationKey],
      );
      if (existing.rows[0]?.status === "succeeded") {
        return mapEffect(existing.rows[0]);
      }
      throw new DistributedStoreError(
        409,
        existing.rows[0]
          ? "The effect lease is no longer owned by this request."
          : "The effect record was not found.",
      );
    },
    { workspaceId },
  );
}

export async function implGetEffect(store, workspaceId, operationKey) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  const normalizedOperationKey = requiredText(
    operationKey,
    "operationKey",
    240,
  );
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT * FROM distributed_effect_outbox
         WHERE workspace_id = $1 AND operation_key = $2`,
        [normalizedWorkspaceId, normalizedOperationKey],
      );
      return result.rows[0] ? mapEffect(result.rows[0]) : null;
    },
    { workspaceId: normalizedWorkspaceId },
  );
}
