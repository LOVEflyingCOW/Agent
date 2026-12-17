import path from "node:path";
import pg from "pg";
import { PostgresWorkflowStore } from "./postgres-workflow-store.mjs";
import { applyDistributedSchema } from "./schema.mjs";
import { SqliteWorkflowStore } from "./sqlite-workflow-store.mjs";

const SUPPORTED_STORES = new Set(["sqlite", "postgres"]);

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv;
 *   databasePath?: string;
 *   pool?: any;
 *   store?: any;
 *   now?: () => Date;
 * }} [options]
 */
export async function createWorkflowStore(options = {}) {
  const env = options.env || process.env;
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

  const connectionString = String(
    env.TANDEM_DATABASE_URL || env.DATABASE_URL || "",
  ).trim();
  if (!connectionString && !options.pool) {
    throw new Error(
      "TANDEM_STORE=postgres requires TANDEM_DATABASE_URL or an injected pool.",
    );
  }
  const pool =
    options.pool ||
    new pg.Pool({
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
  if (!options.pool) {
    await applyDistributedSchema(pool, {
      runtimeRole: optionalIdentifier(env.TANDEM_PG_RUNTIME_ROLE),
      tableOwner: optionalIdentifier(env.TANDEM_PG_TABLE_OWNER),
    });
  }
  const store = new PostgresWorkflowStore({
    pool,
    now: options.now,
  });
  return {
    store,
    kind: "postgres",
    close: async () => {
      if (!options.pool) await pool.end();
    },
  };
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
