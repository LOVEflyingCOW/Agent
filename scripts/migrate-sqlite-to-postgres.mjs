#!/usr/bin/env node

import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  CURRENT_SCHEMA_VERSION,
} from "../server/migrations.mjs";

export const TABLE_ORDER = Object.freeze([
  "workspaces",
  "users",
  "workspace_members",
  "sessions",
  "audit_log",
  "usage_events",
  "workflow_runs",
  "knowledge_chunks",
  "agent_runs",
  "tool_traces",
  "repository_proposals",
  "specialist_executions",
  "handoffs",
  "agent_workflows",
  "agent_tasks",
  "agent_task_edges",
  "task_attempts",
  "run_events",
  "workers",
  "worker_signing_keys",
  "worker_attestation_challenges",
  "worker_attestations",
  "admission_leases",
  "user_mfa_totp",
  "mfa_recovery_codes",
  "mfa_login_challenges",
  "conversations",
  "conversation_messages",
  "planner_runs",
  "dead_letters",
  "provider_transitions",
  "external_metric_snapshots",
  "workspace_provider_state",
  "schema_migrations",
]);

const DEFAULT_SCHEMA = "tandem";
const DEFAULT_ROLLBACK_SCHEMA = "tandem_rollback";
const INSERT_BATCH_SIZE = 250;

export async function migrateSqliteToPostgres(options) {
  const sqlitePath = requireSqlitePath(options.sqlitePath);
  const database = openVerifiedDatabase(sqlitePath);
  let client = null;
  try {
    const plan = buildMigrationPlan(database);
    if (options.dryRun) {
      return {
        action: "dry-run",
        sqlitePath,
        schemaVersion: plan.schemaVersion,
        tables: plan.tables,
        indexes: plan.indexes,
      };
    }

    const databaseUrl = requireDatabaseUrl(options.databaseUrl);
    const schema = normalizeIdentifier(
      options.schema || DEFAULT_SCHEMA,
      "schema",
    );
    const rollbackSchema = normalizeIdentifier(
      options.rollbackSchema || DEFAULT_ROLLBACK_SCHEMA,
      "rollback schema",
    );
    if (schema === rollbackSchema) {
      throw new Error("The migration schema and rollback schema must differ.");
    }
    if (schema === "public" || rollbackSchema === "public") {
      throw new Error("Migration and rollback schemas cannot be public.");
    }

    const pg = options.pgModule || (await import("pg"));
    const Client = pg.Client || pg.default?.Client;
    if (!Client) throw new Error("The pg package did not expose Client.");
    client = new Client({
      connectionString: databaseUrl,
      application_name: "tandem-sqlite-migration",
    });
    await client.connect();

    if (options.verifyOnly) {
      const verification = await verifyPostgresCounts(
        client,
        schema,
        plan.tables,
      );
      return {
        action: "verify",
        schema,
        schemaVersion: plan.schemaVersion,
        tables: verification,
        verified: true,
      };
    }

    if (options.rollback) {
      await restoreRollbackSchema(client, schema, rollbackSchema);
      return { action: "rollback", schema, rollbackSchema };
    }
    if (options.dropRollback) {
      await dropRollbackSchema(client, rollbackSchema);
      return { action: "drop-rollback", rollbackSchema };
    }

    await client.query("BEGIN");
    try {
      await prepareTargetSchema(client, schema, rollbackSchema);
      await client.query(`SET LOCAL search_path TO ${quoteIdentifier(schema)}`);
      for (const table of plan.tables) {
        await client.query(table.createSql);
      }
      for (const index of plan.indexes) {
        await client.query(index.createSql);
      }
      for (const table of plan.tables) {
        await copyTableRows(client, database, table);
      }
      const verification = await verifyPostgresCounts(
        client,
        schema,
        plan.tables,
      );
      await resetIdentitySequences(client, schema, plan.tables);
      await client.query("COMMIT");
      return {
        action: "migrate",
        schema,
        rollbackSchema,
        schemaVersion: plan.schemaVersion,
        tables: verification,
        verified: true,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    database.close();
    await client?.end().catch(() => {});
  }
}

export function buildMigrationPlan(database) {
  verifySqliteSchema(database);
  const actualTables = database
    .prepare(
      `SELECT name
       FROM sqlite_master
       WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    )
    .all()
    .map((row) => row.name);
  const expected = new Set(TABLE_ORDER);
  const missing = TABLE_ORDER.filter((name) => !actualTables.includes(name));
  const unexpected = actualTables.filter((name) => !expected.has(name));
  if (missing.length || unexpected.length) {
    throw new Error(
      `SQLite table coverage mismatch. Missing: ${missing.join(", ") || "none"}. Unexpected: ${unexpected.join(", ") || "none"}.`,
    );
  }

  const tables = TABLE_ORDER.map((name) => {
    const row = database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
    if (!row?.sql) throw new Error(`SQLite table ${name} has no CREATE SQL.`);
    const columns = database
      .prepare(`PRAGMA table_info(${quoteIdentifier(name)})`)
      .all();
    const count = Number(
      database.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`).get()
        .count,
    );
    return {
      name,
      count,
      columns: columns.map((column) => column.name),
      identityColumn: /\bAUTOINCREMENT\b/i.test(row.sql) ? "id" : null,
      createSql: translateSqliteTableSql(row.sql),
    };
  });

  const indexes = database
    .prepare(
      `SELECT name, sql
       FROM sqlite_master
       WHERE type = 'index'
         AND sql IS NOT NULL
       ORDER BY name`,
    )
    .all()
    .map((row) => ({
      name: row.name,
      createSql: translateSqliteIndexSql(row.sql),
    }));

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    tables,
    indexes,
  };
}

export function translateSqliteTableSql(sql) {
  return String(sql)
    .replace(
      /\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/gi,
      "BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY",
    )
    .replace(/\bCOLLATE\s+NOCASE\b/gi, "")
    .replace(/\bINTEGER\b/gi, "BIGINT");
}

export function translateSqliteIndexSql(sql) {
  return String(sql).replace(/\bCOLLATE\s+NOCASE\b/gi, "");
}

function openVerifiedDatabase(sqlitePath) {
  const database = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    verifySqliteSchema(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function verifySqliteSchema(database) {
  const migrationTable = database
    .prepare(
      `SELECT name
       FROM sqlite_master
       WHERE type = 'table' AND name = 'schema_migrations'`,
    )
    .get();
  if (!migrationTable) {
    throw new Error("The source SQLite database has no schema_migrations table.");
  }
  const row = database
    .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
    .get();
  const version = Number(row?.version || 0);
  if (version !== CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `SQLite schema version ${version} is not migratable; expected ${CURRENT_SCHEMA_VERSION}.`,
    );
  }
  const integrity = database.prepare("PRAGMA integrity_check").get();
  const integrityValue = Object.values(integrity || {})[0];
  if (integrityValue !== "ok") {
    throw new Error(`SQLite integrity_check failed: ${String(integrityValue)}`);
  }
  const foreignKeys = database.prepare("PRAGMA foreign_key_check").all();
  if (foreignKeys.length) {
    throw new Error(
      `SQLite foreign_key_check found ${foreignKeys.length} violated relationship(s).`,
    );
  }
}

async function prepareTargetSchema(client, schema, rollbackSchema) {
  await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(rollbackSchema)} CASCADE`);
  const existing = await client.query(
    "SELECT 1 FROM information_schema.schemata WHERE schema_name = $1",
    [schema],
  );
  if (existing.rowCount) {
    await client.query(
      `ALTER SCHEMA ${quoteIdentifier(schema)} RENAME TO ${quoteIdentifier(rollbackSchema)}`,
    );
  }
  await client.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
}

async function copyTableRows(client, database, table) {
  if (!table.count) return;
  const selectColumns = table.columns.map(quoteIdentifier).join(", ");
  const rows = database
    .prepare(
      `SELECT ${selectColumns}
       FROM ${quoteIdentifier(table.name)}`,
    )
    .all();
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + INSERT_BATCH_SIZE);
    const values = [];
    const tuples = batch.map((row, rowIndex) => {
      const placeholders = table.columns.map((column, columnIndex) => {
        values.push(row[column] ?? null);
        return `$${rowIndex * table.columns.length + columnIndex + 1}`;
      });
      return `(${placeholders.join(", ")})`;
    });
    await client.query(
      `INSERT INTO ${quoteIdentifier(table.name)}
         (${table.columns.map(quoteIdentifier).join(", ")})
       VALUES ${tuples.join(", ")}`,
      values,
    );
  }
}

async function verifyPostgresCounts(client, schema, tables) {
  const verified = [];
  for (const table of tables) {
    const result = await client.query(
      `SELECT COUNT(*)::bigint AS count
       FROM ${quoteIdentifier(schema)}.${quoteIdentifier(table.name)}`,
    );
    const postgresCount = Number(result.rows[0].count);
    if (postgresCount !== table.count) {
      throw new Error(
        `Count mismatch for ${table.name}: SQLite=${table.count}, PostgreSQL=${postgresCount}.`,
      );
    }
    verified.push({ name: table.name, count: postgresCount });
  }
  return verified;
}

async function resetIdentitySequences(client, schema, tables) {
  for (const table of tables) {
    if (!table.identityColumn) continue;
    const relation = `${quoteIdentifier(schema)}.${quoteIdentifier(table.name)}`;
    const sequenceResult = await client.query(
      "SELECT pg_get_serial_sequence($1, $2) AS sequence",
      [relation, table.identityColumn],
    );
    const sequence = sequenceResult.rows[0]?.sequence;
    if (!sequence) continue;
    const maximum = await client.query(
      `SELECT COALESCE(MAX(${quoteIdentifier(table.identityColumn)}), 0)::bigint AS maximum
       FROM ${relation}`,
    );
    const copiedValue = String(maximum.rows[0].maximum);
    const hasRows = copiedValue !== "0";
    await client.query(
      "SELECT setval($1::regclass, $2::bigint, $3::boolean)",
      [sequence, hasRows ? copiedValue : "1", hasRows],
    );
  }
}

async function restoreRollbackSchema(client, schema, rollbackSchema) {
  await client.query("BEGIN");
  try {
    const rollback = await client.query(
      "SELECT 1 FROM information_schema.schemata WHERE schema_name = $1",
      [rollbackSchema],
    );
    if (!rollback.rowCount) {
      throw new Error(
        `Rollback schema ${rollbackSchema} does not exist; no restore is possible.`,
      );
    }
    const failedSchema = `${schema}_failed`;
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(failedSchema)} CASCADE`);
    const current = await client.query(
      "SELECT 1 FROM information_schema.schemata WHERE schema_name = $1",
      [schema],
    );
    if (current.rowCount) {
      await client.query(
        `ALTER SCHEMA ${quoteIdentifier(schema)} RENAME TO ${quoteIdentifier(failedSchema)}`,
      );
    }
    await client.query(
      `ALTER SCHEMA ${quoteIdentifier(rollbackSchema)} RENAME TO ${quoteIdentifier(schema)}`,
    );
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(failedSchema)} CASCADE`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function dropRollbackSchema(client, rollbackSchema) {
  await client.query("BEGIN");
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(rollbackSchema)} CASCADE`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

function normalizeIdentifier(value, label) {
  const identifier = String(value || "").trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(identifier)) {
    throw new Error(
      `${label} must match ^[a-z_][a-z0-9_]{0,62}$; received ${JSON.stringify(identifier)}.`,
    );
  }
  return identifier;
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function requireSqlitePath(value) {
  const sqlitePath = path.resolve(
    value ||
      process.env.TANDEM_SQLITE_PATH ||
      path.join(process.cwd(), "server", "data", "tandem.sqlite"),
  );
  if (!existsSync(sqlitePath)) {
    throw new Error(`SQLite database not found at ${sqlitePath}.`);
  }
  return sqlitePath;
}

function requireDatabaseUrl(value) {
  const databaseUrl = String(value || process.env.DATABASE_URL || "").trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL or --database-url is required.");
  }
  return databaseUrl;
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--verify-only") options.verifyOnly = true;
    else if (argument === "--rollback") options.rollback = true;
    else if (argument === "--drop-rollback") options.dropRollback = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--sqlite") options.sqlitePath = argv[++index];
    else if (argument === "--database-url") options.databaseUrl = argv[++index];
    else if (argument === "--schema") options.schema = argv[++index];
    else if (argument === "--rollback-schema") {
      options.rollbackSchema = argv[++index];
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  const actions = [
    options.dryRun,
    options.verifyOnly,
    options.rollback,
    options.dropRollback,
  ].filter(Boolean);
  if (actions.length > 1) {
    throw new Error("Choose only one migration action.");
  }
  return options;
}

function usage() {
  return [
    "Usage: node scripts/migrate-sqlite-to-postgres.mjs [options]",
    "",
    "One-way copy of the complete schema-version-11 SQLite database into PostgreSQL.",
    "The application runtime remains SQLite; this command does not switch ORM/runtime.",
    "",
    "Options:",
    "  --sqlite <path>           Source SQLite file (or TANDEM_SQLITE_PATH)",
    "  --database-url <url>      PostgreSQL URL (or DATABASE_URL)",
    "  --schema <name>           Target schema (default tandem)",
    "  --rollback-schema <name>  Previous target backup (default tandem_rollback)",
    "  --dry-run                 Validate SQLite and print the deterministic plan",
    "  --verify-only             Compare source and PostgreSQL table counts",
    "  --rollback                Restore the rollback schema as the target",
    "  --drop-rollback           Permanently remove the rollback schema",
    "  --help                    Print this help",
  ].join("\n");
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const result = await migrateSqliteToPostgres(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      })}\n`,
    );
    process.exitCode = 1;
  });
}
