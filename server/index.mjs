import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTandemApi } from "./app.mjs";
import { resolveProviderConfig } from "./provider.mjs";

const envPath = path.resolve(process.cwd(), ".env");
if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

const port = Number(process.env.PORT || 8787);
const host = String(process.env.HOST || "127.0.0.1").trim() || "127.0.0.1";
const listenBacklog = clampInteger(
  process.env.TANDEM_LISTEN_BACKLOG,
  128,
  65_535,
  511,
);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const api = createTandemApi({
  rootDirectory: path.resolve(__dirname, ".."),
});
let shuttingDown = false;
let housekeepingTimer = null;
let shutdownTimer = null;

const runHousekeeping = (source) => {
  try {
    const result = api.runHousekeeping();
    if (source === "startup") {
      console.log("Tandem housekeeping completed", result);
    }
  } catch (error) {
    console.error(`Tandem housekeeping failed (${source})`, error);
  }
};

try {
  runHousekeeping("startup");
} catch (error) {
  console.error("Tandem startup housekeeping failed", error);
}

const housekeepingIntervalMs = clampInteger(
  process.env.TANDEM_HOUSEKEEPING_INTERVAL_MS,
  60_000,
  24 * 60 * 60 * 1000,
  60 * 60 * 1000,
);
housekeepingTimer = setInterval(
  () => runHousekeeping("scheduled"),
  housekeepingIntervalMs,
);
housekeepingTimer.unref?.();

const server = api.app.listen(port, host, listenBacklog, () => {
  const provider = resolveProviderConfig(process.env);
  const mode =
    provider.mode === "live"
      ? `live: ${provider.providerLabel} / ${provider.model}`
      : "demo: deterministic runtime";
  console.log(`Tandem API listening on http://${host}:${port} (${mode})`);
});

const finishShutdown = async (exitCode) => {
  if (!shuttingDown) return;
  if (shutdownTimer) clearTimeout(shutdownTimer);
  housekeepingTimer && clearInterval(housekeepingTimer);
  try {
    await api.close();
  } catch (error) {
    console.error("Tandem API cleanup failed", error);
    exitCode = 1;
  }
  process.exit(exitCode);
};

const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Tandem API received ${signal}; draining connections.`);
  const timeoutMs = clampInteger(
    process.env.TANDEM_SHUTDOWN_TIMEOUT_MS,
    1_000,
    60_000,
    10_000,
  );
  shutdownTimer = setTimeout(() => {
    console.error(`Tandem API shutdown exceeded ${timeoutMs} ms; forcing close.`);
    server.closeAllConnections?.();
    finishShutdown(1);
  }, timeoutMs);
  shutdownTimer.unref?.();
  server.close((error) => finishShutdown(error ? 1 : 0));
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

server.on("error", (error) => {
  console.error("Tandem API failed to listen", error);
  finishShutdown(1);
});

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
