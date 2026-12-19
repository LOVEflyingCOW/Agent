import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { normalizeHostname } from "./checks.mjs";

export class CancelledError extends Error {
  constructor(message = "Operation cancelled.") {
    super(message);
    this.name = "CancelledError";
  }
}

export class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "TimeoutError";
  }
}

export function locateExecutableOnPath(
  command,
  env = process.env,
  platform = process.platform,
) {
  if (!command) return null;
  const direct = candidatePath(command, env);
  if (direct && isFile(direct)) return direct;
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return null;
  }

  const pathValue = env.PATH || env.Path || "";
  const extensions =
    platform === "win32"
      ? pathExtensionCandidates(command, env.PATHEXT)
      : [command];

  for (const directory of pathValue.split(path.delimiter)) {
    const cleaned = directory.trim().replace(/^"(.*)"$/, "$1");
    if (!cleaned) continue;
    for (const executable of extensions) {
      const candidate = candidatePath(path.join(cleaned, executable), env);
      if (candidate && isFile(candidate)) return candidate;
    }
  }
  return null;
}

export function locateOllamaExecutable(
  env = process.env,
  platform = process.platform,
) {
  const explicit = [
    env.TANDEM_OLLAMA_EXE,
    env.OLLAMA_EXE,
    ...(platform === "win32"
      ? [
          env.LOCALAPPDATA &&
            path.join(env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe"),
          env.ProgramFiles && path.join(env.ProgramFiles, "Ollama", "ollama.exe"),
          env["ProgramFiles(x86)"] &&
            path.join(env["ProgramFiles(x86)"], "Ollama", "ollama.exe"),
        ]
      : [path.join("/usr/local/bin/ollama"), path.join("/usr/bin/ollama")]),
  ];
  for (const entry of explicit) {
    if (!entry) continue;
    const resolved = candidatePath(String(entry), env);
    if (resolved && isFile(resolved)) return resolved;
  }
  return locateExecutableOnPath("ollama", env, platform);
}

export function locateDockerDesktopExecutable(
  env = process.env,
  platform = process.platform,
) {
  const candidates = [
    env.TANDEM_DOCKER_DESKTOP_EXE,
    ...(platform === "win32"
      ? [
          env.ProgramFiles &&
            path.join(
              env.ProgramFiles,
              "Docker",
              "Docker",
              "Docker Desktop.exe",
            ),
          env.ProgramW6432 &&
            path.join(
              env.ProgramW6432,
              "Docker",
              "Docker",
              "Docker Desktop.exe",
            ),
          env["ProgramFiles(x86)"] &&
            path.join(
              env["ProgramFiles(x86)"],
              "Docker",
              "Docker",
              "Docker Desktop.exe",
            ),
          env.LOCALAPPDATA &&
            path.join(
              env.LOCALAPPDATA,
              "Docker",
              "Docker Desktop.exe",
            ),
        ]
      : platform === "darwin"
        ? [
            "/Applications/Docker.app/Contents/MacOS/Docker Desktop",
            "/Applications/Docker.app/Contents/MacOS/docker",
          ]
        : []),
  ];

  for (const entry of candidates) {
    if (!entry) continue;
    const resolved = candidatePath(String(entry), env);
    if (resolved && isFile(resolved)) return resolved;
  }
  return null;
}

export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env || process.env,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    windowsHide: true,
  });
  return commandResult(result);
}

export function runCommandAsync(command, args = [], options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        ok: false,
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        error,
        timedOut: false,
        aborted: false,
      });
      return;
    }

    const maxBytes = options.maxBuffer ?? 4 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    const onAbort = () => {
      aborted = true;
      killChildImmediately(child);
    };

    const finish = (code, signal, error = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        ok: !error && code === 0 && !timedOut && !aborted,
        code,
        signal,
        stdout,
        stderr,
        error,
        timedOut,
        aborted,
      });
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout = appendBounded(stdout, chunk, maxBytes);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = appendBounded(stderr, chunk, maxBytes);
    });
    child.once("error", (error) => finish(null, null, error));
    child.once("close", (code, signal) => finish(code, signal));

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        killChildImmediately(child);
      }, options.timeoutMs);
    }

    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export function launchDetached(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    const onError = (error) => {
      child.removeListener("spawn", onSpawn);
      reject(error);
    };
    const onSpawn = () => {
      child.removeListener("error", onError);
      child.unref();
      resolve(child.pid);
    };
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
}

export function probeLocalPort(host, port, timeoutMs = 750) {
  return new Promise((resolve) => {
    const target = probeHost(host);
    const socket = net.createConnection({ host: target, port });
    let settled = false;
    const finish = (state, error = null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ state, error });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish("open"));
    socket.once("timeout", () => finish("unknown", "Connection timed out."));
    socket.once("error", (error) => {
      if (error?.code === "ECONNREFUSED") {
        finish("closed", error);
      } else {
        finish("unknown", error);
      }
    });
  });
}

export async function requestHttp(url, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: options.method || "GET",
      headers: options.headers,
      body: options.body,
      redirect: "manual",
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      reachable: true,
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      text,
      json,
      error: null,
    };
  } catch (error) {
    return {
      reachable: false,
      ok: false,
      status: null,
      headers: null,
      text: "",
      json: null,
      error,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sleep(milliseconds, signal) {
  if (signal?.aborted) throw new CancelledError();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollUntil(operation, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 500;
  let lastProgressAt = 0;
  let lastValue;

  while (Date.now() - startedAt <= timeoutMs) {
    if (options.signal?.aborted) throw new CancelledError();
    lastValue = await operation();
    if (lastValue) return lastValue;

    const now = Date.now();
    if (options.onProgress && now - lastProgressAt >= (options.progressMs ?? 5_000)) {
      lastProgressAt = now;
      options.onProgress(Math.round((now - startedAt) / 1000));
    }
    await sleep(
      Math.min(intervalMs, Math.max(0, startedAt + timeoutMs - Date.now())),
      options.signal,
    );
  }

  throw new TimeoutError(
    options.timeoutMessage ||
      `Timed out after ${Math.round(timeoutMs / 1000)} seconds.`,
  );
}

export function startManagedProcess(options) {
  const name = options.name;
  const detached = Boolean(options.detached);
  const logs = [];
  let finished = false;
  let spawnError = null;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const child = spawn(options.command, options.args || [], {
    cwd: options.cwd,
    env: options.env || process.env,
    detached,
    stdio: detached ? "ignore" : ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const emitLine = (source, line) => {
    const normalized = String(line).replace(/\r$/, "").slice(0, 8_000);
    const formatted = `[${name}:${source}] ${normalized}`;
    logs.push(formatted);
    if (logs.length > 100) logs.shift();
    options.onOutput?.(formatted);
  };
  if (!detached) {
    attachLineForwarder(child.stdout, "out", emitLine);
    attachLineForwarder(child.stderr, "err", emitLine);
  }

  const finish = (result) => {
    if (finished) return;
    finished = true;
    resolveDone(result);
    options.onExit?.(result);
  };

  child.once("error", (error) => {
    spawnError = error;
    finish({ code: null, signal: null, error });
  });
  child.once("exit", (code, signal) => {
    finish({ code, signal, error: null });
  });
  if (detached) child.unref();

  return {
    name,
    child,
    detached,
    done,
    logs,
    isRunning() {
      return (
        !finished &&
        !spawnError &&
        child.exitCode === null &&
        child.signalCode === null
      );
    },
  };
}

export async function stopManagedProcess(record, options = {}) {
  if (!record?.isRunning()) return true;
  const graceMs = options.graceMs ?? 3_000;
  const pid = record.child.pid;

  if (record.detached && Number.isInteger(pid)) {
    if (process.platform === "win32") {
      runCommand("taskkill", ["/PID", String(pid), "/T", "/F"], {
        timeoutMs: 10_000,
      });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        // The process group may already have exited.
      }
    }
    const graceful = await Promise.race([
      record.done.then(() => true),
      sleep(Math.min(graceMs, 1_500)).then(() => false),
    ]);
    if (graceful || !record.isRunning()) return true;
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // The process group exited between the check and the signal.
      }
    }
    await Promise.race([record.done, sleep(2_000)]);
    return !record.isRunning();
  }

  try {
    record.child.kill("SIGTERM");
  } catch {
    return !record.isRunning();
  }

  const graceful = await Promise.race([
    record.done.then(() => true),
    sleep(Math.min(graceMs, 1_500)).then(() => false),
  ]);
  if (graceful || !record.isRunning()) return true;

  if (Number.isInteger(pid)) {
    if (process.platform === "win32") {
      runCommand(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { timeoutMs: 10_000 },
      );
    } else {
      try {
        record.child.kill("SIGKILL");
      } catch {
        // The process may have exited between the check and the signal.
      }
    }
  }

  await Promise.race([record.done, sleep(2_000)]);
  return !record.isRunning();
}

export function commandFailure(result) {
  if (result?.error?.message) return result.error.message;
  const detail = String(result?.stderr || result?.stdout || "").trim();
  if (detail) return detail.slice(-4_000);
  if (result?.timedOut) return "The command timed out.";
  if (result?.aborted) return "The command was cancelled.";
  return `Process exited with code ${result?.code ?? "unknown"}.`;
}

export function formatHostForUrl(host) {
  const normalized = normalizeHostname(host);
  return normalized.includes(":") ? `[${normalized}]` : normalized;
}

function probeHost(host) {
  const normalized = normalizeHostname(host);
  if (normalized === "0.0.0.0") return "127.0.0.1";
  if (normalized === "::") return "::1";
  return normalized;
}

function attachLineForwarder(stream, source, emit) {
  if (!stream) return;
  let remainder = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    remainder += chunk;
    const lines = remainder.split(/\r?\n/);
    remainder = lines.pop() ?? "";
    for (const line of lines) emit(source, line);
  });
  stream.on("end", () => {
    if (remainder) emit(source, remainder);
  });
}

function killChildImmediately(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!Number.isInteger(pid)) return;
  if (process.platform === "win32") {
    runCommand("taskkill", ["/PID", String(pid), "/T", "/F"], {
      timeoutMs: 10_000,
    });
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      // The child exited before the signal was sent.
    }
  }
}

function commandResult(result) {
  return {
    ok: !result.error && result.status === 0,
    code: result.status,
    signal: result.signal,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error || null,
    timedOut: Boolean(result.error?.code === "ETIMEDOUT"),
    aborted: false,
  };
}

function pathExtensionCandidates(command, pathExt) {
  const extensions = String(pathExt || ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const candidates = [command];
  if (!path.extname(command)) {
    for (const extension of extensions) {
      candidates.push(`${command}${extension}`);
    }
  }
  return [...new Set(candidates)];
}

function candidatePath(value, env) {
  const expanded = String(value || "").replace(
    /^~(?=$|[\\/])/,
    env.USERPROFILE || env.HOME || "~",
  );
  return path.resolve(expanded);
}

function isFile(candidate) {
  if (!existsSync(candidate)) return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function appendBounded(current, chunk, maxBytes) {
  const combined = `${current}${chunk}`;
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) return combined;
  return combined.slice(-maxBytes);
}
