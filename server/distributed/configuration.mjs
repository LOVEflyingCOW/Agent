const PLACEHOLDER_PATTERN =
  /(?:change[-_ ]?before|replace[-_ ]?with|placeholder|example|local[-_ ]?only|tandem_local|dev[-_])/i;

export function isProductionEnvironment(env = process.env) {
  return (
    String(env.TANDEM_ENV || "").trim().toLowerCase() === "production" ||
    String(env.NODE_ENV || "").trim().toLowerCase() === "production"
  );
}

export function parseWorkspaceTokensJson(value) {
  const text = String(value || "").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      "TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON must be a JSON object mapping workspace IDs to bearer tokens.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON must be a JSON object.",
    );
  }
  const result = {};
  const tokens = new Set();
  for (const [workspaceId, tokenValue] of Object.entries(parsed)) {
    const token = String(tokenValue || "").trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,119}$/.test(workspaceId)) {
      throw new Error(
        "TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON contains an invalid workspace ID.",
      );
    }
    if (!token) {
      throw new Error(
        "TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON contains an empty token.",
      );
    }
    if (tokens.has(token)) {
      throw new Error(
        "TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON must not reuse a token across workspaces.",
      );
    }
    tokens.add(token);
    result[workspaceId] = token;
  }
  return result;
}

export function assertDistributedConfiguration(component, env, options = {}) {
  if (!isProductionEnvironment(env)) return;
  const errors = [];
  const store = String(env.TANDEM_STORE || "sqlite").trim().toLowerCase();
  const storeMode =
    options.storeMode || (component === "bootstrap" ? "bootstrap" : "runtime");
  const databaseComponents = new Set([
    "api",
    "bootstrap",
    "repository",
    "sandbox",
    "store",
  ]);

  if (databaseComponents.has(component)) {
    if (store !== "postgres") {
      errors.push("TANDEM_STORE must be postgres in production.");
    }
    const runtimeRole = String(env.TANDEM_PG_RUNTIME_ROLE || "").trim();

    if (storeMode === "bootstrap") {
      const migrationUrl = String(env.TANDEM_PG_MIGRATION_URL || "").trim();
      if (!migrationUrl) {
        errors.push(
          "TANDEM_PG_MIGRATION_URL is required for production bootstrap.",
        );
      } else {
        assertSecurePostgresUrl(
          migrationUrl,
          "TANDEM_PG_MIGRATION_URL",
          errors,
        );
      }
      if (!runtimeRole) {
        errors.push(
          "TANDEM_PG_RUNTIME_ROLE is required for production bootstrap.",
        );
      }
      requireStrongSecret(env, "TANDEM_PG_RUNTIME_PASSWORD", errors);
      if (hasLegacyDatabaseCredential(env) || env.TANDEM_PG_RUNTIME_URL) {
        errors.push(
          "Production bootstrap must use the migration URL and must not receive runtime or legacy database URLs.",
        );
      }
      assertMigrationRoleIsDistinct(
        migrationUrl,
        runtimeRole,
        errors,
      );
    } else if (storeMode === "runtime") {
      const runtimeUrl = String(env.TANDEM_PG_RUNTIME_URL || "").trim();
      if (!runtimeRole || !runtimeUrl) {
        errors.push(
          "TANDEM_PG_RUNTIME_ROLE and TANDEM_PG_RUNTIME_URL are required in production.",
        );
      } else {
        assertRuntimeCredentialBinding(runtimeUrl, runtimeRole, env, errors);
      }
      if (
        env.TANDEM_PG_MIGRATION_URL ||
        hasLegacyDatabaseCredential(env)
      ) {
        errors.push(
          "Production runtime services must not receive migration or legacy database URLs.",
        );
      }
    } else {
      errors.push("The distributed store mode must be bootstrap or runtime.");
    }
  }

  if (component === "api") {
    requireStrongSecret(env, "TANDEM_DISTRIBUTED_INTERNAL_TOKEN", errors);
    requireStrongSecret(env, "TANDEM_DISTRIBUTED_METRICS_TOKEN", errors);
    if (env.TANDEM_DISTRIBUTED_ALLOW_ANONYMOUS === "1") {
      errors.push(
        "TANDEM_DISTRIBUTED_ALLOW_ANONYMOUS cannot be enabled in production.",
      );
    }
    const workspaceTokens = options.workspaceTokens || {};
    const hasPublicToken = Boolean(
      String(env.TANDEM_DISTRIBUTED_PUBLIC_TOKEN || "").trim(),
    );
    const hasWorkspaceTokens = Object.keys(workspaceTokens).length > 0;
    if (hasPublicToken === hasWorkspaceTokens) {
      errors.push(
        "Set exactly one of TANDEM_DISTRIBUTED_PUBLIC_TOKEN or TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON in production.",
      );
    } else if (hasPublicToken) {
      requireStrongSecret(env, "TANDEM_DISTRIBUTED_PUBLIC_TOKEN", errors);
    }
    const defaultWorkspaceId = String(
      env.TANDEM_DISTRIBUTED_WORKSPACE_ID || "",
    ).trim();
    if (!defaultWorkspaceId && !Object.keys(workspaceTokens).length) {
      errors.push(
        "Set TANDEM_DISTRIBUTED_WORKSPACE_ID or TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON in production.",
      );
    }
    for (const [workspaceId, token] of Object.entries(workspaceTokens)) {
      if (!workspaceId || !isStrongSecret(token)) {
        errors.push(
          "Every workspace token map entry must use a strong token of at least 32 characters.",
        );
        break;
      }
    }
  }

  if (component === "worker") {
    requireStrongSecret(env, "TANDEM_DISTRIBUTED_WORKER_TOKEN", errors);
    requireStrongSecret(env, "TANDEM_DISTRIBUTED_INTERNAL_TOKEN", errors);
    requireStrongSecret(env, "TANDEM_WORKER_METRICS_TOKEN", errors);
  }

  if (component === "repository" || component === "sandbox" || component === "bootstrap") {
    requireStrongSecret(env, "TANDEM_DISTRIBUTED_INTERNAL_TOKEN", errors);
  }

  const apiSecrets = [
    env.TANDEM_DISTRIBUTED_PUBLIC_TOKEN,
    env.TANDEM_DISTRIBUTED_INTERNAL_TOKEN,
    env.TANDEM_DISTRIBUTED_METRICS_TOKEN,
    ...Object.values(options.workspaceTokens || {}),
  ]
    .map((value) => String(value || ""))
    .filter(Boolean);
  if (component === "api" && new Set(apiSecrets).size !== apiSecrets.length) {
    errors.push(
      "Public, internal, and metrics tokens must be distinct in production.",
    );
  }

  if (errors.length) {
    throw new Error(
      `Distributed ${component} production configuration is unsafe:\n- ${errors.join("\n- ")}`,
    );
  }
}

export function isStrongSecret(value) {
  const text = String(value || "").trim();
  return text.length >= 32 && !PLACEHOLDER_PATTERN.test(text);
}

function requireStrongSecret(env, name, errors) {
  if (!isStrongSecret(env[name])) {
    errors.push(
      `${name} must be a non-placeholder secret of at least 32 characters.`,
    );
  }
}

function assertSecurePostgresUrl(value, name, errors) {
  let url;
  try {
    url = new URL(value);
  } catch {
    errors.push(`${name} must be a valid PostgreSQL URL.`);
    return null;
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    errors.push(`${name} must use the postgres or postgresql protocol.`);
  }
  let username;
  let password;
  try {
    username = decodeURIComponent(url.username || "");
    password = decodeURIComponent(url.password || "");
  } catch {
    errors.push(`${name} contains invalid URL encoding.`);
    return null;
  }
  if (!username) {
    errors.push(`${name} must contain a database username.`);
  }
  if (!isStrongSecret(password)) {
    errors.push(
      `${name} must contain a non-placeholder database password of at least 32 characters.`,
    );
  }
  return url;
}

function assertRuntimeCredentialBinding(
  runtimeUrl,
  runtimeRole,
  env,
  errors,
) {
  const url = assertSecurePostgresUrl(
    runtimeUrl,
    "TANDEM_PG_RUNTIME_URL",
    errors,
  );
  if (!url) return;
  let username;
  let password;
  try {
    username = decodeURIComponent(url.username || "");
    password = decodeURIComponent(url.password || "");
  } catch {
    errors.push("TANDEM_PG_RUNTIME_URL contains invalid URL encoding.");
    return;
  }
  if (username !== runtimeRole) {
    errors.push(
      "TANDEM_PG_RUNTIME_URL username must equal TANDEM_PG_RUNTIME_ROLE.",
    );
  }
  const configuredPassword = String(
    env.TANDEM_PG_RUNTIME_PASSWORD || "",
  );
  if (configuredPassword) {
    if (!isStrongSecret(configuredPassword)) {
      errors.push(
        "TANDEM_PG_RUNTIME_PASSWORD must be a non-placeholder secret of at least 32 characters.",
      );
    }
    if (configuredPassword !== password) {
      errors.push(
        "TANDEM_PG_RUNTIME_PASSWORD must match the password in TANDEM_PG_RUNTIME_URL.",
      );
    }
  }
}

function assertMigrationRoleIsDistinct(migrationUrl, runtimeRole, errors) {
  if (!migrationUrl || !runtimeRole) return;
  let migrationRole;
  try {
    migrationRole = decodeURIComponent(new URL(migrationUrl).username || "");
  } catch {
    return;
  }
  if (migrationRole === runtimeRole) {
    errors.push(
      "The migration database role must be different from TANDEM_PG_RUNTIME_ROLE.",
    );
  }
}

function hasLegacyDatabaseCredential(env) {
  return Boolean(
    String(env.TANDEM_DATABASE_URL || env.DATABASE_URL || "").trim(),
  );
}
