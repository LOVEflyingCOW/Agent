import { execFile as execFileCallback, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCallback);
const SUPPORTED_RUNTIMES = new Set(["docker", "podman"]);
const MAX_CAPTURE_BYTES = 1024 * 1024;

const DEFAULTS = {
  network: false,
  memory: "512m",
  cpus: 1,
  pidsLimit: 128,
  tmpfsSize: "64m",
  timeoutMs: 180_000,
};

export class SandboxUnavailableError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "SandboxUnavailableError";
    this.code = "SANDBOX_UNAVAILABLE";
    this.details = details;
  }
}

export class SandboxExecutionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "SandboxExecutionError";
    this.code = "SANDBOX_EXECUTION_FAILED";
    this.details = details;
  }
}

export async function detectSandboxRuntime(options = {}) {
  const configured = String(
    options.runtime ?? process.env.TANDEM_SANDBOX_RUNTIME ?? "auto",
  )
    .trim()
    .toLowerCase();
  const candidates =
    configured && configured !== "auto"
      ? [configured]
      : ["docker", "podman"];
  if (candidates.some((candidate) => !SUPPORTED_RUNTIMES.has(candidate))) {
    throw new SandboxUnavailableError(
      `Unsupported sandbox runtime "${configured}". Use auto, docker, or podman.`,
    );
  }

  const runner = options.execFileImpl || execFileAsync;
  const failures = [];
  for (const candidate of candidates) {
    try {
      const result = await runner(
        candidate,
        ["info", "--format", "{{.ServerVersion}}"],
        {
          shell: false,
          timeout: 5_000,
          windowsHide: true,
          maxBuffer: 16 * 1024,
        },
      );
      const serverVersion = String(result?.stdout || "").trim();
      if (!serverVersion) {
        throw new Error("The runtime returned an empty server version.");
      }
      return {
        runtime: candidate,
        serverVersion,
      };
    } catch (error) {
      failures.push({
        runtime: candidate,
        error: errorMessage(error),
      });
    }
  }

  throw new SandboxUnavailableError(
    "No usable Docker or Podman engine was found; refusing to run on the host.",
    { failures },
  );
}

export async function inspectSandboxImage(options = {}, dependencies = {}) {
  const runtime = normalizeRuntime(options.runtime);
  const image = normalizeImage(options.image);
  const runner = dependencies.execFileImpl || execFileAsync;
  let result;
  try {
    result = await runner(
      runtime,
      ["image", "inspect", "--format", "{{.Id}}", image],
      {
        shell: false,
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 16 * 1024,
      },
    );
  } catch (error) {
    throw new SandboxUnavailableError(
      `The ${runtime} image ${image} could not be inspected: ${errorMessage(error)}`,
      { runtime, image },
    );
  }
  const reportedImageId = String(result?.stdout || "").trim().toLowerCase();
  const imageId = /^[a-f0-9]{64}$/.test(reportedImageId)
    ? `sha256:${reportedImageId}`
    : reportedImageId;
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) {
    throw new SandboxUnavailableError(
      `The ${runtime} image ${image} did not report an immutable image digest.`,
      { runtime, image, imageId: reportedImageId },
    );
  }
  return {
    runtime,
    image,
    imageId,
  };
}

export function buildSandboxArguments(options = {}) {
  const config = normalizeSandboxOptions(options);
  const common = [
    "run",
    "--rm",
    "--init",
    "--pull=never",
    "--name",
    config.containerName,
    "--interactive",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--pids-limit=${config.pidsLimit}`,
    `--memory=${config.memory}`,
    "--memory-swap",
    config.memory,
    `--cpus=${config.cpus}`,
    "--ulimit=nofile=1024:1024",
    `--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=${config.tmpfsSize}`,
    "--mount",
    sandboxMountArgument(config),
    "--user=65534:65534",
    "--env=HOME=/tmp",
    "--env=NO_COLOR=1",
  ];
  if (config.volumeName) {
    // Docker Desktop can replace a volume-subpath mountpoint with a root-owned
    // directory when --workdir is set. Pass the real argv as shell positionals
    // so no command text is interpolated or evaluated.
    return [
      ...common,
      "--entrypoint=/bin/sh",
      config.image,
      "-c",
      'cd /workspace && exec "$@"',
      "tandem-sandbox",
      ...config.command,
    ];
  }
  return [
    ...common,
    "--workdir=/workspace",
    config.image,
    ...config.command,
  ];
}

export function normalizeSandboxOptions(options = {}) {
  const runtime = normalizeRuntime(options.runtime || "docker");
  const image = normalizeImage(options.image);
  const hasRepositoryPath = hasText(options.repositoryPath);
  const hasVolumeName = hasText(options.volumeName);
  if (hasRepositoryPath === hasVolumeName) {
    throw new SandboxExecutionError(
      "Specify exactly one sandbox mount source: repositoryPath or volumeName.",
    );
  }
  const repositoryPath = hasRepositoryPath
    ? validateRepositoryPath(options.repositoryPath)
    : null;
  const volumeName = hasVolumeName
    ? validateVolumeName(options.volumeName)
    : null;
  const volumeSubpath = hasVolumeName
    ? validateVolumeSubpath(options.volumeSubpath)
    : null;
  if (hasRepositoryPath && hasText(options.volumeSubpath)) {
    throw new SandboxExecutionError(
      "volumeSubpath is only valid with a named-volume sandbox mount.",
    );
  }
  const command = normalizeCommand(options.command);
  const containerName = normalizeContainerName(
    options.containerName || `tandem-${randomUUID()}`,
  );
  const timeoutMs = clampInteger(
    options.timeoutMs,
    1_000,
    3_600_000,
    DEFAULTS.timeoutMs,
  );
  const memory = normalizeMemory(options.memory || DEFAULTS.memory);
  const cpus = normalizeCpus(options.cpus ?? DEFAULTS.cpus);
  const pidsLimit = clampInteger(
    options.pidsLimit,
    16,
    4_096,
    DEFAULTS.pidsLimit,
  );
  const tmpfsSize = normalizeMemory(
    options.tmpfsSize || DEFAULTS.tmpfsSize,
  );

  if (options.network === true) {
    throw new SandboxExecutionError(
      "Sandbox network access is not supported by this executor.",
    );
  }

  return {
    runtime,
    image,
    repositoryPath,
    volumeName,
    volumeSubpath,
    command,
    containerName,
    timeoutMs,
    memory,
    cpus,
    pidsLimit,
    tmpfsSize,
    readOnly: options.readOnly !== false,
  };
}

export async function runSandboxedTask(options = {}, dependencies = {}) {
  const runtimeSelection =
    dependencies.runtime ||
    options.runtime ||
    (await detectSandboxRuntime({
      runtime: options.runtime,
      execFileImpl: dependencies.execFileImpl,
    }));
  const selected =
    typeof runtimeSelection === "string"
      ? runtimeSelection
      : runtimeSelection.runtime;
  const args = buildSandboxArguments({
    ...options,
    runtime: selected,
  });
  const config = normalizeSandboxOptions({
    ...options,
    runtime: selected,
  });
  const spawnImpl = dependencies.spawnImpl || spawn;
  const cleanupImpl = dependencies.execFileImpl || execFileAsync;
  const inputText = serializeInput(options.input);

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(selected, args, {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: sandboxProcessEnvironment(process.env),
      });
    } catch (error) {
      reject(
        new SandboxExecutionError(
          `Could not start the ${selected} sandbox: ${errorMessage(error)}`,
        ),
      );
      return;
    }

    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    const signal = options.signal;

    const finish = async (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      if ((error || timedOut || aborted) && child?.pid) {
        await cleanupContainer(cleanupImpl, selected, config.containerName);
      }
      if (error) {
        reject(error);
      } else {
        resolve(result);
      }
    };

    const onAbort = () => {
      aborted = true;
      killChild(child);
    };

    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener?.("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
    }, config.timeoutMs);
    timer.unref?.();

    child.once("error", (error) => {
      void finish(
        new SandboxExecutionError(
          `The ${selected} sandbox process failed: ${errorMessage(error)}`,
        ),
      );
    });
    child.stdout?.on("data", (chunk) => {
      stdoutBytes = appendBounded(stdout, chunk, stdoutBytes);
    });
    child.stderr?.on("data", (chunk) => {
      stderrBytes = appendBounded(stderr, chunk, stderrBytes);
    });
    child.once("close", (code, signalName) => {
      const output = Buffer.concat(stdout).toString("utf8");
      const errorOutput = Buffer.concat(stderr).toString("utf8");
      if (timedOut) {
        void finish(
          new SandboxExecutionError(
            `The sandbox exceeded its ${config.timeoutMs} ms deadline.`,
            { code, signal: signalName, stderr: errorOutput },
          ),
        );
        return;
      }
      if (aborted) {
        const error = Object.assign(
          new Error("The sandboxed task was cancelled."),
          {
            name: "AbortError",
            details: { code, signal: signalName, stderr: errorOutput },
          },
        );
        void finish(error);
        return;
      }
      if (code !== 0) {
        void finish(
          new SandboxExecutionError(
            `The sandboxed command exited with ${signalName || `code ${code}`}.`,
            {
              code,
              signal: signalName,
              stdout: output.slice(-8_000),
              stderr: errorOutput.slice(-8_000),
            },
          ),
        );
        return;
      }
      void finish(null, {
        runtime: selected,
        containerName: config.containerName,
        exitCode: code,
        stdout: output,
        stderr: errorOutput,
      });
    });

    try {
      child.stdin?.end(inputText);
    } catch (error) {
      void finish(
        new SandboxExecutionError(
          `Could not send input to the sandbox: ${errorMessage(error)}`,
        ),
      );
    }
  });
}

export function parseExecutorResult(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed;
    }
    return { output: parsed };
  } catch {
    return { output: text };
  }
}

async function cleanupContainer(execFileImpl, runtime, containerName) {
  try {
    await execFileImpl(
      runtime,
      ["rm", "--force", containerName],
      {
        shell: false,
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
    );
  } catch {
    // The container may already be gone. Cleanup is best effort after failure.
  }
}

function killChild(child) {
  try {
    child?.kill("SIGTERM");
  } catch {
    // The process may already have exited.
  }
  const forceTimer = setTimeout(() => {
    try {
      child?.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
  }, 1_000);
  forceTimer.unref?.();
}

function validateRepositoryPath(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new SandboxExecutionError(
      "A repository path is required for the sandbox mount.",
    );
  }
  if (!path.isAbsolute(value)) {
    throw new SandboxExecutionError("The sandbox repository path must be absolute.");
  }
  let resolved;
  try {
    resolved = realpathSync(value);
    if (!statSync(resolved).isDirectory()) throw new Error("not a directory");
  } catch (error) {
    throw new SandboxExecutionError(
      `The sandbox repository path is unavailable: ${errorMessage(error)}`,
    );
  }
  if (resolved.includes(",") || resolved.includes("\0")) {
    throw new SandboxExecutionError(
      "The sandbox repository path contains unsupported characters.",
    );
  }
  return resolved;
}

function validateVolumeName(value) {
  const name = String(value || "").trim();
  if (
    !name ||
    name.length > 255 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)
  ) {
    throw new SandboxExecutionError("The sandbox volume name is invalid.");
  }
  return name;
}

function validateVolumeSubpath(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new SandboxExecutionError(
      "A volumeSubpath is required with a named-volume sandbox mount.",
    );
  }
  const subpath = value.trim().replaceAll("\\", "/");
  if (
    subpath.length > 1_024 ||
    subpath.includes("\0") ||
    subpath.includes(",") ||
    subpath.startsWith("/") ||
    /^[a-zA-Z]:/.test(subpath)
  ) {
    throw new SandboxExecutionError("The sandbox volume subpath is invalid.");
  }
  const parts = subpath.split("/");
  if (
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        part.length > 255,
    )
  ) {
    throw new SandboxExecutionError("The sandbox volume subpath is invalid.");
  }
  return parts.join("/");
}

function sandboxMountArgument(config) {
  const mountMode = config.readOnly ? ",readonly" : "";
  if (config.volumeName) {
    return (
      `type=volume,source=${config.volumeName},target=/workspace,` +
      `volume-subpath=${config.volumeSubpath}${mountMode}`
    );
  }
  return (
    `type=bind,source=${escapeMountValue(config.repositoryPath)},` +
    `target=/workspace${mountMode}`
  );
}

function normalizeCommand(value) {
  if (!Array.isArray(value) || !value.length || value.length > 64) {
    throw new SandboxExecutionError(
      "The sandbox command must contain 1-64 arguments.",
    );
  }
  return value.map((part, index) =>
    requiredToken(part, `command[${index}]`, 4_096),
  );
}

function normalizeRuntime(value) {
  const runtime = String(value || "").trim().toLowerCase();
  if (!SUPPORTED_RUNTIMES.has(runtime)) {
    throw new SandboxExecutionError(
      `Unsupported sandbox runtime "${runtime}".`,
    );
  }
  return runtime;
}

function normalizeImage(value) {
  const image = requiredToken(value, "image", 512);
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(image) ||
    image.startsWith("-")
  ) {
    throw new SandboxExecutionError("The sandbox image reference is invalid.");
  }
  return image;
}

function normalizeContainerName(value) {
  const name = String(value || "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)) {
    throw new SandboxExecutionError("The sandbox container name is invalid.");
  }
  return name;
}

function normalizeMemory(value) {
  const memory = String(value || "").trim().toLowerCase();
  if (!/^[1-9][0-9]{0,5}[kmg]$/.test(memory)) {
    throw new SandboxExecutionError("Sandbox memory limits must use k, m, or g.");
  }
  return memory;
}

function normalizeCpus(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0.1 || number > 16) {
    throw new SandboxExecutionError("Sandbox CPU limits must be between 0.1 and 16.");
  }
  return String(Math.round(number * 100) / 100);
}

function requiredToken(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) {
    throw new SandboxExecutionError(`${field} must be a non-empty string.`);
  }
  const normalized = value.trim();
  if (normalized.length > maximum || normalized.includes("\0")) {
    throw new SandboxExecutionError(`${field} is invalid.`);
  }
  return normalized;
}

function hasText(value) {
  return typeof value === "string" && Boolean(value.trim());
}

function escapeMountValue(value) {
  const normalized = String(value).replaceAll("\\", "/");
  if (/[\r\n,]/.test(normalized)) {
    throw new SandboxExecutionError(
      "The repository path cannot contain commas or newlines.",
    );
  }
  return normalized;
}

function serializeInput(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value ?? {});
  } catch (error) {
    throw new SandboxExecutionError(
      `The sandbox input is not serializable: ${errorMessage(error)}`,
    );
  }
  if (serialized.length > 120_000) {
    throw new SandboxExecutionError(
      "The sandbox input exceeds the 120,000 character limit.",
    );
  }
  return `${serialized}\n`;
}

function sandboxProcessEnvironment(env) {
  const allowed = [
    "PATH",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "CONTAINER_CONNECTION",
    "CONTAINER_HOST",
    "CONTAINER_SSHKEY",
    "DOCKER_HOST",
    "DOCKER_CONFIG",
    "XDG_RUNTIME_DIR",
  ];
  return Object.fromEntries(
    allowed
      .map((key) => [key, env[key]])
      .filter(([, value]) => typeof value === "string"),
  );
}

function appendBounded(chunks, chunk, currentBytes) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  const remaining = MAX_CAPTURE_BYTES - currentBytes;
  if (remaining <= 0) return currentBytes;
  const accepted = buffer.length <= remaining ? buffer : buffer.subarray(0, remaining);
  chunks.push(accepted);
  return currentBytes + accepted.length;
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "unknown error");
}
