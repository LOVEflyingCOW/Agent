import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ATTESTATION_PROTOCOL_VERSION,
  generateWorkerSigningKeyPair,
  normalizeEd25519PublicKey,
  signAttestationClaims,
} from "../server/attestation.mjs";
import {
  detectSandboxRuntime,
  inspectSandboxImage,
  parseExecutorResult,
  runSandboxedTask,
} from "../server/sandbox.mjs";

const ALLOWED_ROLES = new Set([
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
]);
const MAX_RESPONSE_BYTES = 1024 * 1024;
const COMPLETION_RETRY_ATTEMPTS = 5;
const COMPLETION_RETRY_BASE_MS = 250;
const COMPLETION_RETRY_MAX_MS = 2_000;

export function readRemoteWorkerConfig(env = process.env) {
  const url = normalizeWorkerUrl(env.TANDEM_WORKER_URL);
  const token = requiredString(
    env.TANDEM_WORKER_TOKEN,
    "TANDEM_WORKER_TOKEN",
    256,
  );
  if (!/^[A-Za-z0-9._~+/=-]{32,256}$/.test(token)) {
    throw new Error("TANDEM_WORKER_TOKEN is not a valid bearer token.");
  }
  const executor = requiredString(
    env.TANDEM_WORKER_EXECUTOR,
    "TANDEM_WORKER_EXECUTOR",
    1_024,
  );
  const repository = path.resolve(
    requiredString(
      env.TANDEM_WORKER_REPOSITORY,
      "TANDEM_WORKER_REPOSITORY",
      2_048,
    ),
  );
  const image = requiredString(
    env.TANDEM_SANDBOX_IMAGE,
    "TANDEM_SANDBOX_IMAGE",
    512,
  );
  const executorArgs = parseArgs(env.TANDEM_WORKER_EXECUTOR_ARGS_JSON);
  const roles = String(
    env.TANDEM_WORKER_ROLES || "researcher,coder,reviewer,synthesizer",
  )
    .split(",")
    .map((role) => role.trim())
    .filter(Boolean);
  if (
    !roles.length ||
    new Set(roles).size !== roles.length ||
    roles.some((role) => !ALLOWED_ROLES.has(role))
  ) {
    throw new Error("TANDEM_WORKER_ROLES contains an invalid role list.");
  }

  return {
    url,
    token,
    executor,
    executorArgs,
    repository,
    image,
    signingKeyFile: path.resolve(
      optionalString(env.TANDEM_WORKER_SIGNING_KEY_FILE, 2_048) ||
        path.join(process.cwd(), ".tandem", "worker-signing-key.pem"),
    ),
    roles,
    workflowId: optionalString(env.TANDEM_WORKER_WORKFLOW_ID, 120),
    sandboxRuntime: String(env.TANDEM_SANDBOX_RUNTIME || "auto")
      .trim()
      .toLowerCase(),
    concurrency: clampInteger(env.TANDEM_WORKER_CONCURRENCY, 1, 32, 1),
    leaseSeconds: clampInteger(env.TANDEM_WORKER_LEASE_SECONDS, 5, 900, 30),
    pollIntervalMs: clampInteger(
      env.TANDEM_WORKER_POLL_INTERVAL_MS,
      100,
      30_000,
      500,
    ),
    heartbeatIntervalMs: clampInteger(
      env.TANDEM_WORKER_HEARTBEAT_INTERVAL_MS,
      1_000,
      60_000,
      10_000,
    ),
    requestTimeoutMs: clampInteger(
      env.TANDEM_WORKER_REQUEST_TIMEOUT_MS,
      1_000,
      60_000,
      10_000,
    ),
    taskTimeoutMs: clampInteger(
      env.TANDEM_WORKER_TASK_TIMEOUT_MS,
      1_000,
      3_600_000,
      600_000,
    ),
    sandboxMemory: String(env.TANDEM_SANDBOX_MEMORY || "512m"),
    sandboxCpus: Number(env.TANDEM_SANDBOX_CPUS || 1),
    sandboxPidsLimit: clampInteger(
      env.TANDEM_SANDBOX_PIDS_LIMIT,
      16,
      4_096,
      128,
    ),
    sandboxTmpfsSize: String(env.TANDEM_SANDBOX_TMPFS_SIZE || "64m"),
  };
}

export async function createRemoteWorker(config, dependencies = {}) {
  const fetchImpl = dependencies.fetchImpl || fetch;
  const runTask = dependencies.runTask || runSandboxedTask;
  const logger = dependencies.logger || console;
  const wait = dependencies.wait || sleep;
  const retryWait = dependencies.retryWait || sleep;
  const runtimeDetection =
    dependencies.runtime ||
    (await detectSandboxRuntime({
      runtime: config.sandboxRuntime,
      execFileImpl: dependencies.execFileImpl,
    }));
  const runtime = { ...runtimeDetection };
  if (!runtime.imageId) {
    const inspectImage = dependencies.inspectImage || inspectSandboxImage;
    const inspection = await inspectImage(
      {
        runtime: runtime.runtime,
        image: config.image,
      },
      {
        execFileImpl: dependencies.execFileImpl,
      },
    );
    runtime.image = inspection.image;
    runtime.imageId = inspection.imageId;
  }
  const signingKey =
    dependencies.signingKey ||
    loadOrCreateWorkerSigningKey(config.signingKeyFile);

  const active = new Map();
  const taskControllers = new Map();
  const stopController = new AbortController();
  let stopping = false;
  let stopReason = null;
  let loopPromise = null;
  let heartbeatPromise = null;
  let startPromise = null;
  let worker = null;
  let consecutiveFailures = 0;
  let signingKeyRecord = null;
  let attestation = null;
  let attestationPromise = null;
  let nextAttestationAt = 0;

  const api = (method, route, body, options = {}) =>
    requestJson({
      fetchImpl,
      url: config.url,
      token: config.token,
      method,
      route,
      body,
      timeoutMs: options.timeoutMs || config.requestTimeoutMs,
      signal: options.signal,
    });

  async function submitCompletion(claim, body) {
    let lastError = null;
    for (
      let attemptNumber = 1;
      attemptNumber <= COMPLETION_RETRY_ATTEMPTS;
      attemptNumber += 1
    ) {
      try {
        const completed = await api(
          "POST",
          `/attempts/${encodeURIComponent(claim.attempt.id)}/complete`,
          body,
        );
        if (completed?.replayed) {
          logger.info?.(
            `Completion replay confirmed for task ${claim.task.key}; no duplicate event was appended.`,
          );
        }
        return completed;
      } catch (error) {
        lastError = error;
        if (
          !isRetryableCompletionError(error) ||
          attemptNumber === COMPLETION_RETRY_ATTEMPTS
        ) {
          throw error;
        }
        logger.warn?.(
          `Completion response for task ${claim.task.key} was not confirmed; retrying the identical request: ${errorMessage(error)}`,
        );
        await retryWait(
          Math.min(
            COMPLETION_RETRY_MAX_MS,
            COMPLETION_RETRY_BASE_MS * 2 ** (attemptNumber - 1),
          ),
        );
      }
    }
    throw lastError;
  }

  async function start() {
    if (startPromise) return startPromise;
    if (stopping) throw new Error("The remote worker is already stopping.");
    startPromise = (async () => {
      const me = await api("GET", "/me");
      worker = me?.worker;
      if (!worker?.id) {
        throw new Error("The worker API did not return a worker identity.");
      }
      if (worker.capabilities?.sandbox !== "container") {
        throw new Error(
          "This worker refuses to run without a container-sandbox registration.",
        );
      }
      await ensureAttestation();
      logger.info?.(
        `Remote worker ${worker.id} connected with ${runtime.runtime} ${runtime.serverVersion}; ` +
          `sandbox image ${runtime.imageId}.`,
      );
      heartbeatPromise = workerHeartbeatLoop();
      loopPromise = claimLoop();
      return { worker, runtime };
    })();
    return startPromise;
  }

  async function workerHeartbeatLoop() {
    while (!stopping && !stopController.signal.aborted) {
      await wait(config.heartbeatIntervalMs, stopController.signal);
      if (stopping) break;
      try {
        if (Date.now() >= nextAttestationAt) {
          await ensureAttestation();
        }
        const response = await api("POST", "/heartbeat", {
          leaseSeconds: config.leaseSeconds,
        });
        worker = response?.worker || worker;
      } catch (error) {
        logger.error?.(`Worker heartbeat failed: ${errorMessage(error)}`);
        if (isTerminalHttpError(error)) {
          requestStop("The worker heartbeat was rejected.");
          break;
        }
      }
    }
  }

  async function claimLoop() {
    while (!stopping && !stopController.signal.aborted) {
      if (active.size >= config.concurrency) {
        await Promise.race([
          ...active.values(),
          wait(config.pollIntervalMs, stopController.signal),
        ]);
        continue;
      }

      let claimedAny = false;
      while (
        !stopping &&
        !stopController.signal.aborted &&
        active.size < config.concurrency
      ) {
        let claim;
        try {
          claim = await api("POST", "/tasks/claim", {
            ...(config.workflowId ? { workflowId: config.workflowId } : {}),
            roles: config.roles,
            leaseSeconds: config.leaseSeconds,
          });
          consecutiveFailures = 0;
        } catch (error) {
          if (
            error?.status === 403 &&
            error?.response?.error?.details?.code ===
              "worker_attestation_required"
          ) {
            try {
              await ensureAttestation();
              continue;
            } catch (attestationError) {
              requestStop(
                `Worker re-attestation failed: ${errorMessage(attestationError)}`,
              );
              return;
            }
          }
          if (isTerminalHttpError(error)) {
            requestStop(`Task claim failed: ${errorMessage(error)}`);
            return;
          }
          consecutiveFailures += 1;
          const backoff = Math.min(
            30_000,
            config.pollIntervalMs * 2 ** Math.min(6, consecutiveFailures),
          );
          logger.error?.(`Task claim failed: ${errorMessage(error)}`);
          await wait(backoff, stopController.signal);
          break;
        }
        if (!claim) break;
        claimedAny = true;
        startAttempt(claim);
      }

      if (!claimedAny && !stopping && active.size < config.concurrency) {
        await wait(config.pollIntervalMs, stopController.signal);
      }
    }
  }

  async function ensureAttestation() {
    if (attestationPromise) return attestationPromise;
    attestationPromise = (async () => {
      if (!signingKeyRecord) {
        const registered = await api("POST", "/signing-key", {
          publicKeyPem: signingKey.publicKeyPem,
        });
        signingKeyRecord = registered?.signingKey;
        if (!signingKeyRecord?.id) {
          throw new Error(
            "The worker API did not return a signing-key identity.",
          );
        }
      }
      const issuedAt = new Date();
      const challengeResponse = await api("POST", "/attestation/challenges", {
        keyId: signingKeyRecord.id,
      });
      const challenge = challengeResponse?.challenge;
      if (!challenge?.id || !challenge?.nonce) {
        throw new Error(
          "The worker API did not return an attestation challenge.",
        );
      }
      const challengeExpiresAt = new Date(challenge.expiresAt).getTime();
      const expiresAt = new Date(
        Math.min(issuedAt.getTime() + 5 * 60_000, challengeExpiresAt - 1_000),
      );
      const claims = {
        protocolVersion: ATTESTATION_PROTOCOL_VERSION,
        challengeId: challenge.id,
        nonce: challenge.nonce,
        keyId: signingKeyRecord.id,
        workerId: worker.id,
        workspaceId: worker.workspaceId,
        runtime: runtime.runtime,
        serverVersion: String(runtime.serverVersion),
        sandbox: "container",
        image: config.image,
        imageId: runtime.imageId,
        issuedAt: issuedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      };
      const response = await api("POST", "/attestation", {
        challengeId: challenge.id,
        keyId: signingKeyRecord.id,
        claims,
        signature: signAttestationClaims(signingKey.privateKeyPem, claims),
      });
      attestation = response?.attestation;
      if (!attestation?.id) {
        throw new Error("The worker API did not return an attestation.");
      }
      const expiresAtMs = new Date(attestation.expiresAt).getTime();
      const lifetimeMs = Math.max(1_000, expiresAtMs - Date.now());
      nextAttestationAt =
        Date.now() + Math.max(1_000, Math.floor(lifetimeMs * 0.66));
      return attestation;
    })().finally(() => {
      attestationPromise = null;
    });
    return attestationPromise;
  }

  function startAttempt(claim) {
    const controller = new AbortController();
    taskControllers.set(claim.attempt.id, controller);
    const promise = executeClaim(claim, controller).finally(() => {
      active.delete(claim.attempt.id);
      taskControllers.delete(claim.attempt.id);
    });
    active.set(claim.attempt.id, promise);
  }

  async function executeClaim(claim, controller) {
    const task = claim.task;
    const attempt = claim.attempt;
    let heartbeatFailure = null;
    let heartbeatInFlight = false;
    let completionStarted = false;
    const heartbeat = setInterval(
      () => {
        if (heartbeatInFlight || controller.signal.aborted) return;
        heartbeatInFlight = true;
        void api(
          "POST",
          `/attempts/${encodeURIComponent(attempt.id)}/heartbeat`,
          {
            workflowId: claim.workflowId,
            leaseToken: attempt.leaseToken,
            leaseSeconds: config.leaseSeconds,
          },
          { signal: controller.signal },
        )
          .catch((error) => {
            heartbeatFailure = error;
            controller.abort(error);
          })
          .finally(() => {
            heartbeatInFlight = false;
          });
      },
      Math.max(1_000, Math.floor((config.leaseSeconds * 1_000) / 3)),
    );
    heartbeat.unref?.();

    try {
      logger.info?.(`Executing ${task.role} task ${task.key} (${attempt.id}).`);
      const execution = await runTask(
        {
          runtime,
          repositoryPath: config.repository,
          image: config.image,
          command: [config.executor, ...config.executorArgs],
          containerName: `tandem-${attempt.id.slice(0, 24)}`,
          timeoutMs: Math.min(
            task.timeoutMs || config.taskTimeoutMs,
            config.taskTimeoutMs,
          ),
          memory: config.sandboxMemory,
          cpus: config.sandboxCpus,
          pidsLimit: config.sandboxPidsLimit,
          tmpfsSize: config.sandboxTmpfsSize,
          signal: controller.signal,
          input: {
            workerId: worker.id,
            workflowId: claim.workflowId,
            task,
            attempt: {
              id: attempt.id,
              number: attempt.number,
              leaseExpiresAt: attempt.leaseExpiresAt,
            },
          },
        },
        dependencies.sandboxDependencies || {},
      );
      if (heartbeatFailure) throw heartbeatFailure;
      const completionBody = buildCompletionBody(claim, execution);
      completionStarted = true;
      const completed = await submitCompletion(claim, completionBody);
      logger.info?.(
        `Completed task ${task.key}; workflow is ${completed?.workflow?.status || "running"}.`,
      );
    } catch (error) {
      if (completionStarted) {
        logger.error?.(
          `Completion for task ${task.key} remains unconfirmed after a retryable completion failure: ${errorMessage(error)}. The worker will not send a competing failure transition.`,
        );
        return;
      }
      const cancelled =
        controller.signal.aborted || error?.name === "AbortError";
      await api(
        "POST",
        `/attempts/${encodeURIComponent(attempt.id)}/fail`,
        {
          workflowId: claim.workflowId,
          leaseToken: attempt.leaseToken,
          error: cancelled
            ? `Remote worker stopped: ${errorMessage(controller.signal.reason || error)}`
            : errorMessage(error),
          cancelled,
        },
        { timeoutMs: config.requestTimeoutMs },
      ).catch((failError) => {
        logger.error?.(
          `Could not record failure for task ${task.key}: ${errorMessage(failError)}`,
        );
      });
      logger.error?.(`Task ${task.key} failed: ${errorMessage(error)}`);
    } finally {
      clearInterval(heartbeat);
    }
  }

  function requestStop(reason) {
    if (!stopping) {
      stopping = true;
      stopReason = reason;
      logger.info?.(reason);
      stopController.abort(new Error(reason));
      for (const controller of taskControllers.values()) {
        controller.abort(new Error(reason));
      }
    }
  }

  async function stop(reason = "Remote worker stopped.") {
    requestStop(reason);
    await Promise.allSettled([...active.values()]);
    await Promise.allSettled([loopPromise, heartbeatPromise].filter(Boolean));
    return { reason: stopReason, workerId: worker?.id || null };
  }

  return {
    start,
    stop,
    done() {
      return loopPromise;
    },
    snapshot() {
      return {
        worker,
        runtime,
        signingKey: signingKeyRecord,
        attestation,
        stopping,
        activeAttempts: [...active.keys()],
      };
    },
  };
}

function buildCompletionBody(claim, execution) {
  const output = parseExecutorResult(execution.stdout);
  return Object.freeze({
    workflowId: claim.workflowId,
    leaseToken: claim.attempt.leaseToken,
    output: Object.freeze({
      ...output,
      sandbox: Object.freeze({
        runtime: execution.runtime,
        exitCode: execution.exitCode,
      }),
      stderr: execution.stderr ? execution.stderr.slice(-8_000) : undefined,
    }),
  });
}

function loadOrCreateWorkerSigningKey(signingKeyFile) {
  const keyFile =
    signingKeyFile ||
    path.join(process.cwd(), ".tandem", "worker-signing-key.pem");
  let privateKeyPem;
  if (existsSync(keyFile)) {
    privateKeyPem = readFileSync(keyFile, "utf8");
  } else {
    const generated = generateWorkerSigningKeyPair();
    privateKeyPem = generated.privateKeyPem;
    mkdirSync(path.dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, privateKeyPem, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
  }
  const privateKey = createPrivateKey({
    key: privateKeyPem,
    format: "pem",
  });
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("The worker signing key must be an Ed25519 private key.");
  }
  const publicKeyPem = createPublicKey(privateKey)
    .export({ type: "spki", format: "pem" })
    .toString();
  normalizeEd25519PublicKey(publicKeyPem);
  return {
    privateKeyPem,
    publicKeyPem,
  };
}

async function requestJson({
  fetchImpl,
  url,
  token,
  method,
  route,
  body,
  timeoutMs,
  signal,
}) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const response = await fetchImpl(`${url}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: requestSignal,
  });
  if (response.status === 204) return null;
  const text = await boundedResponseText(response);
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }
  if (!response.ok) {
    const error = new Error(
      parsed?.error?.message ||
        `Worker API request failed with HTTP ${response.status}.`,
    );
    error.status = response.status;
    error.response = parsed;
    throw error;
  }
  return parsed;
}

async function boundedResponseText(response) {
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
    throw new Error("The worker API response exceeded the 1 MB limit.");
  }
  return text;
}

function normalizeWorkerUrl(value) {
  const raw = requiredString(value, "TANDEM_WORKER_URL", 2_048).replace(
    /\/+$/,
    "",
  );
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("TANDEM_WORKER_URL must be an absolute HTTP URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("TANDEM_WORKER_URL must use http or https.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("TANDEM_WORKER_URL must not contain embedded credentials.");
  }
  return raw;
}

function parseArgs(value) {
  if (!value) return [];
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("TANDEM_WORKER_EXECUTOR_ARGS_JSON must be valid JSON.");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length > 64 ||
    parsed.some((item) => typeof item !== "string" || item.length > 4_096)
  ) {
    throw new Error(
      "TANDEM_WORKER_EXECUTOR_ARGS_JSON must be an array of at most 64 strings, each no longer than 4,096 characters.",
    );
  }
  return parsed;
}

function requiredString(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required.`);
  }
  const normalized = value.trim();
  if (normalized.length > maximum) {
    throw new Error(`${field} exceeds ${maximum} characters.`);
  }
  return normalized;
}

function optionalString(value, maximum) {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim().slice(0, maximum);
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function isTerminalHttpError(error) {
  return (
    error?.status === 401 || error?.status === 403 || error?.status === 404
  );
}

function isRetryableCompletionError(error) {
  if (error?.status === undefined || error?.status === null) return true;
  return (
    error.status === 408 ||
    error.status === 425 ||
    error.status === 429 ||
    error.status >= 500
  );
}

function sleep(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener?.("abort", finish, { once: true });
  });
}

function errorMessage(error) {
  return error instanceof Error
    ? error.message
    : String(error || "unknown error");
}

async function main() {
  const envPath = path.resolve(process.cwd(), ".env");
  if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envPath);
  }
  const config = readRemoteWorkerConfig();
  const worker = await createRemoteWorker(config);
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await worker.stop(`Remote worker received ${signal}.`);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  await worker.start();
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error) => {
    console.error(errorMessage(error));
    process.exit(1);
  });
}
