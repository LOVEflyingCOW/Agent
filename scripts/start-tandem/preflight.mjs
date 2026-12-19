import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analyzeComposeConfig,
  collectOllamaModels,
  inspectLocalOllamaModel,
  isLoopbackHost,
  isSupportedNodeVersion,
  normalizeHostname,
  parseNodeVersion,
} from "./checks.mjs";
import { resolveProviderConfig } from "../../server/provider.mjs";
import {
  findMissingOllamaModels,
  ollamaHostSideBaseUrl,
  probeDistributedApi,
  probeNativeApi,
  probeOllamaService,
  probeTandemUi,
} from "./probes.mjs";
import {
  commandFailure,
  locateDockerDesktopExecutable,
  locateExecutableOnPath,
  locateOllamaExecutable,
  probeLocalPort,
  runCommand,
} from "./system.mjs";

const NATIVE_UI_PORT = 5173;
const DEFAULT_NATIVE_PORT = 8787;

export async function inspectEnvironment(options) {
  const root = options.root;
  const mode = options.mode;
  const checkOnly = Boolean(options.checkOnly);
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const fetchImpl = options.fetchImpl || fetch;
  const needsLocal = mode === "all" || mode === "local";
  const needsDistributed = mode === "all" || mode === "distributed";
  const checks = [];
  const issues = [];
  const notes = [];
  const record = (status, label, detail = "") => {
    checks.push({ status, label, detail });
  };
  const addIssue = (message, fix, label = message.split("\n")[0]) => {
    issues.push({ message, fix });
    record("fail", label, message);
  };

  const nodeVersion = parseNodeVersion(process.versions.node);
  if (!isSupportedNodeVersion(`v${process.versions.node}`)) {
    addIssue(
      `Node.js 24 or newer is required; found ${nodeVersion ? `${nodeVersion.major}.${nodeVersion.minor}.${nodeVersion.patch}` : process.versions.node}.`,
      "Install Node.js 24 or newer manually, reopen this terminal, and retry. The launcher never installs software.",
      "Node.js version",
    );
  } else {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const database = new DatabaseSync(":memory:");
      database.exec("SELECT 1");
      database.close();
      record("ok", "Node.js and node:sqlite", `v${process.versions.node}`);
    } catch (error) {
      addIssue(
        `The current Node.js runtime cannot load node:sqlite: ${errorMessage(error)}`,
        "Install an official Node.js 24+ build manually; some custom builds omit node:sqlite.",
        "node:sqlite support",
      );
    }
  }

  const envPath = path.join(root, ".env");
  if (!existsSync(envPath)) {
    addIssue(
      "The repository .env file is missing.",
      "Copy .env.example to .env once, review the provider and port settings, and retry. The launcher will not create or overwrite configuration.",
      ".env configuration",
    );
  } else if (env === process.env) {
    try {
      if (typeof process.loadEnvFile !== "function") {
        addIssue(
          "process.loadEnvFile() is unavailable in this Node.js runtime.",
          "Install Node.js 24 or newer manually.",
          ".env loader",
        );
      } else {
        process.loadEnvFile(envPath);
        record("ok", ".env configuration", envPath);
      }
    } catch (error) {
      addIssue(
        `Could not load .env: ${errorMessage(error)}`,
        "Fix the syntax error in .env manually, then rerun the launcher.",
        ".env syntax",
      );
    }
  } else {
    record("ok", ".env configuration", envPath);
  }

  if (needsLocal) {
    inspectLocalPackages(root, record, addIssue);
  }

  const nativePlan = {
    enabled: needsLocal,
    host: String(env.HOST || "127.0.0.1").trim() || "127.0.0.1",
    port: validPort(env.PORT, DEFAULT_NATIVE_PORT),
    portText: String(env.PORT ?? DEFAULT_NATIVE_PORT).trim(),
    uiPort: NATIVE_UI_PORT,
    provider: null,
    apiReuse: false,
    uiReuse: false,
    apiUrl: null,
    uiUrl: `http://127.0.0.1:${NATIVE_UI_PORT}`,
  };
  const nativeOllamaRequirements = [];
  const requestedPorts = [];

  if (needsLocal) {
    if (!nativePlan.port) {
      addIssue(
        `PORT must be an integer from 1 to 65535; found "${nativePlan.portText}".`,
        "Set a valid PORT in .env, then rerun the launcher.",
        "Native API port",
      );
    } else {
      nativePlan.apiUrl = `http://127.0.0.1:${nativePlan.port}`;
      requestedPorts.push({
        port: nativePlan.port,
        label: "native API",
        host: "127.0.0.1",
      });
      const apiState = await inspectExistingNativeApi(
        nativePlan.port,
        fetchImpl,
      );
      nativePlan.apiReuse = apiState.reuse;
      if (apiState.status === "ok") {
        record("ok", "Native API port", apiState.detail);
      } else if (apiState.status === "fail") {
        addIssue(apiState.message, apiState.fix, "Native API port");
      }
    }

    requestedPorts.push({
      port: nativePlan.uiPort,
      label: "Vite workspace",
      host: "127.0.0.1",
    });
    const uiState = await inspectExistingUi(nativePlan.uiPort, fetchImpl);
    nativePlan.uiReuse = uiState.reuse;
    if (uiState.status === "ok") {
      record("ok", "Vite workspace port", uiState.detail);
    } else if (uiState.status === "fail") {
      addIssue(uiState.message, uiState.fix, "Vite workspace port");
    }

    if (!["127.0.0.1", "0.0.0.0"].includes(nativePlan.host)) {
      addIssue(
        `HOST="${nativePlan.host}" is not compatible with the checked Vite proxy at 127.0.0.1.`,
        "Leave HOST unset (default 127.0.0.1) or set HOST=0.0.0.0, then retry.",
        "Native API host",
      );
    }

    nativePlan.provider = resolveProviderConfig(env);
    if (nativePlan.provider.provider === "demo") {
      record(
        "ok",
        "Native model provider",
        "Deterministic demo (no external model calls)",
      );
    } else if (!nativePlan.provider.configured) {
      addIssue(
        `The native model provider is invalid: ${nativePlan.provider.configurationError || "missing configuration."}`,
        "Correct TANDEM_MODEL_PROVIDER and its related variables in .env, then rerun the launcher.",
        "Native model provider",
      );
    } else {
      record(
        "ok",
        "Native model provider",
        `${nativePlan.provider.providerLabel} / ${nativePlan.provider.model} (${nativePlan.provider.mode})`,
      );
      if (nativePlan.provider.provider === "ollama") {
        nativeOllamaRequirements.push({
          label: "native API",
          baseUrl: nativePlan.provider.baseUrl,
          models: collectOllamaModels(env, nativePlan.provider),
        });
      } else if (nativePlan.provider.provider !== "demo") {
        notes.push(
          `${nativePlan.provider.providerLabel} is configured and will be contacted only when the API handles a model request.`,
        );
      }
    }
  }

  const distributedPlan = {
    enabled: needsDistributed,
    dockerCli: null,
    dockerDesktopExecutable: null,
    engineRunning: false,
    engineVersion: null,
    needsEngineStart: false,
    composeConfig: null,
    analysis: null,
    hostPort: null,
    apiUrl: null,
    stackReuse: false,
    imagesVerified: false,
    missingImages: [],
  };
  const distributedOllamaRequirements = [];

  if (needsDistributed) {
    const dockerCli = locateExecutableOnPath("docker", env, platform);
    distributedPlan.dockerCli = dockerCli;
    if (!dockerCli) {
      addIssue(
        "The Docker CLI is not installed or is not on PATH.",
        "Install Docker Desktop manually, ensure `docker` works in a new terminal, and retry. The launcher never installs software.",
        "Docker CLI",
      );
    } else {
      const version = runCommand(dockerCli, ["--version"], {
        cwd: root,
        env,
        timeoutMs: 10_000,
      });
      if (!version.ok) {
        addIssue(
          `Docker CLI could not run: ${commandFailure(version)}`,
          "Repair the existing Docker installation manually, then retry.",
          "Docker CLI",
        );
      } else {
        record("ok", "Docker CLI", version.stdout.trim());
      }

      const composeVersion = runCommand(dockerCli, ["compose", "version"], {
        cwd: root,
        env,
        timeoutMs: 10_000,
      });
      if (!composeVersion.ok) {
        addIssue(
          `Docker Compose v2 is unavailable: ${commandFailure(composeVersion)}`,
          "Enable or install the Docker Compose plugin manually, then retry.",
          "Docker Compose",
        );
      } else {
        record("ok", "Docker Compose", composeVersion.stdout.trim());
        const configResult = runCommand(
          dockerCli,
          ["compose", "config", "--format", "json"],
          { cwd: root, env, timeoutMs: 30_000 },
        );
        if (!configResult.ok) {
          addIssue(
            `compose.yaml could not be rendered: ${commandFailure(configResult)}`,
            "Fix compose.yaml or .env manually, then run the launcher with --check.",
            "Compose configuration",
          );
        } else {
          try {
            distributedPlan.composeConfig = JSON.parse(configResult.stdout);
            const analysis = analyzeComposeConfig(
              distributedPlan.composeConfig,
            );
            distributedPlan.analysis = analysis;
            if (!analysis.ok) {
              addIssue(
                analysis.errors.join("\n"),
                "Correct the reported Compose or .env configuration manually, then rerun the launcher.",
                "Compose validation",
              );
            } else {
              record(
                "ok",
                "Compose configuration",
                `${analysis.services.length} services; host API port ${analysis.apiPort}`,
              );
            }
            distributedPlan.hostPort = analysis.apiPort;
            if (analysis.apiPort) {
              distributedPlan.apiUrl = `http://127.0.0.1:${analysis.apiPort}/readyz`;
              requestedPorts.push({
                port: analysis.apiPort,
                label: "distributed API",
                host: "127.0.0.1",
              });
              const stackState = await inspectExistingDistributedStack(
                analysis.apiPort,
                fetchImpl,
              );
              distributedPlan.stackReuse = stackState.reuse;
              if (stackState.status === "ok") {
                record(
                  "ok",
                  "Distributed API port",
                  stackState.detail,
                );
              } else if (stackState.status === "fail") {
                addIssue(
                  stackState.message,
                  stackState.fix,
                  "Distributed API port",
                );
              }
            }
            if (
              analysis.provider?.provider === "ollama" &&
              analysis.provider.mode === "live" &&
              !analysis.errors.some((message) =>
                message.includes("loopback address"),
              )
            ) {
              try {
                distributedOllamaRequirements.push({
                  label: "distributed API",
                  baseUrl: ollamaHostSideBaseUrl(
                    analysis.provider.rawBaseUrl,
                  ),
                  models: analysis.provider.models,
                });
              } catch (error) {
                addIssue(
                  `Distributed Ollama URL could not be parsed: ${errorMessage(error)}`,
                  "Set TANDEM_DISTRIBUTED_MODEL_BASE_URL to http://host.docker.internal:11434/v1.",
                  "Distributed model provider",
                );
              }
            }
          } catch (error) {
            addIssue(
              `Docker Compose returned invalid JSON: ${errorMessage(error)}`,
              "Repair the Docker Compose installation manually, then retry.",
              "Compose configuration",
            );
          }
        }
      }
    }

    if (dockerCli) {
      const info = runCommand(
        dockerCli,
        ["info", "--format", "{{.ServerVersion}}"],
        { cwd: root, env, timeoutMs: 8_000 },
      );
      distributedPlan.engineRunning = Boolean(
        info.ok && String(info.stdout || "").trim(),
      );
      distributedPlan.engineVersion = distributedPlan.engineRunning
        ? String(info.stdout).trim()
        : null;
      if (distributedPlan.engineRunning) {
        record("ok", "Docker engine", distributedPlan.engineVersion);
      } else {
        const desktop = locateDockerDesktopExecutable(env, platform);
        distributedPlan.dockerDesktopExecutable = desktop;
        if (!desktop) {
          addIssue(
            "Docker Desktop is not installed in a standard location and the Docker engine is not running.",
            "Start the configured Docker engine manually or install Docker Desktop; the launcher never installs or downloads it.",
            "Docker engine",
          );
        } else if (checkOnly) {
          record(
            "warn",
            "Docker engine",
            `Stopped; the launcher would start ${desktop}.`,
          );
          notes.push(
            "Docker image presence cannot be inspected while the engine is stopped. Normal startup verifies every image before starting containers.",
          );
        } else {
          distributedPlan.needsEngineStart = true;
          record(
            "ok",
            "Docker Desktop",
            `Installed; the launcher will start ${desktop}`,
          );
        }
      }
    }

    if (
      distributedPlan.engineRunning &&
      distributedPlan.analysis?.images?.length
    ) {
      const missing = findMissingDockerImages(
        dockerCli,
        distributedPlan.analysis.images,
        { cwd: root, env },
      );
      distributedPlan.missingImages = missing;
      distributedPlan.imagesVerified = true;
      if (missing.length > 0) {
        addIssue(
          `Missing local Docker images: ${missing.join(", ")}`,
          dockerImageRemediation(missing),
          "Local Docker images",
        );
      } else {
        record(
          "ok",
          "Local Docker images",
          `${distributedPlan.analysis.images.length} required image(s) present`,
        );
      }
    }
  }

  const ollama = await inspectOllamaRequirements({
    requirements: [
      ...nativeOllamaRequirements,
      ...distributedOllamaRequirements,
    ],
    env,
    platform,
    fetchImpl,
    requestedPorts,
    record,
    addIssue,
    notes,
  });

  const portGroups = new Map();
  for (const binding of requestedPorts) {
    const group = portGroups.get(binding.port) || [];
    group.push(binding);
    portGroups.set(binding.port, group);
  }
  for (const [port, bindings] of portGroups) {
    if (bindings.length <= 1) continue;
    addIssue(
      `Port ${port} is required by multiple services: ${bindings.map((entry) => entry.label).join(", ")}.`,
      "Give each service a different port in .env or compose.yaml, then rerun --check.",
      "Port allocation",
    );
  }

  return {
    mode,
    checkOnly,
    root,
    envPath,
    checks,
    issues,
    notes,
    native: nativePlan,
    distributed: distributedPlan,
    ollama,
  };
}

export function findMissingDockerImages(dockerCli, images, options = {}) {
  const missing = [];
  for (const image of images) {
    const result = runCommand(
      dockerCli,
      ["image", "inspect", "--format", "{{.Id}}", image],
      {
        cwd: options.cwd,
        env: options.env,
        timeoutMs: 10_000,
      },
    );
    if (!result.ok || !String(result.stdout || "").trim()) {
      missing.push(image);
    }
  }
  return missing;
}

export async function verifyOllamaServices(services, options = {}) {
  const problems = [];
  for (const service of services) {
    const probe = await probeOllamaService(service.baseUrl, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? 2_000,
    });
    if (!probe.recognized) {
      problems.push(
        `Ollama is not responding with its model API at ${service.baseUrl}.`,
      );
      continue;
    }
    const missing = findMissingOllamaModels(probe.models, service.models);
    if (missing.length > 0) {
      problems.push(
        `Ollama is running, but these models are unavailable: ${missing.map((entry) => entry.name).join(", ")}.`,
      );
    }
  }
  return problems;
}

export function dockerImageRemediation(images) {
  return images
    .map((image) =>
      image === "tandem-distributed-runtime:local"
        ? "docker build -f Dockerfile.distributed -t tandem-distributed-runtime:local ."
        : `docker pull ${image}`,
    )
    .join("\n");
}

function inspectLocalPackages(root, record, addIssue) {
  const nodeModules = path.join(root, "node_modules");
  const hiddenLock = path.join(nodeModules, ".package-lock.json");
  const packageFile = path.join(root, "package.json");
  const viteBin = path.join(nodeModules, "vite", "bin", "vite.js");
  const missing = [];
  let rootPackage = null;

  try {
    rootPackage = JSON.parse(readFileSync(packageFile, "utf8"));
  } catch (error) {
    addIssue(
      `package.json could not be read: ${errorMessage(error)}`,
      "Restore package.json from the repository, then rerun the launcher.",
      "Local packages",
    );
    return;
  }

  const directPackages = new Set([
    ...Object.keys(rootPackage.dependencies || {}),
    ...Object.keys(rootPackage.devDependencies || {}),
    ...Object.keys(rootPackage.optionalDependencies || {}),
  ]);
  for (const packageName of directPackages) {
    const manifest = path.join(nodeModules, ...packageName.split("/"), "package.json");
    if (!existsSync(manifest)) missing.push(packageName);
  }
  if (!existsSync(viteBin)) missing.push("vite/bin/vite.js");
  if (!existsSync(hiddenLock)) missing.push("node_modules/.package-lock.json");

  if (missing.length > 0) {
    addIssue(
      `Local Node.js packages are incomplete. Missing: ${missing.join(", ")}`,
      "Run `npm.cmd ci` once while online, then retry. The launcher never installs or downloads packages.",
      "Local packages",
    );
  } else {
    record(
      "ok",
      "Local packages",
      `${directPackages.size} direct package(s) present`,
    );
  }
}

async function inspectExistingNativeApi(port, fetchImpl) {
  const listener = await probeLocalPort("127.0.0.1", port);
  if (listener.state === "closed") {
    return { status: "ok", reuse: false, detail: `Available on ${port}` };
  }
  if (listener.state !== "open") {
    return {
      status: "fail",
      reuse: false,
      message: `Could not determine whether port ${port} is available: ${commandFailure(listener)}`,
      fix: "Inspect the port manually with `Get-NetTCPConnection`, then retry.",
    };
  }

  const probe = await probeNativeApi(port, { fetchImpl });
  if (probe.recognized && probe.ready) {
    return {
      status: "ok",
      reuse: true,
      detail: `Healthy Tandem API already listening on ${port} (${probe.body?.mode || "unknown"} mode)`,
    };
  }
  if (probe.recognized) {
    return {
      status: "fail",
      reuse: false,
      message: `A Tandem API is listening on port ${port}, but it is not ready (HTTP ${probe.status || "unknown"}).`,
      fix: "Inspect the existing API logs, stop that process if appropriate, then retry the launcher.",
    };
  }
  return {
    status: "fail",
    reuse: false,
    message: `Port ${port} is occupied by a process that is not a healthy Tandem API.`,
    fix: "Stop the unrelated process or set a different PORT in .env, then retry.",
  };
}

async function inspectExistingUi(port, fetchImpl) {
  const listener = await probeLocalPort("127.0.0.1", port);
  if (listener.state === "closed") {
    return { status: "ok", reuse: false, detail: `Available on ${port}` };
  }
  if (listener.state !== "open") {
    return {
      status: "fail",
      reuse: false,
      message: `Could not determine whether port ${port} is available: ${commandFailure(listener)}`,
      fix: "Inspect the port manually, close the conflicting listener, and retry.",
    };
  }

  const probe = await probeTandemUi(port, { fetchImpl });
  if (probe.recognized) {
    return {
      status: "ok",
      reuse: true,
      detail: `Tandem Vite workspace already listening on ${port}`,
    };
  }
  return {
    status: "fail",
    reuse: false,
    message: `Port ${port} is occupied by a process that is not the Tandem Vite workspace.`,
    fix: "Stop the unrelated process, then retry the launcher.",
  };
}

async function inspectExistingDistributedStack(port, fetchImpl) {
  const listener = await probeLocalPort("127.0.0.1", port);
  if (listener.state === "closed") {
    return { status: "ok", reuse: false, detail: `Available on ${port}` };
  }
  if (listener.state !== "open") {
    return {
      status: "fail",
      reuse: false,
      message: `Could not determine whether port ${port} is available: ${commandFailure(listener)}`,
      fix: "Inspect the port manually, close the conflicting listener, and retry.",
    };
  }

  const probe = await probeDistributedApi(port, { fetchImpl });
  if (probe.recognized && probe.ready) {
    return {
      status: "ok",
      reuse: true,
      detail: `Healthy distributed Tandem API already listening on ${port}`,
    };
  }
  if (probe.recognized) {
    return {
      status: "fail",
      reuse: false,
      message: `A distributed Tandem API is listening on port ${port}, but it is not ready (HTTP ${probe.status || "unknown"}).`,
      fix: "Inspect `docker compose ps` and `docker compose logs`, then retry.",
    };
  }
  return {
    status: "fail",
    reuse: false,
    message: `Port ${port} is occupied by a process that is not the distributed Tandem API.`,
    fix: "Stop the unrelated process or set TANDEM_DISTRIBUTED_HOST_PORT to a free port, then retry.",
  };
}

async function inspectOllamaRequirements(context) {
  const {
    requirements,
    env,
    platform,
    fetchImpl,
    requestedPorts,
    record,
    addIssue,
    notes,
  } = context;
  if (requirements.length === 0) {
    return { services: [], requiredBy: [] };
  }

  const groups = new Map();
  for (const requirement of requirements) {
    if (!requirement.baseUrl) continue;
    let parsed;
    try {
      parsed = new URL(requirement.baseUrl);
    } catch (error) {
      addIssue(
        `Ollama base URL "${requirement.baseUrl}" is invalid: ${errorMessage(error)}`,
        "Set TANDEM_MODEL_BASE_URL to a valid URL such as http://127.0.0.1:11434/v1.",
        "Ollama URL",
      );
      continue;
    }

    const hostname = normalizeHostname(parsed.hostname);
    const port = Number(
      parsed.port || (parsed.protocol === "https:" ? 443 : 80),
    );
    const localTarget =
      isLoopbackHost(hostname) ||
      hostname.toLowerCase() === "host.docker.internal";
    const probeHostname = localTarget ? "127.0.0.1" : hostname;
    const origin = `${parsed.protocol}//${probeHostname.includes(":") ? `[${probeHostname}]` : probeHostname}:${port}`;
    let group = groups.get(origin);
    if (!group) {
      const probeUrl = new URL(requirement.baseUrl);
      if (localTarget) probeUrl.hostname = "127.0.0.1";
      group = {
        origin,
        baseUrl: probeUrl.toString().replace(/\/$/, ""),
        hostname: probeHostname,
        port,
        labels: new Set(),
        modelsByKey: new Map(),
        autoStartable: localTarget,
      };
      groups.set(origin, group);
    }
    group.labels.add(requirement.label);
    for (const model of requirement.models) {
      if (!group.modelsByKey.has(model.key)) {
        group.modelsByKey.set(model.key, model);
      }
    }
  }

  const services = [];
  for (const group of groups.values()) {
    const models = [...group.modelsByKey.values()];
    requestedPorts.push({
      port: group.port,
      label: `Ollama (${[...group.labels].join(", ")})`,
      host: group.hostname,
    });
    const listener = await probeLocalPort(group.hostname, group.port);
    let baseService = {
      origin: group.origin,
      baseUrl: group.baseUrl,
      host: group.hostname,
      port: group.port,
      labels: [...group.labels],
      models,
      needsStart: false,
      executable: null,
      modelsRoot: null,
    };

    if (listener.state === "open") {
      const probe = await probeOllamaService(group.baseUrl, { fetchImpl });
      if (!probe.recognized) {
        addIssue(
          `Port ${group.port} is occupied, but it does not expose an Ollama model API.`,
          "Stop the unrelated process, or correct the Ollama URL in .env, then retry.",
          "Ollama service",
        );
      } else {
        const missing = findMissingOllamaModels(probe.models, models);
        if (missing.length > 0) {
          addIssue(
            `Ollama is running, but these configured models are missing: ${missing.map((entry) => entry.name).join(", ")}`,
            missing
              .map((entry) => `ollama pull ${entry.name}`)
              .join("\n"),
            "Ollama models",
          );
        } else {
          record(
            "ok",
            "Ollama service",
            `Healthy at ${group.origin}; ${models.map((entry) => entry.name).join(", ")}`,
          );
          baseService = {
            ...baseService,
            availableModels: probe.models,
          };
          services.push(baseService);
        }
      }
      continue;
    }

    if (listener.state !== "closed") {
      addIssue(
        `Could not determine whether Ollama port ${group.port} is available: ${commandFailure(listener)}`,
        "Inspect the port manually and retry.",
        "Ollama service",
      );
      continue;
    }

    if (!group.autoStartable) {
      addIssue(
        `Ollama at ${group.baseUrl} is not reachable and is not a local endpoint the launcher can start.`,
        `Start that Ollama server manually and ensure models are available, or change the URL in .env.`,
        "Ollama service",
      );
      continue;
    }

    const executable = locateOllamaExecutable(env, platform);
    if (!executable) {
      addIssue(
        "Ollama is configured, but its executable was not found.",
        "Install Ollama manually or add it to PATH, then rerun the launcher. The launcher never installs software.",
        "Ollama executable",
      );
      continue;
    }

    const modelsRoot = resolveModelsRoot(env);
    const modelErrors = [];
    for (const model of models) {
      const inspection = inspectLocalOllamaModel(modelsRoot, model.name);
      if (!inspection.ok) {
        modelErrors.push(
          `${model.name}: ${inspection.errors.join(" ")}`,
        );
      }
    }
    if (modelErrors.length > 0) {
      addIssue(
        `Local Ollama models are incomplete at ${modelsRoot}:\n${modelErrors.join("\n")}`,
        models.map((entry) => `ollama pull ${entry.name}`).join("\n"),
        "Local Ollama models",
      );
      continue;
    }

    record(
      "ok",
      "Ollama installation",
      `${executable}; ${models.length} local model(s) verified at ${modelsRoot}`,
    );
    notes.push(
      `Ollama is installed but stopped on port ${group.port}; the launcher will start it without downloading models.`,
    );
    services.push({
      ...baseService,
      needsStart: true,
      executable,
      modelsRoot,
    });
  }

  return {
    services,
    requiredBy: requirements.map((entry) => entry.label),
  };
}

function resolveModelsRoot(env) {
  const configured = String(env.OLLAMA_MODELS || "").trim();
  if (configured) return path.resolve(configured);
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return path.join(home, ".ollama", "models");
}

function validPort(value, fallback) {
  const text = String(value ?? fallback).trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return number >= 1 && number <= 65_535 ? number : null;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
