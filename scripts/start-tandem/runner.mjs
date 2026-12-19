import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseStartArgs, USAGE, UsageError } from "./args.mjs";
import {
  findMissingOllamaModels,
  probeDistributedApi,
  probeNativeApi,
  probeOllamaService,
  probeTandemUi,
} from "./probes.mjs";
import { inspectEnvironment, verifyOllamaServices } from "./preflight.mjs";
import {
  CancelledError,
  TimeoutError,
  commandFailure,
  launchDetached,
  pollUntil,
  runCommandAsync,
  startManagedProcess,
  stopManagedProcess,
} from "./system.mjs";

const SCRIPT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const DEFAULT_TIMEOUTS = {
  dockerEngineMs: 180_000,
  ollamaMs: 60_000,
  composeUpMs: 300_000,
  composeReadyMs: 180_000,
  nativeApiMs: 60_000,
  viteMs: 60_000,
  composeStopMs: 60_000,
};

export const COMPOSE_UP_ARGS = Object.freeze([
  "compose",
  "up",
  "-d",
  "--no-build",
  "--pull",
  "never",
]);
export const COMPOSE_PS_ARGS = Object.freeze([
  "compose",
  "ps",
  "--all",
  "--format",
  "json",
]);
export const COMPOSE_STOP_ARGS = Object.freeze(["compose", "stop"]);

export class StartupError extends Error {
  constructor(message, fix = "") {
    super(message);
    this.name = "StartupError";
    this.fix = fix;
  }
}

class PrerequisiteError extends Error {
  constructor(issues) {
    super("One or more required environments are unavailable.");
    this.name = "PrerequisiteError";
    this.issues = issues;
  }
}

export function parseComposePsOutput(output) {
  const text = String(output || "").trim();
  if (!text) return [];

  let entries = null;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) entries = parsed;
    else if (Array.isArray(parsed?.Items)) entries = parsed.Items;
    else if (parsed && typeof parsed === "object") entries = [parsed];
  } catch {
    entries = null;
  }

  if (!entries) {
    entries = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith("{")) {
        throw new StartupError(
          `Docker Compose returned unexpected ps output: ${trimmed.slice(0, 300)}`,
        );
      }
      try {
        entries.push(JSON.parse(trimmed));
      } catch (error) {
        throw new StartupError(
          `Docker Compose returned invalid JSON from ps: ${errorMessage(error)}`,
        );
      }
    }
  }

  return entries
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => ({
      id: String(readField(entry, "ID", "Id", "id") || "").trim(),
      service: String(readField(entry, "Service", "service") || "").trim(),
      state: String(readField(entry, "State", "state") || "")
        .trim()
        .toLowerCase(),
      health: String(readField(entry, "Health", "health") || "")
        .trim()
        .toLowerCase(),
      exitCode: toExitCode(readField(entry, "ExitCode", "exitCode")),
    }))
    .filter((entry) => entry.service || entry.id);
}

export function evaluateComposeHealth(entries, analysis) {
  const required = Array.isArray(analysis?.longRunningServices)
    ? analysis.longRunningServices
    : [];
  const healthchecks = analysis?.healthchecks || {};
  const byService = new Map(
    (entries || [])
      .filter((entry) => entry?.service)
      .map((entry) => [entry.service, entry]),
  );
  const problems = [];

  for (const service of required) {
    const entry = byService.get(service);
    if (!entry) {
      problems.push(`${service} has no container.`);
      continue;
    }
    if (entry.state !== "running") {
      problems.push(
        `${service} is ${entry.state || "not running"}${formatExitCode(entry.exitCode)}.`,
      );
      continue;
    }
    if (healthchecks[service] && entry.health !== "healthy") {
      problems.push(
        `${service} health is ${entry.health || "not reported"}; expected healthy.`,
      );
    } else if (
      entry.health &&
      !["healthy", "none"].includes(entry.health)
    ) {
      problems.push(
        `${service} health is ${entry.health}; expected healthy or none.`,
      );
    }
  }

  return {
    ready: problems.length === 0,
    problems,
  };
}

export function waitForManagedProcesses(records, options = {}) {
  const { signal } = options;
  if (!records || records.length === 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new CancelledError());

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new CancelledError());
    signal?.addEventListener("abort", onAbort, { once: true });

    for (const record of records) {
      record.done.then((result) => {
        if (settled) return;
        const exitLabel = result.error
          ? errorMessage(result.error)
          : `exit code ${result.code ?? "unknown"}${result.signal ? `, signal ${result.signal}` : ""}`;
        finish(
          new StartupError(
            `${record.name} stopped unexpectedly (${exitLabel}).`,
            "Review the process output above, correct the problem, and retry.",
          ),
        );
      });
    }
  });
}

export function formatStartupSummary(environment) {
  const lines = [];
  if (environment.native?.enabled) {
    lines.push(
      `Workspace UI: ${environment.native.uiUrl} (${environment.native.uiReuse ? "reused" : "started"})`,
    );
    lines.push(
      `Native API: ${environment.native.apiUrl} (${environment.native.apiReuse ? "reused" : "started"})`,
    );
    lines.push(`OpenAPI: ${environment.native.apiUrl}/api/openapi.json`);
  }
  if (environment.distributed?.enabled) {
    const status = environment.distributed.stackReuse ? "reused" : "started";
    lines.push(
      `Distributed API: http://127.0.0.1:${environment.distributed.hostPort} (${status}; readiness: /readyz)`,
    );
  }
  return lines.join("\n");
}

export async function runCli(options = {}) {
  const io = options.io || defaultIo();
  const argv = options.argv ?? process.argv.slice(2);
  let args;
  try {
    args = parseStartArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.log(`[startup] ${error.message}`);
      io.log("Run `start-tandem.cmd --help` for supported options.");
      return 2;
    }
    throw error;
  }

  if (args.help) {
    io.log(USAGE.trimEnd());
    return 0;
  }

  const root = options.root || SCRIPT_ROOT;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const fetchImpl = options.fetchImpl || fetch;
  const dependencies = buildDependencies(options);
  const signalScope = createSignalScope(options.signal, io);
  const launched = {
    providers: [],
    native: [],
    composeAttempted: false,
  };
  let environment = null;

  try {
    if (signalScope.signal?.aborted) throw new CancelledError();
    const environmentLabel =
      args.mode === "all"
        ? "native and distributed"
        : args.mode === "local"
          ? "native"
          : "distributed";
    io.log(
      `[startup] Checking the ${environmentLabel} environment(s)...`,
    );
    environment = await dependencies.inspectEnvironment({
      root,
      mode: args.mode,
      checkOnly: args.checkOnly,
      env,
      platform,
      fetchImpl,
    });
    renderChecks(io, environment.checks);
    renderIssues(io, environment.issues);

    if (environment.issues.length > 0) {
      io.log("[startup] Nothing was started. Resolve the items above and retry.");
      return 1;
    }
    if (args.checkOnly) {
      renderNotes(io, environment.notes);
      io.log("[startup] Preflight passed. No services were started.");
      return 0;
    }
    throwIfAborted(signalScope.signal);

    environment = await ensureDockerEngine(
      environment,
      dependencies,
      {
        root,
        env,
        platform,
        fetchImpl,
        signal: signalScope.signal,
        timeoutMs: options.timeouts?.dockerEngineMs,
        io,
      },
    );

    await startOllamaProviders(environment, launched.providers, dependencies, {
      root,
      env,
      fetchImpl,
      signal: signalScope.signal,
      timeoutMs: options.timeouts?.ollamaMs,
      io,
    });

    if (environment.distributed?.enabled) {
      if (!environment.distributed.stackReuse) {
        launched.composeAttempted = true;
        await startCompose(environment.distributed, dependencies, {
          root,
          env,
          signal: signalScope.signal,
          timeoutMs: options.timeouts?.composeUpMs,
          io,
        });
      }
      await verifyDistributedStack(environment.distributed, dependencies, {
        root,
        env,
        fetchImpl,
        signal: signalScope.signal,
        timeoutMs: options.timeouts?.composeReadyMs,
        io,
      });
    }

    if (environment.native?.enabled) {
      await startNativeServices(environment.native, launched.native, dependencies, {
        root,
        env,
        fetchImpl,
        signal: signalScope.signal,
        apiTimeoutMs: options.timeouts?.nativeApiMs,
        uiTimeoutMs: options.timeouts?.viteMs,
        io,
      });
    }

    await verifyConfiguredOllama(environment, dependencies, {
      fetchImpl,
      signal: signalScope.signal,
    });

    const summary = formatStartupSummary(environment);
    if (summary) io.log(`[startup] Ready.\n${summary}`);
    renderNotes(io, environment.notes);

    const backgroundRecords = launched.providers.filter(
      (record) => record.detached,
    );
    const foregroundRecords = [...launched.native, ...launched.providers].filter(
      (record) => !record.detached,
    );
    if (backgroundRecords.length > 0) {
      io.log(
        `[startup] Detached background services: ${backgroundRecords.map((record) => record.name).join(", ")}. They keep running when this launcher exits.`,
      );
    }

    if (args.mode === "distributed" || foregroundRecords.length === 0) {
      if (environment.distributed?.enabled) {
        io.log(
          "[startup] Compose services continue in the background. Stop them with `docker compose stop`; named volumes are preserved.",
        );
      }
      return 0;
    }

    io.log(
      "[startup] Press Ctrl+C to stop the processes launched by this window. Docker Desktop and Compose containers are left running.",
    );
    await dependencies.waitForManagedProcesses(foregroundRecords, {
      signal: signalScope.signal,
    });
    return 0;
  } catch (error) {
    const cancelled = isCancellation(error, signalScope.signal);
    await cleanupLaunched(launched, dependencies, {
      root,
      env,
      io,
      dockerCli: environment?.distributed?.dockerCli,
      stopCompose: launched.composeAttempted && !cancelled,
      composeStopTimeoutMs: options.timeouts?.composeStopMs,
    });

    if (cancelled) {
      io.log(
        "[startup] Interrupted. Processes launched by this window were stopped; Docker Desktop and Compose containers were left running.",
      );
      return 130;
    }
    if (error instanceof PrerequisiteError) {
      renderIssues(io, error.issues);
      io.log("[startup] Startup stopped before containers or native services were started.");
      return 1;
    }
    io.log(`[startup] Error: ${errorMessage(error)}`);
    if (error?.fix) io.log(`[startup] Fix: ${error.fix}`);
    if (env.TANDEM_DEBUG_START === "1" && error?.stack) io.log(error.stack);
    return 1;
  } finally {
    signalScope.dispose();
  }
}

async function ensureDockerEngine(environment, dependencies, context) {
  if (!environment.distributed?.needsEngineStart) return environment;
  const { root, env, platform, fetchImpl, signal, timeoutMs, io } = context;
  const desktop = environment.distributed.dockerDesktopExecutable;
  const dockerCli = environment.distributed.dockerCli;
  io.log(`[startup] Starting Docker Desktop: ${desktop}`);
  await dependencies.launchDetached(desktop, [], { cwd: root, env });
  io.log("[startup] Waiting for the Docker engine...");

  let lastFailure = "Docker did not answer `docker info`.";
  try {
    await dependencies.pollUntil(
      async () => {
        const result = await dependencies.runCommandAsync(
          dockerCli,
          ["info", "--format", "{{.ServerVersion}}"],
          { cwd: root, env, timeoutMs: 5_000, signal },
        );
        throwIfAborted(signal);
        if (result.ok && String(result.stdout || "").trim()) return true;
        lastFailure = commandFailure(result);
        return false;
      },
      {
        timeoutMs: timeoutMs ?? DEFAULT_TIMEOUTS.dockerEngineMs,
        intervalMs: 1_500,
        signal,
        onProgress: (seconds) =>
          io.log(`[startup] Docker engine is still starting (${seconds}s)...`),
        timeoutMessage: "Docker Desktop did not become ready before the timeout.",
      },
    );
  } catch (error) {
    if (isCancellation(error, signal)) throw error;
    throw new StartupError(
      `${errorMessage(error)} Last docker check: ${lastFailure}`,
      "Start Docker Desktop manually, wait for `docker info` to succeed, and retry.",
    );
  }

  io.log("[startup] Docker engine is ready. Rechecking images and ports...");
  const refreshed = await dependencies.inspectEnvironment({
    root,
    mode: environment.mode,
    checkOnly: false,
    env,
    platform,
    fetchImpl,
  });
  if (refreshed.issues.length > 0) {
    throw new PrerequisiteError(refreshed.issues);
  }
  if (!refreshed.distributed?.engineRunning) {
    throw new StartupError(
      "Docker Desktop reported readiness, but the Docker engine is no longer reachable.",
      "Check Docker Desktop, then rerun the launcher.",
    );
  }
  return refreshed;
}

async function startOllamaProviders(environment, launchedProviders, dependencies, context) {
  const { root, env, fetchImpl, signal, timeoutMs, io } = context;
  const services = environment.ollama?.services || [];
  for (const service of services) {
    if (!service.needsStart) continue;
    const providerEnv = {
      ...env,
      OLLAMA_HOST: `${service.host}:${service.port}`,
      OLLAMA_MODELS: service.modelsRoot,
    };
    io.log(
      `[startup] Starting Ollama on ${service.host}:${service.port} using verified models at ${service.modelsRoot}...`,
    );
    const record = dependencies.startManagedProcess({
      name: `ollama:${service.port}`,
      command: service.executable,
      args: ["serve"],
      cwd: root,
      env: providerEnv,
      detached: true,
    });
    launchedProviders.push(record);
    await waitForOllama(record, service, {
      fetchImpl,
      signal,
      timeoutMs: timeoutMs ?? DEFAULT_TIMEOUTS.ollamaMs,
      pollUntil: dependencies.pollUntil,
      probeOllamaService: dependencies.probeOllamaService,
      io,
    });
  }
}

async function waitForOllama(record, service, context) {
  const { fetchImpl, signal, timeoutMs, pollUntil: poll, probeOllamaService: probe, io } =
    context;
  let lastState = `Ollama is not responding at ${service.baseUrl}.`;
  try {
    await poll(
      async () => {
        const result = await probe(service.baseUrl, {
          fetchImpl,
          timeoutMs: 2_000,
        });
        if (result.recognized) {
          const missing = findMissingOllamaModels(result.models, service.models);
          if (missing.length === 0) return true;
          lastState = `Waiting for local models: ${missing.map((entry) => entry.name).join(", ")}.`;
        } else {
          lastState = `Ollama is not responding with its model API at ${service.baseUrl}.`;
        }

        if (!record.isRunning()) {
          const exit = await Promise.race([record.done, Promise.resolve(null)]);
          if (result.recognized && result.models?.length && !exit) return false;
          throw new StartupError(
            `Ollama exited before becoming ready (${describeExit(exit)}).`,
            "Start `ollama serve` manually to inspect the error. The launcher does not download models.",
          );
        }
        return false;
      },
      {
        timeoutMs,
        intervalMs: 500,
        signal,
        onProgress: (seconds) =>
          io.log(`[startup] Waiting for Ollama (${seconds}s)...`),
        timeoutMessage: "Ollama did not become ready before the timeout.",
      },
    );
  } catch (error) {
    if (isCancellation(error, signal) || error instanceof StartupError) throw error;
    throw new StartupError(
      `${errorMessage(error)} ${lastState}`,
      "Check the installed Ollama installation and local models, then retry. No download was attempted.",
    );
  }
}

async function startCompose(distributed, dependencies, context) {
  const { root, env, signal, timeoutMs, io } = context;
  io.log("[startup] Starting the Docker Compose stack from existing local images...");
  const result = await dependencies.runCommandAsync(
    distributed.dockerCli,
    COMPOSE_UP_ARGS,
    {
      cwd: root,
      env,
      timeoutMs: timeoutMs ?? DEFAULT_TIMEOUTS.composeUpMs,
      signal,
    },
  );
  throwIfAborted(signal);
  if (!result.ok) {
    throw new StartupError(
      `Docker Compose could not start the stack: ${commandFailure(result)}`,
      "Inspect the reported error, repair the local Compose state, and retry. The launcher never builds or pulls images.",
    );
  }
}

async function verifyDistributedStack(distributed, dependencies, context) {
  const { root, env, fetchImpl, signal, timeoutMs, io } = context;
  let lastProblems = ["The distributed API has not reported readiness yet."];

  try {
    await dependencies.pollUntil(
      async () => {
        const probe = await dependencies.probeDistributedApi(
          distributed.hostPort,
          { fetchImpl, timeoutMs: 2_000 },
        );
        const psResult = await dependencies.runCommandAsync(
          distributed.dockerCli,
          COMPOSE_PS_ARGS,
          { cwd: root, env, timeoutMs: 15_000, signal },
        );
        throwIfAborted(signal);
        if (!psResult.ok) {
          throw new StartupError(
            `Could not inspect Compose service health: ${commandFailure(psResult)}`,
            "Run `docker compose ps` manually and retry.",
          );
        }

        let entries = parseComposePsOutput(psResult.stdout);
        entries = await addMissingContainerHealth(
          entries,
          distributed.analysis?.healthchecks || {},
          distributed.dockerCli,
          { root, env, signal, runCommandAsync: dependencies.runCommandAsync },
        );
        const health = evaluateComposeHealth(entries, distributed.analysis);
        lastProblems = [];
        if (!probe.ready) {
          lastProblems.push(
            `Distributed API readiness returned HTTP ${probe.status ?? "unreachable"}.`,
          );
        }
        lastProblems.push(...health.problems);
        return probe.ready && health.ready;
      },
      {
        timeoutMs: timeoutMs ?? DEFAULT_TIMEOUTS.composeReadyMs,
        intervalMs: 1_000,
        signal,
        onProgress: (seconds) =>
          io.log(`[startup] Waiting for Compose health (${seconds}s)...`),
        timeoutMessage: "The distributed stack did not become ready before the timeout.",
      },
    );
  } catch (error) {
    if (isCancellation(error, signal) || error instanceof StartupError) throw error;
    throw new StartupError(
      `${errorMessage(error)} ${lastProblems.join(" ")}`.trim(),
      "Inspect `docker compose ps` and `docker compose logs`, then retry.",
    );
  }
  io.log("[startup] Distributed API and Compose service health checks passed.");
}

async function addMissingContainerHealth(
  entries,
  healthchecks,
  dockerCli,
  options,
) {
  const enriched = [];
  for (const entry of entries) {
    if (
      healthchecks[entry.service] &&
      !entry.health &&
      entry.id &&
      entry.state === "running"
    ) {
      const result = await options.runCommandAsync(
        dockerCli,
        [
          "inspect",
          "--format",
          "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
          entry.id,
        ],
        {
          cwd: options.root,
          env: options.env,
          timeoutMs: 10_000,
          signal: options.signal,
        },
      );
      throwIfAborted(options.signal);
      if (result.ok) {
        enriched.push({
          ...entry,
          health: String(result.stdout || "").trim().toLowerCase(),
        });
        continue;
      }
    }
    enriched.push(entry);
  }
  return enriched;
}

async function startNativeServices(native, launchedNative, dependencies, context) {
  const { root, env, fetchImpl, signal, apiTimeoutMs, uiTimeoutMs, io } = context;

  if (!native.apiReuse) {
    io.log(`[startup] Starting the native API on port ${native.port}...`);
    const record = dependencies.startManagedProcess({
      name: "api",
      command: dependencies.nodeExecutable,
      args: [path.join(root, "server", "index.mjs")],
      cwd: root,
      env: { ...env },
    });
    launchedNative.push(record);
    await waitForManagedProbe(record, "Native API", {
      probe: () =>
        dependencies.probeNativeApi(native.port, {
          fetchImpl,
          timeoutMs: 2_000,
        }),
      timeoutMs: apiTimeoutMs ?? DEFAULT_TIMEOUTS.nativeApiMs,
      pollUntil: dependencies.pollUntil,
      signal,
      io,
      timeoutLabel: "Native API did not become ready before the timeout.",
      lastState: () => `Waiting for ${native.apiUrl}/api/health/ready.`,
      fix: "Review the API output above, correct the configuration or port conflict, and retry.",
    });
  } else {
    io.log(`[startup] Reusing the healthy native API on port ${native.port}.`);
  }

  if (!native.uiReuse) {
    io.log(`[startup] Starting the Vite workspace on port ${native.uiPort}...`);
    const record = dependencies.startManagedProcess({
      name: "vite",
      command: dependencies.nodeExecutable,
      args: [path.join(root, "node_modules", "vite", "bin", "vite.js")],
      cwd: root,
      env: {
        ...env,
        TANDEM_DEV_API_PORT: String(native.port),
      },
    });
    launchedNative.push(record);
    await waitForManagedProbe(record, "Vite workspace", {
      probe: () =>
        dependencies.probeTandemUi(native.uiPort, {
          fetchImpl,
          timeoutMs: 2_000,
        }),
      timeoutMs: uiTimeoutMs ?? DEFAULT_TIMEOUTS.viteMs,
      pollUntil: dependencies.pollUntil,
      signal,
      io,
      timeoutLabel: "The Vite workspace did not become ready before the timeout.",
      lastState: () => `Waiting for ${native.uiUrl}.`,
      fix: "Review the Vite output above, check port 5173, and retry.",
    });
  } else {
    io.log(`[startup] Reusing the Tandem workspace already running on port ${native.uiPort}.`);
  }
}

async function waitForManagedProbe(record, label, options) {
  let lastState = "";
  try {
    await options.pollUntil(
      async () => {
        const result = await options.probe();
        if (result.ready) return true;
        lastState = options.lastState(result);
        if (!record.isRunning()) {
          const exit = await Promise.race([record.done, Promise.resolve(null)]);
          throw new StartupError(
            `${label} exited before becoming ready (${describeExit(exit)}).`,
            options.fix,
          );
        }
        return false;
      },
      {
        timeoutMs: options.timeoutMs,
        intervalMs: 500,
        signal: options.signal,
        onProgress: (seconds) =>
          options.io.log(`[startup] Waiting for ${label} (${seconds}s)...`),
        timeoutMessage: options.timeoutLabel,
      },
    );
  } catch (error) {
    if (
      isCancellation(error, options.signal) ||
      error instanceof StartupError
    ) {
      throw error;
    }
    throw new StartupError(
      `${errorMessage(error)} ${lastState}`.trim(),
      options.fix,
    );
  }
}

async function verifyConfiguredOllama(environment, dependencies, context) {
  const services = environment.ollama?.services || [];
  if (services.length === 0) return;
  throwIfAborted(context.signal);
  const problems = await dependencies.verifyOllamaServices(services, {
    fetchImpl: context.fetchImpl,
  });
  if (problems.length > 0) {
    throw new StartupError(
      problems.join("\n"),
      "Start the configured Ollama service with its local models available, then retry.",
    );
  }
}

async function cleanupLaunched(launched, dependencies, context) {
  const { root, env, io, stopCompose, composeStopTimeoutMs } = context;
  for (const record of [...launched.native].reverse()) {
    await stopRecord(record, dependencies.stopManagedProcess, io);
  }

  if (stopCompose && launched.composeAttempted) {
    io.log("[startup] Restoring the previous Compose state with `docker compose stop`...");
    const result = await dependencies.runCommandAsync(
      context.dockerCli || findDockerCliFromEnvironment(context),
      COMPOSE_STOP_ARGS,
      {
        cwd: root,
        env,
        timeoutMs: composeStopTimeoutMs ?? DEFAULT_TIMEOUTS.composeStopMs,
      },
    );
    if (!result?.ok) {
      io.log(
        `[startup] Warning: could not stop Compose containers: ${commandFailure(result)}`,
      );
    }
  }

  for (const record of [...launched.providers].reverse()) {
    await stopRecord(record, dependencies.stopManagedProcess, io);
  }
}

async function stopRecord(record, stopManagedProcessImpl, io) {
  if (!record?.isRunning()) return;
  io.log(`[startup] Stopping ${record.name}...`);
  try {
    const stopped = await stopManagedProcessImpl(record);
    if (!stopped) io.log(`[startup] Warning: ${record.name} did not stop cleanly.`);
  } catch (error) {
    io.log(`[startup] Warning: ${record.name} stop failed: ${errorMessage(error)}`);
  }
}

function findDockerCliFromEnvironment(context) {
  return context.dockerCli || "docker";
}

function buildDependencies(options) {
  return {
    inspectEnvironment:
      options.inspectEnvironment || inspectEnvironment,
    runCommandAsync: options.runCommandAsync || runCommandAsync,
    launchDetached: options.launchDetached || launchDetached,
    startManagedProcess:
      options.startManagedProcess || startManagedProcess,
    stopManagedProcess:
      options.stopManagedProcess || stopManagedProcess,
    pollUntil: options.pollUntil || pollUntil,
    probeNativeApi: options.probeNativeApi || probeNativeApi,
    probeTandemUi: options.probeTandemUi || probeTandemUi,
    probeDistributedApi:
      options.probeDistributedApi || probeDistributedApi,
    probeOllamaService:
      options.probeOllamaService || probeOllamaService,
    verifyOllamaServices:
      options.verifyOllamaServices || verifyOllamaServices,
    waitForManagedProcesses:
      options.waitForManagedProcesses || waitForManagedProcesses,
    nodeExecutable: options.nodeExecutable || process.execPath,
  };
}

function createSignalScope(externalSignal, io) {
  if (externalSignal) {
    return { signal: externalSignal, dispose() {} };
  }
  const controller = new AbortController();
  const handlers = new Map();
  for (const signalName of ["SIGINT", "SIGTERM"]) {
    const handler = () => {
      if (controller.signal.aborted) return;
      io.log(`[startup] Received ${signalName}; stopping managed processes...`);
      controller.abort(new CancelledError());
    };
    handlers.set(signalName, handler);
    process.on(signalName, handler);
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const [signalName, handler] of handlers) {
        process.removeListener(signalName, handler);
      }
    },
  };
}

function renderChecks(io, checks) {
  for (const check of checks || []) {
    if (check.status === "fail") continue;
    const prefix = check.status === "warn" ? "[WARN]" : "[ OK ]";
    io.log(`${prefix} ${check.label}${check.detail ? `: ${check.detail}` : ""}`);
  }
}

function renderIssues(io, issues) {
  for (const issue of issues || []) {
    io.log(`[FAIL] ${indentContinuation(issue.message)}`);
    if (issue.fix) io.log(`       Fix: ${indentContinuation(issue.fix, 12)}`);
  }
}

function renderNotes(io, notes) {
  for (const note of notes || []) io.log(`[NOTE] ${note}`);
}

function indentContinuation(value, spaces = 7) {
  return String(value).replace(/\n/g, `\n${" ".repeat(spaces)}`);
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new CancelledError();
}

function isCancellation(error, signal) {
  return Boolean(
    error instanceof CancelledError ||
      error?.name === "CancelledError" ||
      signal?.aborted,
  );
}

function readField(entry, ...names) {
  for (const name of names) {
    if (Object.hasOwn(entry, name)) return entry[name];
  }
  return undefined;
}

function toExitCode(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function formatExitCode(exitCode) {
  return exitCode == null ? "" : ` (exit code ${exitCode})`;
}

function describeExit(exit) {
  if (!exit) return "exit status unknown";
  if (exit.error) return errorMessage(exit.error);
  return `exit code ${exit.code ?? "unknown"}${exit.signal ? `, signal ${exit.signal}` : ""}`;
}

function defaultIo() {
  return {
    log(message) {
      console.log(message);
    },
  };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
