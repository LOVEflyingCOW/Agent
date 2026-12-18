import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { inspectSandboxImage } from "./sandbox.mjs";

const SUPPORTED_RUNTIMES = new Set(["docker", "podman"]);
const MAX_PROTOCOL_LINE_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const WORKER_ENTRYPOINT = "/app/server/agent-worker.mjs";

export class SpecialistContainerConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "SpecialistContainerConfigError";
    this.code = "SPECIALIST_CONTAINER_CONFIG_INVALID";
  }
}

export function resolveSpecialistExecution(env = {}) {
  const execution = String(
    env.TANDEM_SPECIALIST_EXECUTION || "process",
  )
    .trim()
    .toLowerCase();
  if (execution === "process") return { execution };
  if (execution !== "container") {
    throw new SpecialistContainerConfigError(
      'TANDEM_SPECIALIST_EXECUTION must be "process" or "container".',
    );
  }

  const runtime = String(env.TANDEM_SPECIALIST_RUNTIME || "docker")
    .trim()
    .toLowerCase();
  if (!SUPPORTED_RUNTIMES.has(runtime)) {
    throw new SpecialistContainerConfigError(
      'TANDEM_SPECIALIST_RUNTIME must be "docker" or "podman".',
    );
  }
  const image = String(env.TANDEM_SPECIALIST_IMAGE || "").trim();
  if (!image) {
    throw new SpecialistContainerConfigError(
      "TANDEM_SPECIALIST_IMAGE is required when container specialists are enabled.",
    );
  }
  if (
    image.length > 512 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(image) ||
    image.startsWith("-")
  ) {
    throw new SpecialistContainerConfigError(
      "TANDEM_SPECIALIST_IMAGE is not a valid image reference.",
    );
  }

  return {
    execution,
    runtime,
    image,
    memory: memoryValue(env.TANDEM_SPECIALIST_MEMORY, "512m"),
    cpus: cpusValue(env.TANDEM_SPECIALIST_CPUS, 1),
    pidsLimit: integerValue(
      env.TANDEM_SPECIALIST_PIDS_LIMIT,
      128,
      16,
      4_096,
    ),
    tmpfsSize: memoryValue(env.TANDEM_SPECIALIST_TMPFS_SIZE, "64m"),
  };
}

export function buildSpecialistContainerArguments({
  config,
  imageId,
  role,
  containerName,
  env = {},
}) {
  if (!config || config.execution !== "container") {
    throw new SpecialistContainerConfigError(
      "A resolved container specialist configuration is required.",
    );
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(String(imageId || ""))) {
    throw new SpecialistContainerConfigError(
      "The specialist image must resolve to an immutable sha256 digest.",
    );
  }
  const normalizedRole = String(role || "").trim();
  if (!/^[a-z][a-z0-9_-]{1,79}$/.test(normalizedRole)) {
    throw new SpecialistContainerConfigError(
      "The specialist role is invalid.",
    );
  }
  const normalizedName = String(containerName || "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(normalizedName)) {
    throw new SpecialistContainerConfigError(
      "The specialist container name is invalid.",
    );
  }

  const args = [
    "run",
    "--rm",
    "--init",
    "--pull=never",
    "--name",
    normalizedName,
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
    "--workdir=/app",
    "--user=65534:65534",
    "--stop-timeout=2",
    "--label=tandem.component=specialist",
    `--label=tandem.role=${normalizedRole}`,
    "--env=HOME=/tmp",
    "--env=NO_COLOR=1",
    "--env=TANDEM_WORKER_TRANSPORT=stdio",
  ];
  for (const key of [
    "NODE_ENV",
    "TANDEM_WORKER_FAULT_ROLE",
    "TANDEM_WORKER_TOOL_POLICY_FAULT_ROLE",
  ]) {
    const value = env[key];
    if (typeof value === "string" && value && !/[\r\n\0]/.test(value)) {
      args.push(`--env=${key}=${value}`);
    }
  }
  args.push(imageId, "node", WORKER_ENTRYPOINT);
  return args;
}

/**
 * @param {{
 *   role: string;
 *   config: {
 *     execution: "container";
 *     runtime: string;
 *     image: string;
 *     memory: string;
 *     cpus: string;
 *     pidsLimit: number;
 *     tmpfsSize: string;
 *   };
 *   parentEnv?: Record<string, string | undefined>;
 *   dependencies?: {
 *     inspectImage?: (options: unknown, dependencies?: unknown) => Promise<{ imageId: string }>;
 *     execFileImpl?: (...args: any[]) => Promise<any>;
 *     spawnImpl?: (
 *       command: string,
 *       args: string[],
 *       options: import("node:child_process").SpawnOptions,
 *     ) => import("node:child_process").ChildProcess;
 *   };
 * }} options
 */
export function createContainerSpecialistChild({
  role,
  config,
  parentEnv = {},
  dependencies = {},
}) {
  const emitter = /** @type {EventEmitter & {
   *   pid: number | null;
   *   containerName: string;
   *   imageId: string | null;
   *   stderrTail?: string;
   *   connected: boolean;
   *   exitCode: number | null;
   *   signalCode: string | null;
   *   send: (message: unknown, callback?: (error: Error | null) => void) => boolean;
   *   kill: () => boolean;
   * }} */ (new EventEmitter());
  const inspectImage = dependencies.inspectImage || inspectSandboxImage;
  const spawnImpl = dependencies.spawnImpl || spawn;
  const containerName = `tandem-specialist-${role}-${randomUUID()}`;
  /** @type {import("node:child_process").ChildProcess | null} */
  let child = null;
  let connected = false;
  let exitCode = null;
  let signalCode = null;
  let disposed = false;
  let settled = false;
  let closeTimer = null;

  emitter.pid = null;
  emitter.containerName = containerName;
  emitter.imageId = null;
  Object.defineProperties(emitter, {
    connected: { get: () => connected },
    exitCode: { get: () => exitCode },
    signalCode: { get: () => signalCode },
  });

  emitter.send = (message, callback) => {
    if (!connected || !child?.stdin?.writable) {
      callback?.(new Error("The specialist container transport is closed."));
      return false;
    }
    let serialized;
    try {
      serialized = `${JSON.stringify(message)}\n`;
    } catch (error) {
      callback?.(asError(error));
      return false;
    }
    if (Buffer.byteLength(serialized) > MAX_PROTOCOL_LINE_BYTES) {
      callback?.(
        new Error("The specialist container message exceeds its size limit."),
      );
      return false;
    }
    try {
      child.stdin.write(serialized, () => callback?.(null));
      return true;
    } catch (error) {
      callback?.(asError(error));
      return false;
    }
  };

  emitter.kill = () => {
    void terminate();
    return true;
  };

  void start();
  return emitter;

  async function start() {
    try {
      const inspected = await inspectImage(
        {
          runtime: config.runtime,
          image: config.image,
        },
        {
          execFileImpl: dependencies.execFileImpl,
        },
      );
      if (disposed) {
        finish(null, "SIGTERM");
        return;
      }
      emitter.imageId = inspected.imageId;
      const args = buildSpecialistContainerArguments({
        config,
        imageId: inspected.imageId,
        role,
        containerName,
        env: parentEnv,
      });
      const spawned = spawnImpl(config.runtime, args, {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: runtimeProcessEnvironment(parentEnv),
      });
      child = spawned;
      emitter.pid = spawned.pid || null;
      connected = true;
      installProtocolReader(spawned);
      spawned.stderr?.on("data", consumeStderr);
      spawned.once("error", (error) => {
        emitter.emit(
          "error",
          new Error(
            `The specialist container client failed: ${asError(error).message}`,
          ),
        );
        finish(null, null);
      });
      spawned.once("close", (code, signalName) => {
        finish(code, signalName);
      });
    } catch (error) {
      emitter.emit(
        "error",
        new Error(`Could not start the specialist container: ${asError(error).message}`),
      );
      finish(null, null);
    }
  }

  /** @param {import("node:child_process").ChildProcess} activeChild */
  function installProtocolReader(activeChild) {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    activeChild.stdout?.on("data", (chunk) => {
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > MAX_PROTOCOL_LINE_BYTES) {
        emitter.emit(
          "error",
          new Error("The specialist container exceeded the protocol line limit."),
        );
        void terminate();
        return;
      }
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line) parseProtocolLine(line);
        newline = buffer.indexOf("\n");
      }
    });
    activeChild.stdout?.on("end", () => {
      buffer += decoder.end();
      if (buffer.trim()) parseProtocolLine(buffer.replace(/\r$/, ""));
    });
  }

  function parseProtocolLine(line) {
    if (Buffer.byteLength(line) > MAX_PROTOCOL_LINE_BYTES) {
      emitter.emit(
        "error",
        new Error("The specialist container exceeded the protocol line limit."),
      );
      void terminate();
      return;
    }
    try {
      emitter.emit("message", JSON.parse(line));
    } catch {
      emitter.emit(
        "error",
        new Error("The specialist container sent malformed JSON."),
      );
      void terminate();
    }
  }

  function consumeStderr(chunk) {
    const next = `${emitter.stderrTail || ""}${String(chunk)}`;
    emitter.stderrTail = next.slice(-MAX_STDERR_BYTES);
  }

  async function terminate() {
    if (disposed) return;
    disposed = true;
    connected = false;
    try {
      child?.stdin?.destroy();
      child?.kill();
    } catch {
      // The runtime client may already have exited.
    }
    try {
      const cleanup = spawnImpl(
        config.runtime,
        ["rm", "--force", containerName],
        {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
          env: runtimeProcessEnvironment(parentEnv),
        },
      );
      cleanup.unref?.();
      cleanup.once?.("error", () => {});
    } catch {
      // --rm is still present; forced cleanup is a second line of defense.
    }
    closeTimer = setTimeout(() => {
      finish(null, "SIGKILL");
    }, 2_000);
    closeTimer.unref?.();
  }

  function finish(code, signalName) {
    if (settled) return;
    settled = true;
    clearTimeout(closeTimer);
    connected = false;
    exitCode = Number.isInteger(code) ? code : null;
    signalCode = signalCodeValue(signalName);
    emitter.emit("exit", exitCode, signalName || null);
  }
}

function memoryValue(value, fallback) {
  const memory = String(value || fallback).trim().toLowerCase();
  if (!/^[1-9][0-9]{0,5}[kmg]$/.test(memory)) {
    throw new SpecialistContainerConfigError(
      "Specialist container memory limits must use k, m, or g.",
    );
  }
  return memory;
}

function cpusValue(value, fallback) {
  const configured = Number(value ?? fallback);
  if (!Number.isFinite(configured) || configured < 0.1 || configured > 16) {
    throw new SpecialistContainerConfigError(
      "Specialist container CPUs must be between 0.1 and 16.",
    );
  }
  return String(Math.round(configured * 100) / 100);
}

function integerValue(value, fallback, minimum, maximum) {
  const configured = Number(value ?? fallback);
  if (!Number.isInteger(configured)) {
    throw new SpecialistContainerConfigError(
      "Specialist container integer limits must be whole numbers.",
    );
  }
  return Math.min(maximum, Math.max(minimum, configured));
}

function runtimeProcessEnvironment(env) {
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

function signalCodeValue(value) {
  if (!value) return null;
  if (String(value).startsWith("SIG")) return String(value);
  return null;
}

function asError(error) {
  return error instanceof Error ? error : new Error(String(error));
}
