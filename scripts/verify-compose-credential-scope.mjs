import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const result = spawnSync(
  "docker",
  ["compose", "config", "--format", "json"],
  {
    cwd: process.cwd(),
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    env: process.env,
    windowsHide: true,
  },
);
if (result.error) throw result.error;
if (result.status !== 0) {
  throw new Error(
    `docker compose config failed with exit code ${result.status}: ${result.stderr.trim()}`,
  );
}

const config = JSON.parse(result.stdout);
const services = config?.services;
assert.ok(services && typeof services === "object", "Compose services are missing.");

const runtimeServices = [
  "api-a",
  "api-b",
  "repository-authority",
  "sandbox-broker",
];
const workerServices = ["worker-a", "worker-b", "worker-c"];

for (const serviceName of runtimeServices) {
  const environment = requireEnvironment(services, serviceName);
  assert.ok(environment.TANDEM_PG_RUNTIME_URL, `${serviceName} is missing the runtime database URL.`);
  assert.ok(environment.TANDEM_PG_RUNTIME_ROLE, `${serviceName} is missing the runtime database role.`);
  assert.ok(
    !Object.hasOwn(environment, "TANDEM_PG_MIGRATION_URL"),
    `${serviceName} must not receive migration credentials.`,
  );
  assert.ok(
    !Object.hasOwn(environment, "TANDEM_PG_RUNTIME_PASSWORD"),
    `${serviceName} must not receive the provisioning password as a separate variable.`,
  );
}

const bootstrap = requireEnvironment(services, "bootstrap");
assert.ok(bootstrap.TANDEM_PG_MIGRATION_URL, "bootstrap is missing its migration URL.");
assert.ok(bootstrap.TANDEM_PG_RUNTIME_ROLE, "bootstrap is missing the runtime role name.");
assert.ok(
  bootstrap.TANDEM_PG_RUNTIME_PASSWORD,
  "bootstrap is missing the runtime role provisioning password.",
);
assert.ok(
  !Object.hasOwn(bootstrap, "TANDEM_PG_RUNTIME_URL"),
  "bootstrap must not receive a runtime URL.",
);

for (const serviceName of workerServices) {
  const environment = requireEnvironment(services, serviceName);
  for (const key of Object.keys(environment)) {
    assert.ok(
      ![
        "TANDEM_STORE",
        "TANDEM_PG_MIGRATION_URL",
        "TANDEM_PG_RUNTIME_URL",
        "TANDEM_PG_RUNTIME_ROLE",
        "TANDEM_PG_RUNTIME_PASSWORD",
        "TANDEM_DATABASE_URL",
        "DATABASE_URL",
        "POSTGRES_PASSWORD",
      ].includes(key),
      `${serviceName} must not receive database credential ${key}.`,
    );
  }
}

for (const [serviceName, service] of Object.entries(services)) {
  const environment = service?.environment;
  if (!environment || typeof environment !== "object") continue;
  if (serviceName !== "bootstrap") {
    assert.ok(
      !Object.hasOwn(environment, "TANDEM_PG_MIGRATION_URL"),
      `${serviceName} must not receive migration credentials.`,
    );
  }
  if (!runtimeServices.includes(serviceName)) {
    assert.ok(
      !Object.hasOwn(environment, "TANDEM_PG_RUNTIME_URL"),
      `${serviceName} must not receive the runtime database URL.`,
    );
  }
  if (!["api-a", "api-b"].includes(serviceName)) {
    assert.ok(
      !Object.hasOwn(environment, "TANDEM_MODEL_API_KEY"),
      `${serviceName} must not receive provider credentials.`,
    );
  }
}

console.log(
  JSON.stringify(
    {
      status: "passed",
      migrationCredentialServices: ["bootstrap"],
      runtimeDatabaseServices: runtimeServices,
      providers: {
        modelCredentialServices: ["api-a", "api-b"],
      },
      workersWithoutDatabaseCredentials: workerServices,
    },
    null,
    2,
  ),
);

function requireEnvironment(services, serviceName) {
  const environment = services[serviceName]?.environment;
  assert.ok(
    environment && typeof environment === "object",
    `${serviceName} has no environment configuration.`,
  );
  return environment;
}
