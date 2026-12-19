import {
  DistributedStoreError,
  boundedJson,
  clampInteger,
  mapModelAudit,
  mapRepositoryChangeset,
  mapSandboxJob,
  normalizeCommand,
  optionalText,
  randomUUID,
  repositoryStatus,
  requiredHash,
  requiredText,
} from "./helpers.mjs";

export async function implClaimRepositoryChangeset(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const id = requiredText(input?.id || randomUUID(), "changesetId", 120);
  const operationKey = requiredText(
    input?.operationKey,
    "operationKey",
    240,
  );
  const baselineHash = requiredHash(input?.baselineHash);
  const ownerToken = requiredText(
    input?.ownerToken || randomUUID(),
    "ownerToken",
    120,
  );
  const leaseMs = clampInteger(
    input?.operationLeaseMs,
    5_000,
    900_000,
    90_000,
  );
  if (!Array.isArray(input?.changes) || input.changes.length === 0) {
    throw new DistributedStoreError(
      400,
      "A repository changeset requires at least one changed file.",
    );
  }
  const changesJson = boundedJson(input.changes);
  return store.withTransaction(
    async (client) => {
      const inserted = await client.query(
        `INSERT INTO distributed_repository_changesets
          (id, workspace_id, operation_key, baseline_hash, changes_json,
           status, owner_token, lease_expires_at, result_json, created_at,
           completed_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'running', $6,
                 clock_timestamp() + ($7::text || ' milliseconds')::interval,
                 NULL, clock_timestamp(), NULL)
         ON CONFLICT (workspace_id, operation_key) DO NOTHING
         RETURNING *`,
        [
          id,
          workspaceId,
          operationKey,
          baselineHash,
          changesJson,
          ownerToken,
          leaseMs,
        ],
      );
      if (inserted.rows[0]) {
        return {
          owner: true,
          recovered: false,
          changeset: mapRepositoryChangeset(inserted.rows[0]),
        };
      }
      const existing = await client.query(
        `SELECT *, (changes_json = $3::jsonb) AS same_changes,
                (
                  lease_expires_at IS NULL
                  OR lease_expires_at <= clock_timestamp()
                ) AS lease_expired
         FROM distributed_repository_changesets
         WHERE workspace_id = $1 AND operation_key = $2`,
        [workspaceId, operationKey, changesJson],
      );
      const row = existing.rows[0];
      if (
        !row ||
        row.baseline_hash !== baselineHash ||
        row.same_changes !== true
      ) {
        throw new DistributedStoreError(
          409,
          "The repository operation key was reused with a different request.",
        );
      }
      if (
        row.status === "running" &&
        row.lease_expired === true
      ) {
        const recovered = await client.query(
          `UPDATE distributed_repository_changesets
           SET owner_token = $4,
               lease_expires_at =
                 clock_timestamp() + ($5::text || ' milliseconds')::interval
           WHERE id = $1 AND workspace_id = $2
             AND status = 'running'
             AND (
               lease_expires_at IS NULL
               OR lease_expires_at <= clock_timestamp()
             )
           RETURNING *`,
          [row.id, workspaceId, ownerToken, ownerToken, leaseMs],
        );
        if (recovered.rows[0]) {
          return {
            owner: true,
            recovered: true,
            changeset: mapRepositoryChangeset(recovered.rows[0]),
          };
        }
      }
      return {
        owner: false,
        recovered: false,
        changeset: mapRepositoryChangeset(row),
      };
    },
    { workspaceId },
  );
}

export async function implCompleteRepositoryChangeset(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const id = requiredText(input?.id, "changesetId", 120);
  const status = repositoryStatus(input?.status);
  const ownerToken = requiredText(input?.ownerToken, "ownerToken", 120);
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `UPDATE distributed_repository_changesets
         SET status = $3, result_json = $4::jsonb,
             lease_expires_at = NULL, completed_at = clock_timestamp()
         WHERE id = $1 AND workspace_id = $2
           AND status = 'running' AND owner_token = $5
         RETURNING *`,
        [
          id,
          workspaceId,
          status,
          boundedJson(input?.result ?? {}),
          ownerToken,
        ],
      );
      if (!result.rows[0]) {
        const existing = await client.query(
          `SELECT * FROM distributed_repository_changesets
           WHERE id = $1 AND workspace_id = $2`,
          [id, workspaceId],
        );
        if (!existing.rows[0]) {
          throw new DistributedStoreError(
            404,
            "Repository changeset not found.",
          );
        }
        if (existing.rows[0].owner_token === ownerToken) {
          return mapRepositoryChangeset(existing.rows[0]);
        }
        throw new DistributedStoreError(
          409,
          "The repository operation lease was lost.",
        );
      }
      return mapRepositoryChangeset(result.rows[0]);
    },
    { workspaceId },
  );
}

export async function implGetRepositoryChangeset(store, workspaceId, id) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  const changesetId = requiredText(id, "changesetId", 120);
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT * FROM distributed_repository_changesets
         WHERE id = $1 AND workspace_id = $2`,
        [changesetId, normalizedWorkspaceId],
      );
      return result.rows[0]
        ? mapRepositoryChangeset(result.rows[0])
        : null;
    },
    { workspaceId: normalizedWorkspaceId },
  );
}

export async function implCreateSandboxJob(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const id = requiredText(input?.id || randomUUID(), "sandboxJobId", 120);
  const operationKey = requiredText(
    input?.operationKey,
    "operationKey",
    240,
  );
  const command = normalizeCommand(input?.command);
  const commandJson = boundedJson(command);
  const ownerToken = requiredText(
    input?.ownerToken || randomUUID(),
    "ownerToken",
    120,
  );
  const leaseMs = clampInteger(
    input?.operationLeaseMs,
    5_000,
    900_000,
    90_000,
  );
  return store.withTransaction(
    async (client) => {
      const inserted = await client.query(
        `INSERT INTO distributed_sandbox_jobs
          (id, workspace_id, worker_id, attempt_id, operation_key,
           image_digest, command_json, status, container_name, result_json,
           cleanup_json, owner_token, lease_expires_at, created_at,
           completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'queued', NULL, NULL,
                 NULL, $8,
                 clock_timestamp() + ($9::text || ' milliseconds')::interval,
                 clock_timestamp(), NULL)
         ON CONFLICT (workspace_id, operation_key) DO NOTHING
         RETURNING *`,
        [
          id,
          workspaceId,
          requiredText(input?.workerId, "workerId", 120),
          requiredText(input?.attemptId, "attemptId", 120),
          operationKey,
          requiredText(input?.imageDigest, "imageDigest", 80),
          commandJson,
          ownerToken,
          leaseMs,
        ],
      );
      if (inserted.rows[0]) {
        return {
          created: true,
          recovered: false,
          job: mapSandboxJob(inserted.rows[0]),
        };
      }
      const existing = await client.query(
        `SELECT *, (command_json = $3::jsonb) AS same_command,
                (
                  lease_expires_at IS NULL
                  OR lease_expires_at <= clock_timestamp()
                ) AS lease_expired
         FROM distributed_sandbox_jobs
         WHERE workspace_id = $1 AND operation_key = $2`,
        [workspaceId, operationKey, commandJson],
      );
      const row = existing.rows[0];
      if (!row || row.same_command !== true) {
        throw new DistributedStoreError(
          409,
          "The sandbox operation key was reused with a different request.",
        );
      }
      if (
        row.status === "queued" &&
        row.lease_expired === true
      ) {
        const recovered = await client.query(
          `UPDATE distributed_sandbox_jobs
           SET owner_token = $4,
               lease_expires_at =
                 clock_timestamp() + ($5::text || ' milliseconds')::interval
           WHERE id = $1 AND workspace_id = $2
             AND status = 'queued'
             AND (
               lease_expires_at IS NULL
               OR lease_expires_at <= clock_timestamp()
             )
           RETURNING *`,
          [row.id, workspaceId, ownerToken, ownerToken, leaseMs],
        );
        if (recovered.rows[0]) {
          return {
            created: true,
            recovered: true,
            job: mapSandboxJob(recovered.rows[0]),
          };
        }
      }
      return {
        created: false,
        recovered: false,
        job: mapSandboxJob(row),
      };
    },
    { workspaceId },
  );
}

export async function implUpdateSandboxJob(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const id = requiredText(input?.id, "sandboxJobId", 120);
  const ownerToken = requiredText(input?.ownerToken, "ownerToken", 120);
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `UPDATE distributed_sandbox_jobs
         SET status = COALESCE($3, status),
             container_name = COALESCE($4, container_name),
             result_json = COALESCE($5::jsonb, result_json),
             cleanup_json = COALESCE($6::jsonb, cleanup_json),
             completed_at = CASE
               WHEN $3 IN ('completed', 'failed', 'cancelled')
                 THEN COALESCE(completed_at, clock_timestamp())
               ELSE completed_at
             END,
             lease_expires_at = CASE
               WHEN $3 IN ('completed', 'failed', 'cancelled') THEN NULL
               ELSE lease_expires_at
             END
         WHERE id = $1 AND workspace_id = $2
           AND owner_token = $7 AND status IN ('queued', 'running')
         RETURNING *`,
        [
          id,
          workspaceId,
          optionalText(input?.status, 32),
          optionalText(input?.containerName, 160),
          input?.result === undefined
            ? null
            : boundedJson(input.result),
          input?.cleanup === undefined
            ? null
            : boundedJson(input.cleanup),
          ownerToken,
        ],
      );
      if (!result.rows[0]) {
        const existing = await client.query(
          `SELECT * FROM distributed_sandbox_jobs
           WHERE id = $1 AND workspace_id = $2`,
          [id, workspaceId],
        );
        if (!existing.rows[0]) {
          throw new DistributedStoreError(404, "Sandbox job not found.");
        }
        if (existing.rows[0].owner_token === ownerToken) {
          return mapSandboxJob(existing.rows[0]);
        }
        throw new DistributedStoreError(
          409,
          "The sandbox operation lease was lost.",
        );
      }
      return mapSandboxJob(result.rows[0]);
    },
    { workspaceId },
  );
}

export async function implGetSandboxJob(store, workspaceId, id) {
  const normalizedWorkspaceId = requiredText(
    workspaceId,
    "workspaceId",
    120,
  );
  const jobId = requiredText(id, "sandboxJobId", 120);
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `SELECT * FROM distributed_sandbox_jobs
         WHERE id = $1 AND workspace_id = $2`,
        [jobId, normalizedWorkspaceId],
      );
      return result.rows[0] ? mapSandboxJob(result.rows[0]) : null;
    },
    { workspaceId: normalizedWorkspaceId },
  );
}

export async function implCreateModelAudit(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const id = requiredText(input?.id || randomUUID(), "auditId", 120);
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `INSERT INTO distributed_model_audit
          (id, workspace_id, worker_id, workflow_id, attempt_id, provider,
           model, status, request_trace_id, input_chars, output_chars,
           usage_json, error, created_at, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', $8, $9, 0,
                 NULL, NULL, clock_timestamp(), NULL)
         RETURNING *`,
        [
          id,
          workspaceId,
          requiredText(input?.workerId, "workerId", 120),
          requiredText(input?.workflowId, "workflowId", 120),
          requiredText(input?.attemptId, "attemptId", 120),
          requiredText(input?.provider, "provider", 80),
          requiredText(input?.model, "model", 180),
          optionalText(input?.traceId, 64),
          clampInteger(input?.inputChars, 0, 10_000_000, 0),
        ],
      );
      return mapModelAudit(result.rows[0]);
    },
    { workspaceId },
  );
}

export async function implCompleteModelAudit(store, input) {
  const workspaceId = requiredText(input?.workspaceId, "workspaceId", 120);
  const id = requiredText(input?.id, "auditId", 120);
  return store.withTransaction(
    async (client) => {
      const result = await client.query(
        `UPDATE distributed_model_audit
         SET status = $3, output_chars = $4, usage_json = $5::jsonb,
             error = $6, completed_at = clock_timestamp()
         WHERE id = $1 AND workspace_id = $2
         RETURNING *`,
        [
          id,
          workspaceId,
          input?.status === "failed" ? "failed" : "completed",
          clampInteger(input?.outputChars, 0, 10_000_000, 0),
          input?.usage === undefined ? null : boundedJson(input.usage),
          optionalText(input?.error, 8_000),
        ],
      );
      if (!result.rows[0]) {
        throw new DistributedStoreError(404, "Model audit not found.");
      }
      return mapModelAudit(result.rows[0]);
    },
    { workspaceId },
  );
}
