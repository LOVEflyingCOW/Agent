import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  assertDistributedConfiguration,
  parseWorkspaceTokensJson,
} from "./configuration.mjs";
import { DISTRIBUTED_SCHEMA_VERSION } from "./schema.mjs";
import { createWorkflowStore } from "./store-factory.mjs";

test("production worker configuration does not require PostgreSQL access", () => {
  assert.doesNotThrow(() =>
    assertDistributedConfiguration("worker", {
      TANDEM_ENV: "production",
      TANDEM_STORE: "sqlite",
      TANDEM_DISTRIBUTED_WORKER_TOKEN: secret("worker"),
      TANDEM_DISTRIBUTED_INTERNAL_TOKEN: secret("internal"),
      TANDEM_WORKER_METRICS_TOKEN: secret("worker-metrics"),
    }),
  );
});

test("production runtime configuration requires a restricted runtime URL", () => {
  const env = productionApiEnv();
  delete env.TANDEM_PG_RUNTIME_ROLE;
  delete env.TANDEM_PG_RUNTIME_URL;
  delete env.TANDEM_PG_RUNTIME_PASSWORD;

  assert.throws(
    () => assertDistributedConfiguration("api", env),
    /TANDEM_PG_RUNTIME_ROLE and TANDEM_PG_RUNTIME_URL are required/,
  );
});

test("production runtime rejects migration and legacy database credentials", () => {
  for (const key of [
    "TANDEM_PG_MIGRATION_URL",
    "TANDEM_DATABASE_URL",
    "DATABASE_URL",
  ]) {
    const env = productionApiEnv();
    env[key] =
      "postgresql://migration:database_migration_password@db:5432/tandem";
    assert.throws(
      () => assertDistributedConfiguration("api", env),
      /must not receive migration or legacy database URLs/,
    );
  }
});

test("production runtime URL identity must match the runtime role and password", () => {
  const wrongRole = productionApiEnv();
  wrongRole.TANDEM_PG_RUNTIME_URL = wrongRole.TANDEM_PG_RUNTIME_URL.replace(
    "tandem_runtime:",
    "different_runtime:",
  );
  assert.throws(
    () => assertDistributedConfiguration("api", wrongRole),
    /username must equal TANDEM_PG_RUNTIME_ROLE/,
  );

  const wrongPassword = productionApiEnv();
  wrongPassword.TANDEM_PG_RUNTIME_PASSWORD = secret("different-password");
  assert.throws(
    () => assertDistributedConfiguration("api", wrongPassword),
    /must match the password in TANDEM_PG_RUNTIME_URL/,
  );
});

test("production bootstrap uses only migration credentials", () => {
  assert.doesNotThrow(() =>
    assertDistributedConfiguration("bootstrap", productionBootstrapEnv(), {
      storeMode: "bootstrap",
    }),
  );

  const runtimeUrl = productionBootstrapEnv();
  runtimeUrl.TANDEM_PG_RUNTIME_URL = productionApiEnv().TANDEM_PG_RUNTIME_URL;
  assert.throws(
    () =>
      assertDistributedConfiguration("bootstrap", runtimeUrl, {
        storeMode: "bootstrap",
      }),
    /must not receive runtime or legacy database URLs/,
  );

  const sameRole = productionBootstrapEnv();
  sameRole.TANDEM_PG_MIGRATION_URL =
    `postgresql://tandem_runtime:${encodeURIComponent(
      secret("migration"),
    )}@db:5432/tandem`;
  assert.throws(
    () =>
      assertDistributedConfiguration("bootstrap", sameRole, {
        storeMode: "bootstrap",
      }),
    /migration database role must be different/,
  );
});

test("production API accepts exactly one public-token strategy", () => {
  const single = productionApiEnv();
  assert.doesNotThrow(() =>
    assertDistributedConfiguration("api", single),
  );

  const mapped = productionApiEnv();
  delete mapped.TANDEM_DISTRIBUTED_PUBLIC_TOKEN;
  delete mapped.TANDEM_DISTRIBUTED_WORKSPACE_ID;
  const workspaceTokens = {
    "ws-production-alpha": secret("workspace-alpha"),
  };
  assert.doesNotThrow(() =>
    assertDistributedConfiguration("api", mapped, { workspaceTokens }),
  );

  assert.throws(
    () =>
      assertDistributedConfiguration("api", productionApiEnv(), {
        workspaceTokens,
      }),
    /exactly one of TANDEM_DISTRIBUTED_PUBLIC_TOKEN or TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON/,
  );
});

test("production API rejects reused public, internal, and metrics secrets", () => {
  const env = productionApiEnv();
  const reused = secret("shared");
  env.TANDEM_DISTRIBUTED_PUBLIC_TOKEN = reused;
  env.TANDEM_DISTRIBUTED_INTERNAL_TOKEN = reused;
  assert.throws(
    () => assertDistributedConfiguration("api", env),
    /Public, internal, and metrics tokens must be distinct/,
  );
});

test("workspace token JSON rejects invalid, empty, and reused tokens", () => {
  assert.throws(
    () => parseWorkspaceTokensJson('{"bad":"secret"}'),
    /invalid workspace ID/,
  );
  assert.throws(
    () => parseWorkspaceTokensJson('{"ws-valid-empty":""}'),
    /empty token/,
  );

  const token = secret("reused");
  assert.throws(
    () =>
      parseWorkspaceTokensJson(
        JSON.stringify({
          "ws-production-a": token,
          "ws-production-b": token,
        }),
      ),
    /must not reuse a token across workspaces/,
  );
});

test("runtime store creation performs a read-only schema readiness check", async () => {
  const queries = [];
  const pool = {
    async query(sql) {
      queries.push(sql);
      return { rows: [{ schema_version: DISTRIBUTED_SCHEMA_VERSION }] };
    },
    async connect() {
      throw new Error("The readiness-only test must not enter a transaction.");
    },
  };
  const runtimePassword = secret("runtime-store");
  const { close, mode } = await createWorkflowStore({
    mode: "runtime",
    component: "store",
    pool,
    env: {
      TANDEM_STORE: "postgres",
      TANDEM_PG_RUNTIME_ROLE: "tandem_runtime",
      TANDEM_PG_RUNTIME_URL: `postgresql://tandem_runtime:${encodeURIComponent(
        runtimePassword,
      )}@db:5432/tandem`,
      TANDEM_PG_RUNTIME_PASSWORD: runtimePassword,
    },
  });
  await close();
  assert.equal(mode, "runtime");
  assert.equal(queries.length, 1);
  assert.match(queries[0], /SELECT COALESCE\(MAX\(version\)/);
  assert.doesNotMatch(queries[0], /CREATE|ALTER|GRANT|REVOKE/i);
});

test("bootstrap store creation is the only migration and role-provisioning path", async () => {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(String(sql));
      if (/SELECT 1 FROM pg_roles/.test(sql)) {
        return { rows: [] };
      }
      if (/SELECT current_schema\(\)/.test(sql)) {
        return { rows: [{ schema: "public" }] };
      }
      if (/SELECT current_user AS role/.test(sql)) {
        return { rows: [{ role: "tandem" }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const pool = {
    async connect() {
      return client;
    },
    async end() {},
  };
  const runtimePassword = secret("bootstrap-runtime");
  const { close, mode } = await createWorkflowStore({
    mode: "bootstrap",
    component: "store",
    pool,
    env: {
      TANDEM_STORE: "postgres",
      TANDEM_PG_MIGRATION_URL: `postgresql://tandem:${encodeURIComponent(
        secret("migration"),
      )}@db:5432/tandem`,
      TANDEM_PG_RUNTIME_ROLE: "tandem_runtime",
      TANDEM_PG_RUNTIME_PASSWORD: runtimePassword,
    },
  });
  await close();
  assert.equal(mode, "bootstrap");
  assert.ok(queries.some((sql) => /CREATE ROLE/.test(sql)));
  assert.ok(queries.some((sql) => /CREATE TABLE IF NOT EXISTS/.test(sql)));
  assert.ok(!queries.some((sql) => /MAX\(version\)/.test(sql)));
});

function productionApiEnv() {
  const runtimePassword = secret("database-runtime");
  return {
    TANDEM_ENV: "production",
    TANDEM_STORE: "postgres",
    TANDEM_PG_RUNTIME_URL: `postgresql://tandem_runtime:${encodeURIComponent(
      runtimePassword,
    )}@db:5432/tandem`,
    TANDEM_PG_RUNTIME_ROLE: "tandem_runtime",
    TANDEM_PG_RUNTIME_PASSWORD: runtimePassword,
    TANDEM_DISTRIBUTED_PUBLIC_TOKEN: secret("public"),
    TANDEM_DISTRIBUTED_INTERNAL_TOKEN: secret("internal"),
    TANDEM_DISTRIBUTED_METRICS_TOKEN: secret("metrics"),
    TANDEM_DISTRIBUTED_WORKSPACE_ID: "ws-production",
  };
}

function productionBootstrapEnv() {
  return {
    TANDEM_ENV: "production",
    TANDEM_STORE: "postgres",
    TANDEM_PG_MIGRATION_URL: `postgresql://tandem:${encodeURIComponent(
      secret("database-migration"),
    )}@db:5432/tandem`,
    TANDEM_PG_RUNTIME_ROLE: "tandem_runtime",
    TANDEM_PG_RUNTIME_PASSWORD: secret("database-runtime"),
    TANDEM_DISTRIBUTED_INTERNAL_TOKEN: secret("internal"),
  };
}

function secret(label) {
  return `${label}-${randomBytes(32).toString("base64url")}`;
}
