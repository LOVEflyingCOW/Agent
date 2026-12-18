import path from "node:path";
import pg from "pg";
import {
  assertDistributedConfiguration,
  isProductionEnvironment,
} from "./configuration.mjs";
import { PostgresWorkflowStore } from "./postgres-workflow-store.mjs";
import {
  DISTRIBUTED_SCHEMA_VERSION,
  applyDistributedSchema,
} from "./schema.mjs";
import { SqliteWorkflowStore } from "./sqlite-workflow-store.mjs";

const SUPPORTED_STORES = new Set(["sqlite", "postgres"]);
const STORE_MODES = new Set(["bootstrap", "runtime"]);

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv;
 *   databasePath?: string;
 *   pool?: any;
 *   store?: any;
 *   now?: () => Date;
 *   mode?: "bootstrap" | "runtime";
 *   component?: string;
 * }} [options]
 */
export async function createWorkflowStore(options = {}) {
  const env = options.env || process.env;
  const mode = String(options.mode || "runtime").trim().toLowerCase();
  if (!STORE_MODES.has(mode)) {
    throw new Error(
      `The distributed store mode must be one of ${[...STORE_MODES].join(", ")}.`,
    );
  }
  const component = String(options.component || "store").trim();
  assertDistributedConfiguration(component, env, { storeMode: mode });
  const requested = String(env.TANDEM_STORE || "sqlite").trim().toLowerCase();
  if (!SUPPORTED_STORES.has(requested)) {
    throw new Error(
      `TANDEM_STORE must be one of ${[...SUPPORTED_STORES].join(", ")}; received "${requested}".`,
    );
  }

  if (options.store) {
    return {
      store: options.store,
      kind: requested,
      close: async () => {},
    };
  }

  if (requested === "sqlite") {
    if (isProductionEnvironment(env)) {
      throw new Error("SQLite is not supported for production distributed mode.");
    }
    const databasePath =
      options.databasePath ||
      path.join(env.TANDEM_DATA_DIR || path.join(process.cwd(), "server", "data"), "tandem.sqlite");
    const store = new SqliteWorkflowStore(databasePath);
    return {
      store,
      kind: "sqlite",
      close: () => store.close(),
    };
  }

  const connection =
    mode === "bootstrap"
      ? bootstrapConnection(env)
      : runtimeConnection(env);
  const runtimeRole = optionalIdentifier(env.TANDEM_PG_RUNTIME_ROLE);
  let pool = options.pool || createPool(connection.connectionString, env);
  let ownsPool = !options.pool;
  if (mode === "bootstrap") {
    try {
      await applyDistributedSchema(pool, {
        runtimeRole,
        runtimeRolePassword: String(
          env.TANDEM_PG_RUNTIME_PASSWORD || "",
        ),
        tableOwner: optionalIdentifier(env.TANDEM_PG_TABLE_OWNER),
      });
    } catch (error) {
      if (ownsPool) await pool.end().catch(() => {});
      throw error;
    }
  } else {
    try {
      await assertDistributedSchemaReady(pool);
    } catch (error) {
      if (ownsPool) await pool.end().catch(() => {});
      throw error;
    }
  }
  const store = new PostgresWorkflowStore({
    pool,
    now: options.now,
  });
  return {
    store,
    kind: "postgres",
    mode,
    close: async () => {
      if (ownsPool) await pool.end();
    },
  };
}

export async function assertDistributedSchemaReady(
  pool,
  expectedVersion = DISTRIBUTED_SCHEMA_VERSION,
) {
  let result;
  try {
    result = await pool.query(
      `SELECT COALESCE(MAX(version), 0) AS schema_version
       FROM distributed_schema_migrations`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `PostgreSQL distributed schema is not ready: ${message}`,
      { cause: error },
    );
  }
  const actualVersion = Number(result.rows?.[0]?.schema_version || 0);
  if (actualVersion !== expectedVersion) {
    throw new Error(
      `PostgreSQL distributed schema version ${actualVersion} is not compatible with runtime version ${expectedVersion}; run the bootstrap service before starting request-serving processes.`,
    );
  }
  return actualVersion;
}

function bootstrapConnection(env) {
  if (
    String(env.TANDEM_PG_RUNTIME_URL || "").trim() ||
    String(env.TANDEM_DATABASE_URL || env.DATABASE_URL || "").trim()
  ) {
    throw new Error(
      "PostgreSQL bootstrap must not receive runtime or legacy database URLs.",
    );
  }
  const connectionString = String(
    env.TANDEM_PG_MIGRATION_URL || "",
  ).trim();
  if (!connectionString) {
    throw new Error(
      "TANDEM_STORE=postgres bootstrap requires TANDEM_PG_MIGRATION_URL.",
    );
  }
  const runtimeRole = String(env.TANDEM_PG_RUNTIME_ROLE || "").trim();
  const runtimePassword = String(env.TANDEM_PG_RUNTIME_PASSWORD || "");
  if (!runtimeRole || !runtimePassword) {
    throw new Error(
      "PostgreSQL bootstrap requires TANDEM_PG_RUNTIME_ROLE and TANDEM_PG_RUNTIME_PASSWORD.",
    );
  }
  assertDistinctMigrationRole(connectionString, runtimeRole);
  return { connectionString };
}

function runtimeConnection(env) {
  if (
    String(env.TANDEM_PG_MIGRATION_URL || "").trim() ||
    String(env.TANDEM_DATABASE_URL || env.DATABASE_URL || "").trim()
  ) {
    throw new Error(
      "PostgreSQL runtime services must not receive migration or legacy database URLs.",
    );
  }
  const connectionString = String(
    env.TANDEM_PG_RUNTIME_URL || "",
  ).trim();
  if (!connectionString) {
    throw new Error(
      "TANDEM_STORE=postgres runtime requires TANDEM_PG_RUNTIME_URL.",
    );
  }
  assertRuntimeRoleBinding(connectionString, env);
  return { connectionString };
}

function assertRuntimeRoleBinding(connectionString, env) {
  const runtimeRole = optionalIdentifier(env.TANDEM_PG_RUNTIME_ROLE);
  if (!runtimeRole) {
    throw new Error(
      "PostgreSQL runtime requires TANDEM_PG_RUNTIME_ROLE.",
    );
  }
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("TANDEM_PG_RUNTIME_URL must be a valid PostgreSQL URL.");
  }
  const username = decodeURIComponent(url.username || "");
  if (username !== runtimeRole) {
    throw new Error(
      "TANDEM_PG_RUNTIME_URL username must equal TANDEM_PG_RUNTIME_ROLE.",
    );
  }
  const configuredPassword = String(
    env.TANDEM_PG_RUNTIME_PASSWORD || "",
  );
  if (
    configuredPassword &&
    configuredPassword !== decodeURIComponent(url.password || "")
  ) {
    throw new Error(
      "TANDEM_PG_RUNTIME_PASSWORD must match the password in TANDEM_PG_RUNTIME_URL.",
    );
  }
}

function assertDistinctMigrationRole(connectionString, runtimeRole) {
  let migrationRole;
  try {
    migrationRole = decodeURIComponent(
      new URL(connectionString).username || "",
    );
  } catch {
    throw new Error(
      "TANDEM_PG_MIGRATION_URL must be a valid PostgreSQL URL.",
    );
  }
  if (migrationRole === runtimeRole) {
    throw new Error(
      "The migration database role must differ from TANDEM_PG_RUNTIME_ROLE.",
    );
  }
}

function createPool(connectionString, env) {
  return new pg.Pool({
    connectionString,
    max: integer(env.TANDEM_PG_POOL_MAX, 1, 100, 20),
    connectionTimeoutMillis: integer(
      env.TANDEM_PG_CONNECT_TIMEOUT_MS,
      500,
      30_000,
      3_000,
    ),
    idleTimeoutMillis: integer(
      env.TANDEM_PG_IDLE_TIMEOUT_MS,
      1_000,
      120_000,
      30_000,
    ),
    statement_timeout: integer(
      env.TANDEM_PG_STATEMENT_TIMEOUT_MS,
      1_000,
      120_000,
      30_000,
    ),
  });
}

function integer(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function optionalIdentifier(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(text)) {
    throw new Error("A PostgreSQL role name is invalid.");
  }
  return text;
}
