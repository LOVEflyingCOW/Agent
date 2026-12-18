import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { assertDistributedConfiguration } from "./configuration.mjs";
import { createWorkflowStore } from "./store-factory.mjs";
import { createSandboxBroker } from "./sandbox-broker.mjs";

const envPath = path.resolve(process.cwd(), ".env");
if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

assertDistributedConfiguration("sandbox", process.env);

const port = integer(process.env.TANDEM_SANDBOX_BROKER_PORT, 1, 65_535, 8791);
const host =
  String(process.env.TANDEM_SANDBOX_BROKER_HOST || "0.0.0.0").trim() ||
  "0.0.0.0";
const snapshotRoot = path.resolve(
  process.env.TANDEM_SANDBOX_SNAPSHOTS ||
    path.join(process.cwd(), "server", "data", "sandbox-snapshots"),
);
const workRoot = path.resolve(
  process.env.TANDEM_SANDBOX_WORK ||
    path.join(process.cwd(), ".tandem", "sandbox-work"),
);
mkdirSync(snapshotRoot, { recursive: true });
mkdirSync(workRoot, { recursive: true });

const allowedImages = String(
  process.env.TANDEM_SANDBOX_ALLOWED_IMAGES || "",
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const { store, close: closeStore } = await createWorkflowStore({
  mode: "runtime",
  component: "sandbox",
});
const broker = createSandboxBroker({
  store,
  internalToken: String(
    process.env.TANDEM_DISTRIBUTED_INTERNAL_TOKEN || "",
  ),
  snapshotRoot,
  workRoot,
  volumeName: String(process.env.TANDEM_SANDBOX_VOLUME_NAME || "").trim(),
  allowedImages,
  runtime: String(process.env.TANDEM_SANDBOX_RUNTIME || "docker"),
  maxFiles: integer(process.env.TANDEM_SANDBOX_MAX_FILES, 1, 100_000, 2_000),
  maxSnapshotBytes: integer(
    process.env.TANDEM_SANDBOX_MAX_BYTES,
    1024 * 1024,
    2 * 1024 * 1024 * 1024,
    128 * 1024 * 1024,
  ),
});

const server = broker.app.listen(port, host, () => {
  console.log(`Tandem sandbox broker listening on http://${host}:${port}`);
});

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Sandbox broker received ${signal}.`);
  await broker.close();
  const timer = setTimeout(() => server.closeAllConnections?.(), 10_000);
  timer.unref?.();
  server.close(async () => {
    clearTimeout(timer);
    await closeStore();
    process.exit(0);
  });
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
server.on("error", async (error) => {
  console.error("Sandbox broker failed to listen", error);
  await broker.close();
  await closeStore();
  process.exit(1);
});

function integer(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
