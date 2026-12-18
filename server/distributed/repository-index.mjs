import { existsSync } from "node:fs";
import path from "node:path";
import { assertDistributedConfiguration } from "./configuration.mjs";
import { createWorkflowStore } from "./store-factory.mjs";
import { createRepositoryAuthority } from "./repository-authority.mjs";

const envPath = path.resolve(process.cwd(), ".env");
if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

assertDistributedConfiguration("repository", process.env);

const port = integer(process.env.TANDEM_REPOSITORY_PORT, 1, 65_535, 8790);
const host =
  String(process.env.TANDEM_REPOSITORY_HOST || "0.0.0.0").trim() ||
  "0.0.0.0";
const rootDirectory = path.resolve(
  process.env.TANDEM_REPOSITORY_ROOT ||
    path.join(process.cwd(), "server", "data", "repositories"),
);
const transactionRoot = path.resolve(
  process.env.TANDEM_REPOSITORY_TRANSACTIONS ||
    path.join(process.cwd(), "server", "data", "transactions"),
);
const internalToken = String(
  process.env.TANDEM_DISTRIBUTED_INTERNAL_TOKEN || "",
);
const { store, close: closeStore } = await createWorkflowStore({
  mode: "runtime",
  component: "repository",
});
const authority = createRepositoryAuthority({
  store,
  internalToken,
  rootDirectory,
  transactionRoot,
  maxConcurrentApplies: integer(
    process.env.TANDEM_REPOSITORY_MAX_CONCURRENT,
    1,
    32,
    2,
  ),
});

const server = authority.app.listen(port, host, () => {
  console.log(`Tandem repository authority listening on http://${host}:${port}`);
});

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Repository authority received ${signal}.`);
  const timer = setTimeout(() => server.closeAllConnections?.(), 10_000);
  timer.unref?.();
  server.close(async () => {
    clearTimeout(timer);
    authority.close();
    await closeStore();
    process.exit(0);
  });
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
server.on("error", async (error) => {
  console.error("Repository authority failed to listen", error);
  authority.close();
  await closeStore();
  process.exit(1);
});

function integer(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
