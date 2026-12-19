import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  assertDistributedConfiguration,
  parseWorkspaceTokensJson,
} from "../../server/distributed/configuration.mjs";
import { resolveProviderConfig } from "../../server/provider.mjs";

const OLLAMA_DEFAULT_REGISTRY = "registry.ollama.ai";
const OLLAMA_DEFAULT_NAMESPACE = "library";
const ROLE_MODEL_KEYS = [
  "TANDEM_RESEARCHER_MODEL",
  "TANDEM_CODER_MODEL",
  "TANDEM_REVIEWER_MODEL",
  "TANDEM_SYNTHESIZER_MODEL",
];
const COMPOSE_COMPONENTS = {
  "api-a": ["api", "runtime"],
  "api-b": ["api", "runtime"],
  bootstrap: ["bootstrap", "bootstrap"],
  "repository-authority": ["repository", "runtime"],
  "sandbox-broker": ["sandbox", "runtime"],
  "worker-a": ["worker", "runtime"],
  "worker-b": ["worker", "runtime"],
  "worker-c": ["worker", "runtime"],
};

export function parseNodeVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(
    String(value || "").trim(),
  );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function isSupportedNodeVersion(value) {
  const version = parseNodeVersion(value);
  return Boolean(version && version.major >= 24);
}

export function parseOllamaModelReference(reference) {
  const raw = String(reference || "").trim();
  if (!raw) {
    throw new Error("The Ollama model reference is empty.");
  }
  if (raw.includes("@")) {
    throw new Error(
      `Ollama reference "${raw}" uses a digest. Use a tagged model name so the local manifest can be verified.`,
    );
  }

  const lastSlash = raw.lastIndexOf("/");
  const lastColon = raw.lastIndexOf(":");
  let base = raw;
  let tag = "latest";
  if (lastColon > lastSlash) {
    base = raw.slice(0, lastColon);
    tag = raw.slice(lastColon + 1);
  }

  const parts = base.split("/");
  let registry = OLLAMA_DEFAULT_REGISTRY;
  let rest = parts;
  if (
    parts.length > 1 &&
    (parts[0].includes(".") || parts[0].includes(":") || parts[0] === "localhost")
  ) {
    registry = parts[0];
    rest = parts.slice(1);
  }

  assertReferenceSegment(registry, raw);
  assertReferenceSegment(tag, raw);

  let namespace = OLLAMA_DEFAULT_NAMESPACE;
  let name;
  if (rest.length === 1) {
    name = rest[0];
  } else if (rest.length === 2) {
    namespace = rest[0];
    name = rest[1];
  } else {
    throw new Error(`Ollama reference "${raw}" has an unsupported shape.`);
  }
  assertReferenceSegment(namespace, raw);
  assertReferenceSegment(name, raw);

  return {
    raw,
    registry,
    namespace,
    name,
    tag,
    manifestRelativePath: path.join(
      "manifests",
      registry,
      namespace,
      name,
      tag,
    ),
  };
}

export function normalizeOllamaModelName(reference) {
  const parsed = parseOllamaModelReference(reference);
  const repo =
    parsed.registry === OLLAMA_DEFAULT_REGISTRY
      ? parsed.namespace === OLLAMA_DEFAULT_NAMESPACE
        ? parsed.name
        : `${parsed.namespace}/${parsed.name}`
      : `${parsed.registry}/${parsed.namespace}/${parsed.name}`;
  return `${repo}:${parsed.tag}`.toLowerCase();
}

export function inspectLocalOllamaModel(modelsRoot, reference) {
  let parsed;
  try {
    parsed = parseOllamaModelReference(reference);
  } catch (error) {
    return {
      ok: false,
      errors: [errorMessage(error)],
      manifestPath: null,
      filesChecked: 0,
    };
  }

  const manifestPath = path.join(modelsRoot, parsed.manifestRelativePath);
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      errors: [`Manifest not found at ${manifestPath}.`],
      manifestPath,
      filesChecked: 0,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      errors: [`Manifest is not valid JSON: ${errorMessage(error)}`],
      manifestPath,
      filesChecked: 0,
    };
  }

  const errors = [];
  const descriptors = [];
  if (manifest?.config) {
    descriptors.push(["config", manifest.config]);
  } else {
    errors.push("Manifest is missing its config descriptor.");
  }
  if (!Array.isArray(manifest?.layers) || manifest.layers.length === 0) {
    errors.push("Manifest is missing its layer descriptors.");
  } else {
    manifest.layers.forEach((descriptor, index) => {
      descriptors.push([`layer ${index + 1}`, descriptor]);
    });
  }

  for (const [label, descriptor] of descriptors) {
    const digest = String(descriptor?.digest || "");
    const match = /^sha256:([a-f0-9]{64})$/i.exec(digest);
    if (!match) {
      errors.push(`${label} has an unsupported digest.`);
      continue;
    }

    const blobPath = path.join(
      modelsRoot,
      "blobs",
      `sha256-${match[1].toLowerCase()}`,
    );
    if (!existsSync(blobPath)) {
      errors.push(`${label} is missing its blob at ${blobPath}.`);
      continue;
    }

    const stats = statSync(blobPath);
    if (!stats.isFile()) {
      errors.push(`${label} blob is not a regular file at ${blobPath}.`);
      continue;
    }
    if (
      Number.isFinite(descriptor?.size) &&
      Number(descriptor.size) >= 0 &&
      stats.size !== Number(descriptor.size)
    ) {
      errors.push(
        `${label} blob size is ${stats.size} bytes; the manifest expects ${descriptor.size}.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    manifestPath,
    filesChecked: descriptors.length,
  };
}

export function collectOllamaModels(env, providerConfig) {
  if (providerConfig?.provider !== "ollama" || !providerConfig.configured) {
    return [];
  }

  const models = [providerConfig.model];
  for (const key of ROLE_MODEL_KEYS) {
    const value = String(env?.[key] || "").trim();
    if (value) models.push(value);
  }

  const seen = new Set();
  const result = [];
  for (const model of models) {
    if (!model) continue;
    let key;
    try {
      key = normalizeOllamaModelName(model);
    } catch {
      key = String(model).trim().toLowerCase();
    }
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ name: String(model).trim(), key });
  }
  return result;
}

export function analyzeComposeConfig(composeConfig) {
  const errors = [];
  const images = new Set();
  const healthchecks = {};
  const services = composeConfig?.services;
  if (!services || typeof services !== "object") {
    return {
      ok: false,
      errors: ["Docker Compose did not render any services."],
      images: [],
      apiPort: null,
      services: [],
      longRunningServices: [],
      healthchecks: {},
      provider: null,
    };
  }

  const serviceNames = Object.keys(services);
  for (const [name, service] of Object.entries(services)) {
    const image = String(service?.image || "").trim();
    if (!image) {
      errors.push(`Compose service "${name}" has no image.`);
    } else {
      images.add(image);
    }

    if (service?.healthcheck && service.healthcheck.disable !== true) {
      healthchecks[name] = true;
    }

    if (name === "sandbox-broker") {
      for (const allowed of sandboxAllowedImages(service?.environment)) {
        images.add(allowed);
      }
    }
  }

  const apiPort = findPublishedPort(composeConfig, "api-a", 8787);
  if (!apiPort) {
    errors.push(
      "Compose service api-a does not publish a fixed host port for port 8787.",
    );
  }

  for (const [name, [component, storeMode]] of Object.entries(
    COMPOSE_COMPONENTS,
  )) {
    const service = services[name];
    if (!service) continue;
    const environment = normalizeEnvironment(service.environment);
    let workspaceTokens;
    if (component === "api") {
      try {
        workspaceTokens = parseWorkspaceTokensJson(
          environment.TANDEM_DISTRIBUTED_WORKSPACE_TOKENS_JSON,
        );
      } catch (error) {
        errors.push(`${name}: ${errorMessage(error)}`);
      }
    }
    try {
      assertDistributedConfiguration(component, environment, {
        storeMode,
        ...(component === "api" ? { workspaceTokens } : {}),
      });
    } catch (error) {
      errors.push(`${name}: ${errorMessage(error)}`);
    }
  }

  let provider = null;
  const apiEnvironment = normalizeEnvironment(services["api-a"]?.environment);
  if (services["api-a"]) {
    const providerConfig = resolveProviderConfig(apiEnvironment);
    provider = {
      mode: providerConfig.mode,
      provider: providerConfig.provider,
      model: providerConfig.model,
      baseUrl: providerConfig.baseUrl,
      rawBaseUrl: String(
        apiEnvironment.TANDEM_MODEL_BASE_URL || "",
      ).trim(),
      models: collectOllamaModels(apiEnvironment, providerConfig),
    };
    if (providerConfig.provider !== "demo" && !providerConfig.configured) {
      errors.push(
        `api-a provider: ${providerConfig.configurationError || "configuration is invalid."}`,
      );
    }
    if (providerConfig.provider === "ollama") {
      if (!provider.rawBaseUrl) {
        errors.push(
          "api-a uses Ollama but TANDEM_DISTRIBUTED_MODEL_BASE_URL is empty. Use an address reachable from containers, such as http://host.docker.internal:11434/v1.",
        );
      } else {
        try {
          const hostname = normalizeHostname(new URL(provider.rawBaseUrl).hostname);
          if (isLoopbackHost(hostname)) {
            errors.push(
              "api-a uses Ollama at a loopback address, which points back to the container. Use http://host.docker.internal:11434/v1.",
            );
          }
        } catch {
          errors.push(
            `api-a has an invalid Ollama base URL: ${provider.rawBaseUrl}`,
          );
        }
      }
    } else if (providerConfig.provider === "compatible" && !provider.rawBaseUrl) {
      errors.push(
        "api-a uses a compatible provider without TANDEM_DISTRIBUTED_MODEL_BASE_URL.",
      );
    }
  }

  const longRunningServices = serviceNames.filter(
    (name) => services[name]?.restart !== "no" && name !== "bootstrap",
  );

  return {
    ok: errors.length === 0,
    errors,
    images: [...images].sort(),
    apiPort,
    services: serviceNames.sort(),
    longRunningServices: longRunningServices.sort(),
    healthchecks,
    provider,
  };
}

export function findPublishedPort(composeConfig, serviceName, targetPort) {
  const ports = composeConfig?.services?.[serviceName]?.ports;
  if (!Array.isArray(ports)) return null;

  for (const entry of ports) {
    if (entry && typeof entry === "object") {
      const target = Number(entry.target);
      const published = Number(entry.published);
      if (
        target === targetPort &&
        Number.isInteger(published) &&
        published > 0 &&
        published <= 65_535
      ) {
        return published;
      }
      continue;
    }

    const match = /(?:^|:)(\d+):(\d+)(?:\/(?:tcp|udp))?$/i.exec(
      String(entry || ""),
    );
    if (match && Number(match[2]) === targetPort) {
      const published = Number(match[1]);
      if (published > 0 && published <= 65_535) return published;
    }
  }

  return null;
}

export function normalizeEnvironment(environment) {
  if (!environment || typeof environment !== "object") return {};
  if (Array.isArray(environment)) {
    return Object.fromEntries(
      environment
        .map((entry) => String(entry))
        .filter((entry) => entry.includes("="))
        .map((entry) => {
          const index = entry.indexOf("=");
          return [entry.slice(0, index), entry.slice(index + 1)];
        }),
    );
  }
  return Object.fromEntries(
    Object.entries(environment).map(([key, value]) => [
      key,
      value == null ? "" : String(value),
    ]),
  );
}

export function isLoopbackHost(hostname) {
  const host = normalizeHostname(hostname).toLowerCase();
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host.startsWith("127.")
  );
}

export function normalizeHostname(hostname) {
  const value = String(hostname || "").trim();
  if (value.startsWith("[") && value.endsWith("]")) {
    return value.slice(1, -1);
  }
  return value;
}

function sandboxAllowedImages(environment) {
  const value = normalizeEnvironment(environment).TANDEM_SANDBOX_ALLOWED_IMAGES;
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function assertReferenceSegment(segment, raw) {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment)
  ) {
    throw new Error(`Ollama reference "${raw}" contains an unsafe segment.`);
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
