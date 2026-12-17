import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import express from "express";
import {
  detectSandboxRuntime,
  runSandboxedTask,
} from "../sandbox.mjs";

const execFileAsync = promisify(execFileCallback);
const SNAPSHOT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

export function createSandboxBroker(options = {}) {
  const {
    store,
    internalToken,
    snapshotRoot,
    workRoot,
    allowedImages = [],
    runtime = process.env.TANDEM_SANDBOX_RUNTIME || "docker",
    maxFiles = 2_000,
    maxSnapshotBytes = 128 * 1024 * 1024,
    volumeName = "",
    logger = console,
  } = options;
  if (!store) throw new Error("The sandbox broker requires a store.");
  if (!internalToken) {
    throw new Error("The sandbox broker requires an internal token.");
  }
  if (!snapshotRoot || !workRoot) {
    throw new Error("The sandbox broker requires snapshot and work roots.");
  }
  const normalizedVolumeName =
    typeof volumeName === "string" && volumeName.trim()
      ? volumeName.trim()
      : "";
  const allowlist = new Set(
    allowedImages.map((image) => String(image).trim()).filter(Boolean),
  );
  if (!allowlist.size) {
    throw new Error("The sandbox broker requires at least one allowed image digest.");
  }

  const active = new Map();
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb", strict: true }));
  app.use((request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });

  app.get("/healthz", (_request, response) => {
    response.json({ status: "ok", service: "tandem-sandbox-broker" });
  });
  app.get("/readyz", asyncRoute(async (_request, response) => {
    const health = await store.health();
    response.status(health.ok ? 200 : 503).json({
      status: health.ok ? "ready" : "not-ready",
      store: health.store,
    });
  }));

  app.post(
    "/internal/sandbox/jobs",
    createInternalAuth(internalToken),
    asyncRoute(async (request, response) => {
      rejectUnsafeFields(request.body);
      const body = request.body || {};
      const workspaceId = requiredText(body.workspaceId, "workspaceId", 120);
      const workerId = requiredText(body.workerId, "workerId", 120);
      const workflowId = requiredText(body.workflowId, "workflowId", 120);
      const attemptId = requiredText(body.attemptId, "attemptId", 120);
      const leaseToken = requiredText(body.leaseToken, "leaseToken", 512);
      const operationKey = requiredText(body.operationKey, "operationKey", 240);
      const imageDigest = normalizeImageDigest(body.imageDigest);
      if (!allowlist.has(imageDigest)) {
        throw httpError(403, "The requested sandbox image digest is not approved.");
      }
      const command = normalizeCommand(body.command);
      const snapshotId = normalizeSnapshotId(body.snapshotId);
      const ownerToken = randomUUID();
      const creation = await store.createSandboxJob({
        workspaceId,
        workerId,
        attemptId,
        operationKey,
        imageDigest,
        command,
        ownerToken,
      });
      if (!creation.created) {
        const status = terminalSandboxStatus(creation.job.status);
        response.status(status ? 200 : 202).json({
          replayed: true,
          job: creation.job,
        });
        return;
      }

      const job = creation.job;
      const controller = new AbortController();
      active.set(job.id, { controller, containerName: null });
      try {
        const heartbeat = await store.heartbeatAttempt({
          workspaceId,
          workflowId,
          attemptId,
          workerId,
          leaseToken,
          leaseSeconds: clampInteger(body.leaseSeconds, 5, 900, 30),
        });
        if (heartbeat.cancelRequested) {
          throw httpError(409, "The workflow was cancelled.");
        }
        const disposable = await createDisposableSnapshot({
          snapshotId,
          snapshotRoot,
          workRoot,
          jobId: job.id,
          maxFiles,
          maxSnapshotBytes,
          sandboxUid: normalizedVolumeName ? 65_534 : null,
        });
        const containerName = `tandem-sandbox-${job.id}`;
        active.set(job.id, { controller, containerName });
        await store.updateSandboxJob({
          workspaceId,
          id: job.id,
          ownerToken,
          status: "running",
          containerName,
          result: {
            snapshotId,
            resourceLimits: normalizedLimits(body),
          },
        });
        const execution = await runSandboxedTask(
          {
            runtime,
            image: imageDigest,
            ...(normalizedVolumeName
              ? {
                  volumeName: normalizedVolumeName,
                  volumeSubpath: path
                    .relative(workRoot, disposable.directory)
                    .replaceAll("\\", "/"),
                }
              : { repositoryPath: disposable.directory }),
            command,
            containerName,
            timeoutMs: clampInteger(body.timeoutMs, 1_000, 600_000, 180_000),
            memory: body.memory,
            cpus: body.cpus,
            pidsLimit: body.pidsLimit,
            input: body.input,
            readOnly: false,
            signal: controller.signal,
          },
          { runtime },
        );
        const changedFiles = await collectChangedFiles(
          disposable.sourceDirectory,
          disposable.directory,
          { maxFiles: 100, maxBytes: 256 * 1024 },
        );
        const cleanup = await verifyCleanup(runtime, containerName);
        const result = {
          snapshotId,
          exitCode: execution.exitCode,
          stdout: truncate(execution.stdout, 64 * 1024),
          stderr: truncate(execution.stderr, 32 * 1024),
          changedFiles,
          resourceLimits: normalizedLimits(body),
        };
        const completed = await store.updateSandboxJob({
          workspaceId,
          id: job.id,
          ownerToken,
          status: "completed",
          result,
          cleanup,
        });
        response.status(201).json({ replayed: false, job: completed });
      } catch (error) {
        const cancelled =
          controller.signal.aborted ||
          errorName(error) === "AbortError" ||
          /cancel/i.test(errorMessage(error));
        const cleanup = await verifyCleanup(
          runtime,
          active.get(job.id)?.containerName || "",
        );
        const failed = await store.updateSandboxJob({
          workspaceId,
          id: job.id,
          ownerToken,
          status: cancelled ? "cancelled" : "failed",
          result: {
            error: errorMessage(error),
            ...(errorDetails(error) ? { details: errorDetails(error) } : {}),
          },
          cleanup,
        }).catch(() => job);
        if (!cancelled) {
          logger.error?.("Sandbox job failed", error);
        }
        response.status(cancelled ? 409 : normalizeStatus(error)).json({
          replayed: false,
          job: failed,
          error: errorMessage(error),
        });
      } finally {
        active.delete(job.id);
        await fsPromises.rm(workRootForJob(workRoot, job.id), {
          recursive: true,
          force: true,
        }).catch(() => {});
      }
    }),
  );

  app.get(
    "/internal/sandbox/jobs/:jobId",
    createInternalAuth(internalToken),
    asyncRoute(async (request, response) => {
      const workspaceId = workspaceFromRequest(request);
      const job = await store.getSandboxJob(
        workspaceId,
        requiredPath(request.params.jobId),
      );
      if (!job) throw httpError(404, "Sandbox job not found.");
      response.json({ job, active: active.has(job.id) });
    }),
  );

  app.delete(
    "/internal/sandbox/jobs/:jobId",
    createInternalAuth(internalToken),
    asyncRoute(async (request, response) => {
      const workspaceId = workspaceFromRequest(request);
      const jobId = requiredPath(request.params.jobId);
      const job = await store.getSandboxJob(workspaceId, jobId);
      if (!job) throw httpError(404, "Sandbox job not found.");
      const running = active.get(jobId);
      if (!running) throw httpError(409, "The sandbox job is not active.");
      running.controller.abort(new Error("Sandbox cancellation requested."));
      response.status(202).json({
        cancellation: "requested",
        jobId,
        containerName: running.containerName,
      });
    }),
  );

  app.use((error, request, response, _next) => {
    const status = normalizeStatus(error);
    if (status >= 500) logger.error?.("Sandbox broker request failed", error);
    if (response.headersSent) {
      response.end();
      return;
    }
    response.status(status).json({
      error: errorMessage(error),
      ...(error?.details ? { details: error.details } : {}),
    });
  });

  return {
    app,
    activeCount: () => active.size,
    async close() {
      for (const running of active.values()) {
        running.controller.abort(new Error("The sandbox broker is shutting down."));
      }
    },
  };
}

async function createDisposableSnapshot({
  snapshotId,
  snapshotRoot,
  workRoot,
  jobId,
  maxFiles,
  maxSnapshotBytes,
  sandboxUid,
}) {
  const directory = workRootForJob(workRoot, jobId);
  await fsPromises.mkdir(directory, { recursive: true, mode: 0o700 });
  let sourceDirectory = null;
  if (snapshotId) {
    sourceDirectory = path.resolve(snapshotRoot, snapshotId);
    assertWithin(snapshotRoot, sourceDirectory);
    const stats = await fsPromises.lstat(sourceDirectory).catch(() => null);
    if (!stats || !stats.isDirectory() || stats.isSymbolicLink()) {
      throw httpError(404, "The requested snapshot is unavailable.");
    }
    const budget = { files: 0, bytes: 0, maxFiles, maxSnapshotBytes };
    await copyBoundedTree(sourceDirectory, directory, budget, 0);
  }
  if (sandboxUid !== null) {
    await chownSandboxWorkspace(directory, sandboxUid, sandboxUid, 0);
  }
  return { directory, sourceDirectory };
}

async function chownSandboxWorkspace(target, uid, gid, depth) {
  if (depth > 24) {
    throw httpError(413, "The sandbox workspace directory depth is too large.");
  }
  await fsPromises.chown(target, uid, gid);
  const stats = await fsPromises.lstat(target);
  if (!stats.isDirectory()) return;
  const entries = await fsPromises.readdir(target);
  for (const entry of entries) {
    await chownSandboxWorkspace(
      path.join(target, entry),
      uid,
      gid,
      depth + 1,
    );
  }
}

async function copyBoundedTree(source, destination, budget, depth) {
  if (depth > 24) throw httpError(413, "The snapshot directory depth is too large.");
  const entries = await fsPromises.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    const stats = await fsPromises.lstat(sourcePath);
    if (stats.isSymbolicLink()) {
      throw httpError(400, "Snapshots cannot contain symbolic links.");
    }
    if (stats.isDirectory()) {
      await fsPromises.mkdir(destinationPath, { recursive: true, mode: 0o700 });
      await copyBoundedTree(sourcePath, destinationPath, budget, depth + 1);
      continue;
    }
    if (!stats.isFile()) continue;
    budget.files += 1;
    budget.bytes += stats.size;
    if (budget.files > budget.maxFiles) {
      throw httpError(413, "The snapshot exceeds its file-count limit.");
    }
    if (budget.bytes > budget.maxSnapshotBytes) {
      throw httpError(413, "The snapshot exceeds its byte limit.");
    }
    await fsPromises.copyFile(sourcePath, destinationPath);
  }
}

async function collectChangedFiles(sourceRoot, workDirectory, limits) {
  if (!sourceRoot) return [];
  const changed = [];
  let bytes = 0;
  const walk = async (source, work, depth) => {
    if (depth > 24 || changed.length >= limits.maxFiles) return;
    const sourceEntries = new Map(
      (await fsPromises.readdir(source, { withFileTypes: true }))
        .filter((entry) => entry.isFile() || entry.isDirectory())
        .map((entry) => [entry.name, entry]),
    );
    const workEntries = new Map(
      (await fsPromises.readdir(work, { withFileTypes: true }))
        .filter((entry) => entry.isFile() || entry.isDirectory())
        .map((entry) => [entry.name, entry]),
    );
    const names = new Set([...sourceEntries.keys(), ...workEntries.keys()]);
    for (const name of [...names].sort()) {
      const sourcePath = path.join(source, name);
      const workPath = path.join(work, name);
      const sourceEntry = sourceEntries.get(name);
      const workEntry = workEntries.get(name);
      if (workEntry?.isDirectory()) {
        if (sourceEntry?.isDirectory()) {
          await walk(sourcePath, workPath, depth + 1);
        } else {
          await walkDirectoryOnly(workPath, workPath, depth + 1);
        }
        continue;
      }
      if (!workEntry?.isFile()) continue;
      const sourceContent = sourceEntry?.isFile()
        ? await fsPromises.readFile(sourcePath)
        : Buffer.alloc(0);
      const workContent = await fsPromises.readFile(workPath);
      if (sourceContent.equals(workContent)) continue;
      bytes += workContent.length;
      if (bytes > limits.maxBytes) break;
      changed.push({
        path: path.relative(workDirectory, workPath).replaceAll("\\", "/"),
        sha256: createHash("sha256").update(workContent).digest("hex"),
        content: workContent.toString("utf8"),
      });
      if (changed.length >= limits.maxFiles) break;
    }
  };
  await walk(sourceRoot, workDirectory, 0);
  return changed;
}

async function walkDirectoryOnly(workRoot, directory, depth) {
  if (depth > 24) return;
  const entries = await fsPromises.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkDirectoryOnly(workRoot, absolute, depth + 1);
    }
  }
}

async function verifyCleanup(runtime, containerName) {
  const checkedAt = new Date().toISOString();
  if (!containerName) {
    return { confirmed: true, mechanism: "no-container-created", checkedAt };
  }
  try {
    await execFileAsync(
      runtime,
      ["container", "inspect", containerName],
      {
        shell: false,
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
    );
    await execFileAsync(runtime, ["rm", "--force", containerName], {
      shell: false,
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    }).catch(() => {});
    return {
      confirmed: false,
      mechanism: "broker-force-remove-after-inspect",
      checkedAt,
      detail: "The container still existed after execution and was force-removed.",
    };
  } catch (error) {
    return {
      confirmed: true,
      mechanism: "docker-rm-at-exit",
      checkedAt,
      detail: errorMessage(error),
    };
  }
}

function rejectUnsafeFields(body) {
  const forbidden = [
    "bind",
    "binds",
    "capabilities",
    "capAdd",
    "devices",
    "dockerSocket",
    "hostPath",
    "image",
    "mounts",
    "network",
    "privileged",
    "repositoryPath",
    "user",
    "volumes",
  ];
  for (const field of forbidden) {
    if (body && Object.hasOwn(body, field)) {
      throw httpError(400, `The sandbox request field ${field} is not allowed.`);
    }
  }
}

function normalizeImageDigest(value) {
  const digest = requiredText(value, "imageDigest", 512);
  if (!/@sha256:[a-f0-9]{64}$/.test(digest) && !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw httpError(400, "imageDigest must be an immutable sha256 image digest.");
  }
  return digest;
}

function normalizeCommand(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw httpError(400, "command must contain 1-64 arguments.");
  }
  return value.map((part, index) =>
    requiredText(part, `command[${index}]`, 4_096),
  );
}

function normalizeSnapshotId(value) {
  if (value === undefined || value === null || value === "") return "";
  const snapshotId = requiredText(value, "snapshotId", 120);
  if (!SNAPSHOT_ID_PATTERN.test(snapshotId)) {
    throw httpError(400, "snapshotId is invalid.");
  }
  return snapshotId;
}

function normalizedLimits(body) {
  return {
    timeoutMs: clampInteger(body.timeoutMs, 1_000, 600_000, 180_000),
    memory: String(body.memory || "512m"),
    cpus: Number(body.cpus || 1),
    pidsLimit: clampInteger(body.pidsLimit, 16, 4_096, 128),
    network: "none",
    rootFilesystem: "read-only",
    user: "65534:65534",
    capabilities: "all-dropped",
    noNewPrivileges: true,
  };
}

function terminalSandboxStatus(value) {
  return ["completed", "failed", "cancelled"].includes(value);
}

function workRootForJob(workRoot, jobId) {
  const directory = path.resolve(workRoot, jobId);
  assertWithin(workRoot, directory);
  return directory;
}

function workspaceFromRequest(request) {
  const header = request.headers["x-workspace-id"];
  return requiredText(
    Array.isArray(header) ? header[0] : header,
    "x-workspace-id",
    120,
  );
}

function createInternalAuth(expectedToken) {
  return (request, _response, next) => {
    const supplied = bearerToken(request);
    if (!timingSafeEqual(supplied, expectedToken)) {
      next(httpError(401, "A trusted internal bearer token is required."));
      return;
    }
    next();
  };
}

function requiredText(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, `${field} is required.`);
  }
  const text = value.trim();
  if (text.length > maximum || text.includes("\0")) {
    throw httpError(400, `${field} is invalid.`);
  }
  return text;
}

function requiredPath(value) {
  return requiredText(value, "jobId", 120);
}

function bearerToken(request) {
  const match = /^Bearer\s+(.+)$/i.exec(
    String(request.headers.authorization || ""),
  );
  return match ? match[1].trim() : "";
}

function timingSafeEqual(left, right) {
  const leftDigest = createHash("sha256").update(String(left)).digest();
  const rightDigest = createHash("sha256").update(String(right)).digest();
  return leftDigest.equals(rightDigest) && Boolean(left) && Boolean(right);
}

function assertWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), candidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw httpError(400, "The sandbox path escaped its storage root.");
  }
}

function truncate(value, maximum) {
  const text = String(value || "");
  return text.length <= maximum ? text : text.slice(0, maximum);
}

function asyncRoute(handler) {
  return (request, response, next) => {
    Promise.resolve(handler(request, response, next)).catch(next);
  };
}

function normalizeStatus(error) {
  const status = Number(error?.status || error?.statusCode);
  if (Number.isFinite(status) && status >= 400 && status <= 599) {
    return Math.trunc(status);
  }
  return 500;
}

/**
 * @param {number} status
 * @param {string} message
 * @param {unknown} [details]
 * @returns {Error & { status: number, details: unknown }}
 */
function httpError(status, message, details = undefined) {
  return /** @type {Error & { status: number, details: unknown }} */ (
    Object.assign(new Error(message), { status, details })
  );
}

function errorDetails(error) {
  return error && typeof error === "object" && "details" in error
    ? error.details
    : undefined;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "Unknown error");
}

function errorName(error) {
  return error && typeof error === "object" && "name" in error
    ? String(error.name)
    : "";
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
