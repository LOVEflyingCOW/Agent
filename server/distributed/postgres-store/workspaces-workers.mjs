import {
  DistributedStoreError,
  clampInteger,
  mapWorker,
  mapWorkspace,
  normalizeRoles,
  randomUUID,
  requiredHash,
  requiredText,
} from "./helpers.mjs";

export async function implHealth(store) {
  const result = await store.pool.query(
    `SELECT 1 AS ok,
            COALESCE(MAX(version), 0) AS schema_version
     FROM distributed_schema_migrations`,
  );
  return {
    ok: Number(result.rows[0]?.ok || 0) === 1,
    schemaVersion: Number(result.rows[0]?.schema_version || 0),
    store: "postgres",
  };
}

export async function implCreateWorkspace(store, input) {
  const id = requiredText(input?.id, "workspaceId", 120);
  const name = requiredText(input?.name || id, "name", 180);
  const repositoryKey = requiredText(
    input?.repositoryKey || id,
    "repositoryKey",
    128,
  );
  const now = store.now();
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `INSERT INTO distributed_workspaces(id, name, repository_key, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (id) DO UPDATE
         SET name = EXCLUDED.name, repository_key = EXCLUDED.repository_key,
             updated_at = EXCLUDED.updated_at
         RETURNING id, name, repository_key, created_at, updated_at`,
        [id, name, repositoryKey, now],
      );
      return mapWorkspace(result.rows[0]);
    },
    { workspaceId: id },
  );
}

export async function implGetWorkspace(store, workspaceId) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT id, name, repository_key, created_at, updated_at
         FROM distributed_workspaces WHERE id = $1`,
        [normalizedWorkspaceId],
      );
      return result.rows[0] ? mapWorkspace(result.rows[0]) : null;
    },
    { workspaceId: normalizedWorkspaceId },
  );
}

export async function implCreateWorker(store, input) {
  const id = requiredText(input?.id || randomUUID(), "workerId", 120);
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const name = requiredText(input?.name, "name", 180);
  const tokenHash = requiredHash(input?.tokenHash);
  const roles = normalizeRoles(input?.roles);
  const sandboxMode =
    input?.sandboxMode === "process-only" ? "process-only" : "container";
  const capacity = clampInteger(input?.capacity, 1, 64, 1);
  const now = store.now();
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `INSERT INTO distributed_workers
          (id, workspace_id, name, token_hash, roles, sandbox_mode, capacity,
           disabled_at, last_heartbeat_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $8)
         ON CONFLICT (id) DO UPDATE
         SET name = EXCLUDED.name, token_hash = EXCLUDED.token_hash,
             roles = EXCLUDED.roles, sandbox_mode = EXCLUDED.sandbox_mode,
             capacity = EXCLUDED.capacity, disabled_at = NULL,
             last_heartbeat_at = EXCLUDED.last_heartbeat_at
         RETURNING *`,
        [id, workspaceId, name, tokenHash, roles, sandboxMode, capacity, now],
      );
      await client.query(
        `INSERT INTO distributed_worker_identities
          (worker_id, workspace_id, token_hash, disabled_at, created_at)
         VALUES ($1, $2, $3, NULL, $4)
         ON CONFLICT (worker_id) DO UPDATE
         SET workspace_id = EXCLUDED.workspace_id,
             token_hash = EXCLUDED.token_hash,
             disabled_at = NULL,
             created_at = EXCLUDED.created_at`,
        [id, workspaceId, tokenHash, now],
      );
      return mapWorker(result.rows[0]);
    },
    { workspaceId },
  );
}

export async function implGetWorkerByTokenHash(store, tokenHash) {
  const identity = await store.pool.query(
    `SELECT worker_id, workspace_id
     FROM distributed_resolve_worker_token($1)`,
    [requiredHash(tokenHash)],
  );
  const row = identity.rows[0];
  if (!row) return null;
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT * FROM distributed_workers
         WHERE id = $1 AND workspace_id = $2 AND disabled_at IS NULL`,
        [row.worker_id, row.workspace_id],
      );
      return result.rows[0] ? mapWorker(result.rows[0]) : null;
    },
    { workspaceId: row.workspace_id },
  );
}

export async function implHeartbeatWorker(store, workerId, workspaceId) {
  const normalizedWorkerId = requiredText(workerId, "workerId", 120);
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `UPDATE distributed_workers
         SET last_heartbeat_at = clock_timestamp()
         WHERE id = $1 AND workspace_id = $2 AND disabled_at IS NULL
         RETURNING *`,
        [normalizedWorkerId, normalizedWorkspaceId],
      );
      if (!result.rows[0]) {
        throw new DistributedStoreError(401, "The worker is disabled.");
      }
      await client.query(
        `UPDATE distributed_worker_identities
         SET disabled_at = NULL
         WHERE worker_id = $1 AND workspace_id = $2`,
        [normalizedWorkerId, normalizedWorkspaceId],
      );
      return mapWorker(result.rows[0]);
    },
    { workspaceId: normalizedWorkspaceId },
  );
}

export async function implListWorkers(store, workspaceId) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT *
         FROM distributed_workers
         WHERE workspace_id = $1
         ORDER BY created_at`,
        [normalizedWorkspaceId],
      );
      return result.rows.map(mapWorker);
    },
    { workspaceId: normalizedWorkspaceId },
  );
}

export async function implDisableWorker(store, workspaceId, workerId) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  const normalizedWorkerId = requiredText(workerId, "workerId", 120);
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `UPDATE distributed_workers
         SET disabled_at = COALESCE(disabled_at, clock_timestamp())
         WHERE id = $1 AND workspace_id = $2
         RETURNING *`,
        [normalizedWorkerId, normalizedWorkspaceId],
      );
      if (!result.rows[0]) {
        throw new DistributedStoreError(404, "Worker not found.");
      }
      await client.query(
        `UPDATE distributed_worker_identities
         SET disabled_at = COALESCE(disabled_at, clock_timestamp())
         WHERE worker_id = $1 AND workspace_id = $2`,
        [normalizedWorkerId, normalizedWorkspaceId],
      );
      return mapWorker(result.rows[0]);
    },
    { workspaceId: normalizedWorkspaceId },
  );
}
