import {
  createLocalEmbedding,
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL,
  LOCAL_EMBEDDING_PROVIDER,
} from "./semantic-search.mjs";

const migrations = [
  {
    version: 1,
    name: "base_workspace_schema",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY,
          state_json TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS workflow_runs (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          agent_run_id TEXT,
          workflow_id TEXT NOT NULL,
          workflow_name TEXT NOT NULL,
          trigger TEXT NOT NULL,
          status TEXT NOT NULL,
          steps_json TEXT NOT NULL,
          result TEXT,
          started_at TEXT NOT NULL,
          completed_at TEXT
        );

        CREATE INDEX IF NOT EXISTS workflow_runs_workspace_idx
          ON workflow_runs(workspace_id, started_at DESC);

        CREATE TABLE IF NOT EXISTS knowledge_chunks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          workspace_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          name TEXT NOT NULL,
          content TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS knowledge_chunks_workspace_idx
          ON knowledge_chunks(workspace_id, item_id);

        CREATE TABLE IF NOT EXISTS agent_runs (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          conversation_id TEXT,
          mode TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          status TEXT NOT NULL,
          input TEXT,
          result TEXT,
          error TEXT,
          tool_call_count INTEGER NOT NULL DEFAULT 0,
          started_at TEXT NOT NULL,
          completed_at TEXT
        );

        CREATE INDEX IF NOT EXISTS agent_runs_workspace_idx
          ON agent_runs(workspace_id, started_at DESC);

        CREATE TABLE IF NOT EXISTS tool_traces (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          workspace_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          call_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          name TEXT NOT NULL,
          status TEXT NOT NULL,
          arguments_json TEXT NOT NULL,
          result_json TEXT,
          error TEXT,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          UNIQUE(run_id, call_id)
        );

        CREATE INDEX IF NOT EXISTS tool_traces_workspace_run_idx
          ON tool_traces(workspace_id, run_id, sequence);

        CREATE TABLE IF NOT EXISTS repository_proposals (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          proposal_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS repository_proposals_workspace_idx
          ON repository_proposals(workspace_id, created_at DESC);
      `);
      ensureColumn(db, "workflow_runs", "agent_run_id", "TEXT");
    },
  },
  {
    version: 2,
    name: "identity_sessions_and_audit",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL COLLATE NOCASE UNIQUE,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          disabled_at TEXT
        );

        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          csrf_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          revoked_at TEXT,
          user_agent TEXT,
          ip_address TEXT,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS sessions_user_idx
          ON sessions(user_id, expires_at DESC);

        CREATE TABLE IF NOT EXISTS workspace_members (
          workspace_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('owner', 'viewer')),
          created_at TEXT NOT NULL,
          PRIMARY KEY(workspace_id, user_id),
          FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS workspace_members_user_idx
          ON workspace_members(user_id, workspace_id);

        CREATE TABLE IF NOT EXISTS audit_log (
          id TEXT PRIMARY KEY,
          workspace_id TEXT,
          actor_user_id TEXT,
          action TEXT NOT NULL,
          resource_type TEXT NOT NULL,
          resource_id TEXT,
          metadata_json TEXT NOT NULL,
          request_id TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY(actor_user_id) REFERENCES users(id) ON DELETE SET NULL
        );

        CREATE INDEX IF NOT EXISTS audit_log_workspace_idx
          ON audit_log(workspace_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS usage_events (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          estimated_cost_micros INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS usage_events_workspace_idx
          ON usage_events(workspace_id, created_at DESC);
      `);
    },
  },
  {
    version: 3,
    name: "production_metadata_and_soft_delete",
    up(db) {
      ensureColumn(
        db,
        "workspaces",
        "name",
        "TEXT NOT NULL DEFAULT 'Workspace'",
      );
      ensureColumn(
        db,
        "workspaces",
        "repository_key",
        "TEXT NOT NULL DEFAULT '.'",
      );
      ensureColumn(db, "workspaces", "deleted_at", "TEXT");
      ensureColumn(db, "knowledge_chunks", "deleted_at", "TEXT");
      ensureColumn(db, "agent_runs", "deleted_at", "TEXT");
      ensureColumn(db, "workflow_runs", "deleted_at", "TEXT");
      ensureColumn(
        db,
        "repository_proposals",
        "status",
        "TEXT NOT NULL DEFAULT 'pending'",
      );
      ensureColumn(db, "repository_proposals", "expires_at", "TEXT");
      ensureColumn(db, "repository_proposals", "approved_by", "TEXT");
      ensureColumn(db, "repository_proposals", "approved_at", "TEXT");
      ensureColumn(db, "repository_proposals", "applied_at", "TEXT");
      ensureColumn(db, "repository_proposals", "deleted_at", "TEXT");

      db.exec(`
        CREATE INDEX IF NOT EXISTS repository_proposals_status_idx
          ON repository_proposals(workspace_id, status, expires_at);
      `);
    },
  },
  {
    version: 4,
    name: "multi_agent_execution_graph",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS specialist_executions (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          role TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          status TEXT NOT NULL,
          pid INTEGER,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          input TEXT,
          output TEXT,
          error TEXT,
          tool_call_count INTEGER NOT NULL DEFAULT 0,
          usage_json TEXT,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          UNIQUE(run_id, sequence)
        );

        CREATE INDEX IF NOT EXISTS specialist_executions_workspace_run_idx
          ON specialist_executions(workspace_id, run_id, sequence);

        CREATE TABLE IF NOT EXISTS handoffs (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          producer_role TEXT NOT NULL,
          consumer_role TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(run_id, sequence)
        );

        CREATE INDEX IF NOT EXISTS handoffs_workspace_run_idx
          ON handoffs(workspace_id, run_id, sequence);
      `);
      ensureColumn(db, "tool_traces", "execution_id", "TEXT");
    },
  },
  {
    version: 5,
    name: "durable_task_runtime",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_workflows (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          agent_run_id TEXT,
          graph_key TEXT NOT NULL,
          name TEXT NOT NULL,
          version INTEGER NOT NULL,
          status TEXT NOT NULL,
          graph_json TEXT NOT NULL,
          checkpoint_json TEXT,
          max_concurrency INTEGER NOT NULL,
          error TEXT,
          created_at TEXT NOT NULL,
          started_at TEXT NOT NULL,
          completed_at TEXT
        );

        CREATE INDEX IF NOT EXISTS agent_workflows_workspace_idx
          ON agent_workflows(workspace_id, started_at DESC);

        CREATE INDEX IF NOT EXISTS agent_workflows_status_idx
          ON agent_workflows(status, started_at);

        CREATE TABLE IF NOT EXISTS agent_tasks (
          id TEXT PRIMARY KEY,
          workflow_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          node_key TEXT NOT NULL,
          role TEXT NOT NULL,
          title TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          status TEXT NOT NULL,
          input_json TEXT NOT NULL,
          output_json TEXT,
          error TEXT,
          max_attempts INTEGER NOT NULL,
          retry_delay_ms INTEGER NOT NULL,
          timeout_ms INTEGER NOT NULL,
          available_at TEXT NOT NULL,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT,
          UNIQUE(workflow_id, node_key),
          FOREIGN KEY(workflow_id) REFERENCES agent_workflows(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS agent_tasks_ready_idx
          ON agent_tasks(workflow_id, status, available_at, sequence);

        CREATE TABLE IF NOT EXISTS agent_task_edges (
          workflow_id TEXT NOT NULL,
          from_task_id TEXT NOT NULL,
          to_task_id TEXT NOT NULL,
          PRIMARY KEY(workflow_id, from_task_id, to_task_id),
          FOREIGN KEY(workflow_id) REFERENCES agent_workflows(id) ON DELETE CASCADE,
          FOREIGN KEY(from_task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY(to_task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS agent_task_edges_to_idx
          ON agent_task_edges(workflow_id, to_task_id);

        CREATE TABLE IF NOT EXISTS task_attempts (
          id TEXT PRIMARY KEY,
          workflow_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          attempt_number INTEGER NOT NULL,
          worker_id TEXT NOT NULL,
          lease_token_hash TEXT NOT NULL,
          status TEXT NOT NULL,
          lease_expires_at TEXT NOT NULL,
          heartbeat_at TEXT NOT NULL,
          result_json TEXT,
          error TEXT,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          UNIQUE(task_id, attempt_number),
          FOREIGN KEY(workflow_id) REFERENCES agent_workflows(id) ON DELETE CASCADE,
          FOREIGN KEY(task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS task_attempts_lease_idx
          ON task_attempts(status, lease_expires_at);

        CREATE TABLE IF NOT EXISTS run_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          workflow_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(workflow_id, sequence),
          FOREIGN KEY(workflow_id) REFERENCES agent_workflows(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS run_events_workflow_idx
          ON run_events(workflow_id, sequence);

        CREATE TABLE IF NOT EXISTS workers (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          capabilities_json TEXT NOT NULL,
          status TEXT NOT NULL,
          lease_seconds INTEGER NOT NULL,
          last_heartbeat_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          disabled_at TEXT
        );

        CREATE INDEX IF NOT EXISTS workers_status_idx
          ON workers(status, last_heartbeat_at);

        CREATE INDEX IF NOT EXISTS workers_workspace_idx
          ON workers(workspace_id, created_at DESC);
      `);
    },
  },
  {
    version: 6,
    name: "global_worker_claim_index",
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS agent_tasks_global_ready_idx
          ON agent_tasks(workspace_id, status, available_at, sequence);
      `);
    },
  },
  {
    version: 7,
    name: "worker_attestation_and_admission_leases",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS worker_signing_keys (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          worker_id TEXT NOT NULL,
          public_key_pem TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          created_at TEXT NOT NULL,
          revoked_at TEXT,
          UNIQUE(worker_id, fingerprint),
          FOREIGN KEY(worker_id) REFERENCES workers(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS worker_signing_keys_active_idx
          ON worker_signing_keys(worker_id)
          WHERE revoked_at IS NULL;

        CREATE INDEX IF NOT EXISTS worker_signing_keys_workspace_idx
          ON worker_signing_keys(workspace_id, worker_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS worker_attestation_challenges (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          worker_id TEXT NOT NULL,
          key_id TEXT NOT NULL,
          nonce_hash TEXT NOT NULL,
          protocol_version TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          FOREIGN KEY(worker_id) REFERENCES workers(id) ON DELETE CASCADE,
          FOREIGN KEY(key_id) REFERENCES worker_signing_keys(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS worker_attestation_challenges_expiry_idx
          ON worker_attestation_challenges(expires_at, consumed_at);

        CREATE TABLE IF NOT EXISTS worker_attestations (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          worker_id TEXT NOT NULL,
          key_id TEXT NOT NULL,
          protocol_version TEXT NOT NULL,
          claims_json TEXT NOT NULL,
          signature TEXT NOT NULL,
          runtime TEXT NOT NULL,
          server_version TEXT NOT NULL,
          sandbox TEXT NOT NULL,
          image_reference TEXT NOT NULL,
          image_id TEXT NOT NULL,
          issued_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          verified_at TEXT NOT NULL,
          revoked_at TEXT,
          FOREIGN KEY(worker_id) REFERENCES workers(id) ON DELETE CASCADE,
          FOREIGN KEY(key_id) REFERENCES worker_signing_keys(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS worker_attestations_current_idx
          ON worker_attestations(workspace_id, worker_id, expires_at DESC);

        CREATE TABLE IF NOT EXISTS admission_leases (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          acquired_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          UNIQUE(scope, owner_id)
        );

        CREATE INDEX IF NOT EXISTS admission_leases_scope_idx
          ON admission_leases(scope, expires_at);
      `);
    },
  },
  {
    version: 8,
    name: "production_mfa_and_reauthentication",
    up(db) {
      ensureColumn(db, "sessions", "mfa_verified_at", "TEXT");
      ensureColumn(db, "sessions", "reauthenticated_at", "TEXT");
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_mfa_totp (
          user_id TEXT PRIMARY KEY,
          secret_ciphertext TEXT NOT NULL,
          pending_expires_at TEXT,
          enabled_at TEXT,
          last_used_step INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          code_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          used_at TEXT,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS mfa_recovery_codes_user_idx
          ON mfa_recovery_codes(user_id, used_at, created_at);

        CREATE TABLE IF NOT EXISTS mfa_login_challenges (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS mfa_login_challenges_expiry_idx
          ON mfa_login_challenges(expires_at, consumed_at);
      `);
    },
  },
  {
    version: 9,
    name: "semantic_knowledge_embeddings",
    up(db) {
      ensureColumn(db, "knowledge_chunks", "embedding_json", "TEXT");
      ensureColumn(db, "knowledge_chunks", "embedding_provider", "TEXT");
      ensureColumn(db, "knowledge_chunks", "embedding_model", "TEXT");
      ensureColumn(db, "knowledge_chunks", "embedding_dimension", "INTEGER");

      const rows = db
        .prepare(
          `SELECT id, name, content
           FROM knowledge_chunks
           WHERE embedding_json IS NULL`,
        )
        .all();
      const update = db.prepare(
        `UPDATE knowledge_chunks
         SET embedding_json = ?, embedding_provider = ?, embedding_model = ?,
             embedding_dimension = ?
         WHERE id = ?`,
      );
      for (const row of rows) {
        const embedding = createLocalEmbedding(
          `${row.name}\n${row.content}`,
          LOCAL_EMBEDDING_DIMENSIONS,
        );
        update.run(
          JSON.stringify(embedding),
          LOCAL_EMBEDDING_PROVIDER,
          LOCAL_EMBEDDING_MODEL,
          LOCAL_EMBEDDING_DIMENSIONS,
          row.id,
        );
      }
    },
  },
  {
    version: 10,
    name: "durable_conversations_planner_dlq_and_metrics",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active'
            CHECK(status IN ('active', 'archived')),
          summary TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          last_message_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT,
          UNIQUE(id, workspace_id),
          FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS conversations_workspace_idx
          ON conversations(workspace_id, status, updated_at DESC);

        CREATE UNIQUE INDEX IF NOT EXISTS conversations_workspace_active_idx
          ON conversations(workspace_id)
          WHERE status = 'active' AND deleted_at IS NULL;

        CREATE TABLE IF NOT EXISTS conversation_messages (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
          content TEXT NOT NULL,
          attachments_json TEXT NOT NULL DEFAULT '[]',
          agent_run_id TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'complete',
          error TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(conversation_id, sequence),
          FOREIGN KEY(conversation_id, workspace_id)
            REFERENCES conversations(id, workspace_id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS conversation_messages_workspace_idx
          ON conversation_messages(workspace_id, conversation_id, sequence DESC);

        CREATE INDEX IF NOT EXISTS conversation_messages_run_idx
          ON conversation_messages(workspace_id, agent_run_id);

        CREATE TABLE IF NOT EXISTS planner_runs (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          conversation_id TEXT,
          prompt TEXT NOT NULL,
          graph_json TEXT,
          source TEXT NOT NULL CHECK(source IN ('model', 'fallback')),
          status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed')),
          provider TEXT,
          model TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          completed_at TEXT,
          FOREIGN KEY(conversation_id, workspace_id)
            REFERENCES conversations(id, workspace_id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS planner_runs_workspace_idx
          ON planner_runs(workspace_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS dead_letters (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          workflow_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          failure_reason TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          replay_status TEXT NOT NULL DEFAULT 'pending'
            CHECK(replay_status IN ('pending', 'replayed', 'ignored')),
          retry_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          replayed_at TEXT,
          UNIQUE(workspace_id, attempt_id),
          FOREIGN KEY(workflow_id) REFERENCES agent_workflows(id) ON DELETE CASCADE,
          FOREIGN KEY(task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS dead_letters_workspace_idx
          ON dead_letters(workspace_id, replay_status, created_at DESC);

        CREATE TABLE IF NOT EXISTS provider_transitions (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          from_provider TEXT,
          from_model TEXT,
          to_provider TEXT NOT NULL,
          to_model TEXT NOT NULL,
          reason TEXT NOT NULL,
          rollback_target_json TEXT NOT NULL,
          actor_user_id TEXT,
          result TEXT NOT NULL CHECK(result IN ('applied', 'rejected', 'rolled_back')),
          created_at TEXT NOT NULL,
          FOREIGN KEY(actor_user_id) REFERENCES users(id) ON DELETE SET NULL
        );

        CREATE INDEX IF NOT EXISTS provider_transitions_workspace_idx
          ON provider_transitions(workspace_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS external_metric_snapshots (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          collector_id TEXT NOT NULL,
          observed_process TEXT NOT NULL,
          metrics_json TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          received_at TEXT NOT NULL,
          UNIQUE(workspace_id, collector_id, observed_process, observed_at),
          FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS external_metric_snapshots_workspace_idx
          ON external_metric_snapshots(workspace_id, received_at DESC);
      `);
    },
  },
  {
    version: 11,
    name: "concurrent_conversations_and_workspace_provider_state",
    up(db) {
      db.exec(`
        DROP INDEX IF EXISTS conversations_workspace_active_idx;

        ALTER TABLE provider_transitions
          ADD COLUMN rollback_of_transition_id TEXT;

        CREATE TABLE IF NOT EXISTS workspace_provider_state (
          workspace_id TEXT PRIMARY KEY,
          mode TEXT NOT NULL CHECK(mode IN ('demo', 'live')),
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          reason TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          updated_by TEXT,
          updated_at TEXT NOT NULL,
          FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
          FOREIGN KEY(updated_by) REFERENCES users(id) ON DELETE SET NULL
        );
      `);
    },
  },
];

export const CURRENT_SCHEMA_VERSION = migrations.at(-1)?.version || 0;

export function applyMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all()
      .map((row) => Number(row.version)),
  );

  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, new Date().toISOString());
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return getSchemaInfo(db);
}

export function getSchemaInfo(db) {
  const row = db
    .prepare(
      "SELECT MAX(version) AS version, COUNT(*) AS count FROM schema_migrations",
    )
    .get();
  return {
    version: Number(row?.version || 0),
    migrationCount: Number(row?.count || 0),
    current: Number(row?.version || 0) === CURRENT_SCHEMA_VERSION,
  };
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
