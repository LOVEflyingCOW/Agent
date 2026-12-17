import { createHash } from "node:crypto";
import express from "express";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { RepositoryService } from "../repository.mjs";

const REPOSITORY_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const BASELINE_HASH_PATTERN = /^[a-f0-9]{64}$/;

export function createRepositoryAuthority(options = {}) {
  const {
    store,
    internalToken,
    rootDirectory,
    transactionRoot,
    maxConcurrentApplies = 1,
    logger = console,
  } = options;
  if (!store) throw new Error("The repository authority requires a store.");
  if (!internalToken) {
    throw new Error("The repository authority requires an internal token.");
  }
  if (!rootDirectory) {
    throw new Error("The repository authority requires a repository root.");
  }

  const repositories = new Map();
  const queues = new Map();
  const semaphore = createSemaphore(maxConcurrentApplies);
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "2mb", strict: true }));
  app.use((request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });

  app.get("/healthz", (_request, response) => {
    response.json({ status: "ok", service: "tandem-repository-authority" });
  });
  app.get("/readyz", asyncRoute(async (_request, response) => {
    const health = await store.health();
    response.status(health.ok ? 200 : 503).json({
      status: health.ok ? "ready" : "not-ready",
      store: health.store,
    });
  }));

  app.post(
    "/internal/repositories/changesets",
    createInternalAuth(internalToken),
    asyncRoute(async (request, response) => {
      const body = request.body || {};
      const workspaceId = requiredText(body.workspaceId, "workspaceId", 120);
      const operationKey = requiredText(body.operationKey, "operationKey", 240);
      const baselineHash = requiredText(
        body.baselineHash,
        "baselineHash",
        64,
      ).toLowerCase();
      if (!BASELINE_HASH_PATTERN.test(baselineHash)) {
        throw httpError(400, "baselineHash must be a SHA-256 hex digest.");
      }
      const files = normalizeFiles(body.files);
      const lease = {
        workspaceId,
        workerId: requiredText(body.workerId, "workerId", 120),
        workflowId: requiredText(body.workflowId, "workflowId", 120),
        attemptId: requiredText(body.attemptId, "attemptId", 120),
        leaseToken: requiredText(body.leaseToken, "leaseToken", 512),
        leaseSeconds: clampInteger(body.leaseSeconds, 5, 900, 30),
      };
      const changes = files.map((file) => ({
        path: file.path,
        contentHash: sha256(file.content),
        content: file.content,
      }));
      const claim = await store.claimRepositoryChangeset({
        workspaceId,
        operationKey,
        baselineHash,
        changes,
      });
      if (!claim.owner) {
        response.status(claim.changeset.status === "running" ? 202 : 200).json({
          replayed: true,
          changeset: claim.changeset,
        });
        return;
      }

      const changesetId = claim.changeset.id;
      try {
        const heartbeat = await store.heartbeatAttempt(lease);
        if (heartbeat.cancelRequested) {
          throw httpError(409, "The workflow was cancelled.");
        }
        const result = await semaphore.run(() =>
          withWorkspaceLock(queues, workspaceId, async () => {
            const service = await getRepositoryService({
              store,
              repositories,
              rootDirectory,
              transactionRoot,
              workspaceId,
            });
            const current = await service.computeBaseline();
            if (current.hash !== baselineHash) {
              throw httpError(
                409,
                "The repository baseline changed before the change set could apply.",
                {
                  expectedBaselineHash: baselineHash,
                  currentBaselineHash: current.hash,
                },
              );
            }
            const proposal = await service.proposeFiles(workspaceId, files);
            const applied = service.applyProposal(workspaceId, proposal.id, {
              approved: true,
              approvedBy: `worker:${lease.workerId}`,
              requestId: `changeset:${changesetId}`,
            });
            const next = await service.computeBaseline();
            return {
              changesetId,
              operationKey,
              baselineHash,
              resultBaselineHash: next.hash,
              proposalId: proposal.id,
              appliedAt: applied.appliedAt,
              files: applied.files,
            };
          }),
        );
        const changeset = await store.completeRepositoryChangeset({
          workspaceId,
          id: changesetId,
          status: "completed",
          result,
        });
        response.status(201).json({ replayed: false, changeset });
      } catch (error) {
        const status = normalizeStatus(error);
        const changeset = await store.completeRepositoryChangeset({
          workspaceId,
          id: changesetId,
          status: status === 409 ? "conflict" : "failed",
          result: {
            error: errorMessage(error),
            status,
            ...(errorDetails(error) ? { details: errorDetails(error) } : {}),
          },
        }).catch(() => claim.changeset);
        if (status >= 500) {
          logger.error?.("Repository change set failed", error);
        }
        response.status(status).json({
          replayed: false,
          changeset,
          error: errorMessage(error),
          ...(errorDetails(error) ? { details: errorDetails(error) } : {}),
        });
      }
    }),
  );

  app.get(
    "/internal/repositories/changesets/:changesetId",
    createInternalAuth(internalToken),
    asyncRoute(async (request, response) => {
      const workspaceId = workspaceFromRequest(request);
      const changeset = await store.getRepositoryChangeset(
        workspaceId,
        requiredPath(request.params.changesetId),
      );
      if (!changeset) throw httpError(404, "Repository change set not found.");
      response.json({ changeset });
    }),
  );

  app.use((error, request, response, _next) => {
    const status = normalizeStatus(error);
    if (status >= 500) {
      logger.error?.("Repository authority request failed", error);
    }
    if (response.headersSent) {
      response.end();
      return;
    }
    response.status(status).json({
      error: errorMessage(error),
      ...(errorDetails(error) ? { details: errorDetails(error) } : {}),
    });
  });

  return {
    app,
    close() {
      for (const repository of repositories.values()) repository.close();
      repositories.clear();
    },
  };
}

async function getRepositoryService({
  store,
  repositories,
  rootDirectory,
  transactionRoot,
  workspaceId,
}) {
  if (repositories.has(workspaceId)) return repositories.get(workspaceId);
  const workspace = await store.getWorkspace(workspaceId);
  if (!workspace) throw httpError(404, "Workspace not found.");
  const repositoryKey = String(workspace.repositoryKey || workspaceId);
  if (!REPOSITORY_KEY_PATTERN.test(repositoryKey)) {
    throw httpError(400, "The workspace repository key is invalid.");
  }
  const repositoryRoot = path.resolve(rootDirectory, repositoryKey);
  assertWithin(rootDirectory, repositoryRoot);
  if (!existsSync(repositoryRoot)) mkdirSync(repositoryRoot, { recursive: true });
  const transactionDirectory = path.resolve(
    transactionRoot,
    repositoryKey,
  );
  assertWithin(transactionRoot, transactionDirectory);
  const repository = new RepositoryService(repositoryRoot, null, {
    transactionDirectory,
  });
  repositories.set(workspaceId, repository);
  return repository;
}

function normalizeFiles(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw httpError(400, "files must contain 1-20 changed files.");
  }
  const seen = new Set();
  return value.map((file, index) => {
    const filePath = requiredText(file?.path, `files[${index}].path`, 512)
      .replaceAll("\\", "/");
    if (
      filePath.startsWith("/") ||
      /^[a-zA-Z]:/.test(filePath) ||
      filePath.split("/").includes("..") ||
      seen.has(filePath)
    ) {
      throw httpError(400, `files[${index}].path is invalid or duplicated.`);
    }
    seen.add(filePath);
    if (typeof file?.content !== "string") {
      throw httpError(400, `files[${index}].content is required.`);
    }
    if (Buffer.byteLength(file.content, "utf8") > 512 * 1024) {
      throw httpError(413, `files[${index}].content exceeds 512 KiB.`);
    }
    return { path: filePath, content: file.content };
  });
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

function workspaceFromRequest(request) {
  return requiredText(
    request.body?.workspaceId || request.headers["x-workspace-id"],
    "workspaceId",
    120,
  );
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
  return requiredText(value, "changesetId", 120);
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

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function assertWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), candidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw httpError(400, "The repository path escaped its storage root.");
  }
}

function withWorkspaceLock(queues, workspaceId, operation) {
  const previous = queues.get(workspaceId) || Promise.resolve();
  const current = previous.then(operation, operation);
  const settled = current.finally(() => {
    if (queues.get(workspaceId) === settled) queues.delete(workspaceId);
  });
  queues.set(workspaceId, settled);
  return current;
}

function createSemaphore(limit) {
  let active = 0;
  const waiting = [];
  const maximum = clampInteger(limit, 1, 32, 1);
  return {
    async run(operation) {
      if (active >= maximum) {
        await new Promise((resolve) => waiting.push(resolve));
      }
      active += 1;
      try {
        return await operation();
      } finally {
        active -= 1;
        waiting.shift()?.();
      }
    },
  };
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

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
