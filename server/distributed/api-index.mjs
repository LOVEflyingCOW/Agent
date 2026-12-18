import { existsSync } from "node:fs";
import path from "node:path";
import {
  assertDistributedConfiguration,
  parseWorkspaceTokensJson,
} from "./configuration.mjs";
import { WorkflowEventHub } from "./event-hub.mjs";
import { createDistributedHttpApp } from "./http-api.mjs";
import { LeaseReconciler } from "./lease-reconciler.mjs";
import { RuntimeMetrics } from "./metrics.mjs";
import { createWorkflowStore } from "./store-factory.mjs";

const envPath = path.resolve(process.cwd(), ".env");
if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

const port = integer(process.env.TANDEM_DISTRIBUTED_API_PORT, 1, 65_535, 8787);
const host =
  String(process.env.TANDEM_DISTRIBUTED_API_HOST || "0.0.0.0").trim() ||
  "0.0.0.0";
const publicToken = String(
  process.env.TANDEM_DISTRIBUTED_PUBLIC_TOKEN || "",
);
const metricsToken = String(
  process.env.TANDEM_DISTRIBUTED_METRICS_TOKEN || "",
);
const workspaceTokens = parseWorkspaceTokensJson(
  process.env.TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON,
);
if (publicToken && Object.keys(workspaceTokens).length) {
  throw new Error(
    "Set either TANDEM_DISTRIBUTED_PUBLIC_TOKEN or TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON, not both.",
  );
}
const allowAnonymous =
  process.env.TANDEM_DISTRIBUTED_ALLOW_ANONYMOUS === "1";
assertDistributedConfiguration("api", process.env, { workspaceTokens });
if (
  !publicToken &&
  !Object.keys(workspaceTokens).length &&
  !allowAnonymous
) {
  throw new Error(
    "Set TANDEM_DISTRIBUTED_PUBLIC_TOKEN, TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON, or explicitly enable anonymous development access.",
  );
}

const metrics = new RuntimeMetrics({
  service: "tandem-api",
  instanceId:
    process.env.TANDEM_DISTRIBUTED_INSTANCE_ID ||
    process.env.HOSTNAME ||
    process.pid,
});
const { store, kind, close: closeStore } = await createWorkflowStore({
  mode: "runtime",
  component: "api",
});
const eventHub = new WorkflowEventHub({
  store,
  metrics,
  pollIntervalMs: integer(
    process.env.TANDEM_EVENT_HUB_POLL_INTERVAL_MS,
    25,
    5_000,
    150,
  ),
  batchSize: integer(
    process.env.TANDEM_EVENT_HUB_BATCH_SIZE,
    1,
    2_000,
    500,
  ),
});
const leaseReconciler = new LeaseReconciler({
  store,
  metrics,
  intervalMs: integer(
    process.env.TANDEM_LEASE_RECONCILE_INTERVAL_MS,
    250,
    300_000,
    15_000,
  ),
  workspaceLimit: integer(
    process.env.TANDEM_LEASE_RECONCILE_WORKSPACE_LIMIT,
    1,
    500,
    100,
  ),
  attemptBatchSize: integer(
    process.env.TANDEM_LEASE_RECONCILE_ATTEMPT_BATCH,
    1,
    500,
    100,
  ),
});
const app = createDistributedHttpApp({
  store,
  eventHub,
  metrics,
  publicToken,
  metricsToken,
  internalToken: String(
    process.env.TANDEM_DISTRIBUTED_INTERNAL_TOKEN || "",
  ),
  workspaceTokens,
  allowAnonymous,
  defaultWorkspaceId: String(
    process.env.TANDEM_DISTRIBUTED_WORKSPACE_ID || "",
  ),
  maxStreams: integer(
    process.env.TANDEM_DISTRIBUTED_MAX_STREAMS,
    1,
    100_000,
    1_000,
  ),
  maxEventBatch: integer(
    process.env.TANDEM_EVENT_HUB_BATCH_SIZE,
    1,
    2_000,
    500,
  ),
  rateLimitDisabled:
    process.env.TANDEM_DISTRIBUTED_RATE_LIMIT_DISABLED === "1",
  rateLimits: {
    reads: {
      limit: integer(
        process.env.TANDEM_DISTRIBUTED_RATE_READ_LIMIT,
        1,
        1_000_000,
        600,
      ),
      windowMs: integer(
        process.env.TANDEM_DISTRIBUTED_RATE_READ_WINDOW_MS,
        1_000,
        86_400_000,
        60_000,
      ),
    },
    writes: {
      limit: integer(
        process.env.TANDEM_DISTRIBUTED_RATE_WRITE_LIMIT,
        1,
        1_000_000,
        120,
      ),
      windowMs: integer(
        process.env.TANDEM_DISTRIBUTED_RATE_WRITE_WINDOW_MS,
        1_000,
        86_400_000,
        60_000,
      ),
    },
    streams: {
      limit: integer(
        process.env.TANDEM_DISTRIBUTED_RATE_STREAM_LIMIT,
        1,
        1_000_000,
        60,
      ),
      windowMs: integer(
        process.env.TANDEM_DISTRIBUTED_RATE_STREAM_WINDOW_MS,
        1_000,
        86_400_000,
        60_000,
      ),
    },
  },
});

const server = app.listen(port, host, () => {
  console.log(
    `Tandem distributed API listening on http://${host}:${port} using ${kind}.`,
  );
});
eventHub.start();
leaseReconciler.start();

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Distributed API received ${signal}; draining.`);
  const timer = setTimeout(() => {
    server.closeAllConnections?.();
  }, 10_000);
  timer.unref?.();
  await leaseReconciler.stop();
  await eventHub.stop();
  server.close(async () => {
    clearTimeout(timer);
    await closeStore();
    process.exit(0);
  });
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
server.on("error", async (error) => {
  console.error("Distributed API failed to listen", error);
  await leaseReconciler.stop();
  await eventHub.stop();
  await closeStore();
  process.exit(1);
});

function integer(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
