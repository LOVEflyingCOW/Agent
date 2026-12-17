import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const provider = clean(process.env.TANDEM_DISTRIBUTED_MODEL_PROVIDER).toLowerCase();
const apiKey = clean(process.env.TANDEM_DISTRIBUTED_MODEL_API_KEY);
if (!provider || ["demo", "offline", "none"].includes(provider)) {
  throw new Error(
    "Set TANDEM_DISTRIBUTED_MODEL_PROVIDER to a live provider before checking credential scope.",
  );
}
if (!apiKey) {
  throw new Error(
    "TANDEM_DISTRIBUTED_MODEL_API_KEY is required for live-provider credential scope verification.",
  );
}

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

let config;
try {
  config = JSON.parse(result.stdout);
} catch {
  throw new Error("docker compose config did not return valid JSON.");
}

const services = config?.services;
assert.ok(services && typeof services === "object", "Compose services are missing.");
const apiServices = ["api-a", "api-b"];
for (const serviceName of apiServices) {
  const environment = services[serviceName]?.environment;
  assert.ok(
    environment && typeof environment === "object",
    `${serviceName} has no environment configuration.`,
  );
  assert.equal(
    environment.TANDEM_MODEL_PROVIDER,
    provider,
    `${serviceName} did not receive the live provider configuration.`,
  );
  assert.equal(
    environment.TANDEM_MODEL_API_KEY,
    apiKey,
    `${serviceName} did not receive the provider credential.`,
  );
}

for (const [serviceName, service] of Object.entries(services)) {
  if (apiServices.includes(serviceName)) continue;
  const environment = service?.environment;
  if (!environment || typeof environment !== "object") continue;
  assert.ok(
    !Object.hasOwn(environment, "TANDEM_MODEL_API_KEY"),
    `${serviceName} must not receive TANDEM_MODEL_API_KEY.`,
  );
}

console.log(
  JSON.stringify(
    {
      status: "passed",
      provider,
      credentialServices: apiServices,
      credentialIsolatedFromWorkers: true,
    },
    null,
    2,
  ),
);

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}
