import { createServer } from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { RuntimeMetrics } from "./metrics.mjs";
import { WorkerAgent } from "./worker-agent.mjs";

const envPath = path.resolve(process.cwd(), ".env");
if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

const metrics = new RuntimeMetrics({
  service: "tandem-worker",
  instanceId: String(
    process.env.TANDEM_WORKER_INSTANCE_ID ||
      process.env.HOSTNAME ||
      process.pid,
  ),
});
const worker = new WorkerAgent({
  controlUrl:
    process.env.TANDEM_WORKER_CONTROL_URL || "http://127.0.0.1:8787",
  workerToken: process.env.TANDEM_DISTRIBUTED_WORKER_TOKEN || "",
  internalToken: process.env.TANDEM_DISTRIBUTED_INTERNAL_TOKEN || "",
  repositoryUrl: process.env.TANDEM_REPOSITORY_URL || "",
  sandboxUrl: process.env.TANDEM_SANDBOX_BROKER_URL || "",
  capacity: integer(process.env.TANDEM_WORKER_CAPACITY, 1, 64, 2),
  roles: String(process.env.TANDEM_WORKER_ROLES || "")
    .split(",")
    .map((role) => role.trim())
    .filter(Boolean),
  leaseSeconds: integer(
    process.env.TANDEM_WORKER_LEASE_SECONDS,
    10,
    900,
    30,
  ),
  heartbeatIntervalMs: integer(
    process.env.TANDEM_WORKER_HEARTBEAT_INTERVAL_MS,
    1_000,
    60_000,
    5_000,
  ),
  shutdownTimeoutMs: integer(
    process.env.TANDEM_WORKER_SHUTDOWN_TIMEOUT_MS,
    1_000,
    120_000,
    15_000,
  ),
  metrics,
});

const port = integer(process.env.TANDEM_WORKER_METRICS_PORT, 1, 65_535, 9090);
const host =
  String(process.env.TANDEM_WORKER_METRICS_HOST || "0.0.0.0").trim() ||
  "0.0.0.0";
const server = createServer((request, response) => {
  if (request.url === "/metrics") {
    response.writeHead(200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(metrics.render());
    return;
  }
  if (request.url === "/healthz" || request.url === "/livez") {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ status: "ok", service: "tandem-worker" }));
    return;
  }
  response.writeHead(404, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ error: "Not found." }));
});

await worker.start();
server.listen(port, host, () => {
  console.log(`Tandem worker metrics listening on http://${host}:${port}`);
});

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Distributed worker received ${signal}; draining.`);
  await worker.stop();
  server.close(() => process.exit(0));
  setTimeout(() => {
    server.closeAllConnections?.();
    process.exit(1);
  }, 10_000).unref?.();
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
server.on("error", async (error) => {
  console.error("Worker metrics server failed to listen", error);
  await worker.stop();
  process.exit(1);
});

function integer(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
