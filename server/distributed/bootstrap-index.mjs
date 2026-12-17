import { existsSync } from "node:fs";
import path from "node:path";
import {
  bootstrapDistributed,
  parseBootstrapWorkers,
} from "./bootstrap.mjs";
import { createWorkflowStore } from "./store-factory.mjs";

const envPath = path.resolve(process.cwd(), ".env");
if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

if (process.env.TANDEM_DISTRIBUTED_BOOTSTRAP !== "1") {
  throw new Error(
    "Set TANDEM_DISTRIBUTED_BOOTSTRAP=1 to acknowledge fixture bootstrap.",
  );
}

const workers = parseBootstrapWorkers(
  process.env.TANDEM_BOOTSTRAP_WORKERS_JSON,
);
const { store, kind, close } = await createWorkflowStore();
try {
  const result = await bootstrapDistributed({
    store,
    workspaceId:
      process.env.TANDEM_BOOTSTRAP_WORKSPACE_ID || "ws-distributed-demo",
    workspaceName:
      process.env.TANDEM_BOOTSTRAP_WORKSPACE_NAME ||
      "Distributed Agent Workspace",
    repositoryKey:
      process.env.TANDEM_BOOTSTRAP_REPOSITORY_KEY ||
      "distributed-agent-workspace",
    workers,
  });
  console.log(
    JSON.stringify(
      {
        status: "bootstrapped",
        store: kind,
        workspace: result.workspace,
        workers: result.workers,
      },
      null,
      2,
    ),
  );
} finally {
  await close();
}
