import { createHash } from "node:crypto";

const WORKSPACE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,119}$/;
const WORKER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{32,256}$/;
const ALLOWED_ROLES = new Set([
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
]);

export async function bootstrapDistributed({
  store,
  workspaceId,
  workspaceName = "Distributed Agent Workspace",
  repositoryKey,
  workers,
}) {
  if (!store) throw new Error("The distributed bootstrap requires a store.");
  const normalizedWorkspaceId = requiredMatch(
    workspaceId,
    "workspaceId",
    WORKSPACE_PATTERN,
  );
  const workspace = await store.createWorkspace({
    id: normalizedWorkspaceId,
    name: requiredText(workspaceName, "workspaceName", 180),
    repositoryKey: requiredText(
      repositoryKey || normalizedWorkspaceId,
      "repositoryKey",
      128,
    ),
  });
  const specs = normalizeWorkers(workers);
  const bootstrappedWorkers = [];
  for (const spec of specs) {
    const worker = await store.createWorker({
      id: spec.id,
      workspaceId: normalizedWorkspaceId,
      name: spec.name,
      tokenHash: createHash("sha256").update(spec.token).digest("hex"),
      roles: spec.roles,
      sandboxMode: spec.sandboxMode,
      capacity: spec.capacity,
    });
    bootstrappedWorkers.push({
      id: worker.id,
      name: worker.name,
      roles: worker.roles,
      sandboxMode: worker.sandboxMode,
      capacity: worker.capacity,
    });
  }
  return {
    workspace,
    workers: bootstrappedWorkers,
  };
}

export function parseBootstrapWorkers(value, env = process.env) {
  let parsed;
  if (value) {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error("TANDEM_BOOTSTRAP_WORKERS_JSON must be valid JSON.");
    }
  } else {
    parsed = ["A", "B", "C"].map((suffix) => ({
      id: `worker-${suffix.toLowerCase()}`,
      name: `Distributed worker ${suffix}`,
      tokenEnv: `TANDEM_DISTRIBUTED_WORKER_${suffix}_TOKEN`,
      roles: ["researcher", "coder", "reviewer", "synthesizer"],
      capacity: 2,
      sandboxMode: "container",
    }));
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Bootstrap workers must be a JSON array.");
  }
  return parsed.map((worker, index) => {
    const token =
      worker?.token ||
      (worker?.tokenEnv ? env[String(worker.tokenEnv)] : "");
    return {
      id: worker?.id || `worker-${index + 1}`,
      name: worker?.name || `Distributed worker ${index + 1}`,
      token,
      roles: worker?.roles,
      capacity: worker?.capacity,
      sandboxMode: worker?.sandboxMode,
    };
  });
}

function normalizeWorkers(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    throw new Error("Bootstrap workers must contain 1-32 entries.");
  }
  const ids = new Set();
  const tokenHashes = new Set();
  return value.map((worker, index) => {
    const id = requiredMatch(
      worker?.id,
      `workers[${index}].id`,
      WORKER_PATTERN,
    );
    if (ids.has(id)) throw new Error(`Worker id ${id} is duplicated.`);
    ids.add(id);
    const token = String(worker?.token || "").trim();
    const tokenHash = createHash("sha256").update(token).digest("hex");
    if (!TOKEN_PATTERN.test(token)) {
      throw new Error(`workers[${index}].token is invalid.`);
    }
    if (tokenHashes.has(tokenHash)) {
      throw new Error("Bootstrap worker tokens must be distinct.");
    }
    tokenHashes.add(tokenHash);
    const roles = Array.isArray(worker?.roles)
      ? [...new Set(worker.roles.map((role) => String(role).trim()))]
      : [];
    if (
      roles.length === 0 ||
      roles.some((role) => !ALLOWED_ROLES.has(role))
    ) {
      throw new Error(`workers[${index}].roles is invalid.`);
    }
    return {
      id,
      name: requiredText(
        worker?.name || `Distributed worker ${index + 1}`,
        `workers[${index}].name`,
        180,
      ),
      token,
      roles,
      sandboxMode:
        worker?.sandboxMode === "process-only" ? "process-only" : "container",
      capacity: clampInteger(worker?.capacity, 1, 64, 1),
    };
  });
}

function requiredMatch(value, field, pattern) {
  const text = requiredText(value, field, 180);
  if (!pattern.test(text)) throw new Error(`${field} is invalid.`);
  return text;
}

function requiredText(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required.`);
  }
  const text = value.trim();
  if (text.length > maximum || text.includes("\0")) {
    throw new Error(`${field} is invalid.`);
  }
  return text;
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
