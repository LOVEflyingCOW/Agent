import { normalizeHostname, normalizeOllamaModelName } from "./checks.mjs";
import { formatHostForUrl, requestHttp } from "./system.mjs";

export async function probeOllamaService(baseUrl, options = {}) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch (error) {
    return {
      recognized: false,
      reachable: false,
      models: [],
      endpoint: null,
      error,
    };
  }

  const origin = url.origin;
  const tagsResponse = await requestHttp(`${origin}/api/tags`, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 2_000,
  });
  if (
    tagsResponse.ok &&
    tagsResponse.json &&
    Array.isArray(tagsResponse.json.models)
  ) {
    return {
      recognized: true,
      reachable: true,
      models: tagsResponse.json.models
        .map((entry) => String(entry?.name || entry?.model || "").trim())
        .filter(Boolean),
      endpoint: `${origin}/api/tags`,
      error: null,
    };
  }

  const base = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  const modelsUrl = /\/v1$/i.test(base) ? `${base}/models` : `${origin}/v1/models`;
  const modelsResponse = await requestHttp(modelsUrl, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 2_000,
  });
  if (
    modelsResponse.ok &&
    modelsResponse.json &&
    Array.isArray(modelsResponse.json.data)
  ) {
    return {
      recognized: true,
      reachable: true,
      models: modelsResponse.json.data
        .map((entry) => String(entry?.id || "").trim())
        .filter(Boolean),
      endpoint: modelsUrl,
      error: null,
    };
  }

  return {
    recognized: false,
    reachable: Boolean(tagsResponse.reachable || modelsResponse.reachable),
    models: [],
    endpoint: null,
    error: tagsResponse.error || modelsResponse.error || null,
  };
}

export async function probeNativeApi(port, options = {}) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const response = await requestHttp(`${baseUrl}/api/health/ready`, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 2_000,
  });
  const body = response.json;
  const recognized = Boolean(
    body &&
      typeof body === "object" &&
      (body.persistence === "sqlite" ||
        (body.checks && body.checks.database && body.repository)),
  );
  return {
    recognized,
    ready: Boolean(
      recognized && response.ok && body?.ok === true && body.status === "ready",
    ),
    reachable: response.reachable,
    status: response.status,
    body,
    error: response.error,
  };
}

export async function probeTandemUi(port = 5173, options = {}) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const response = await requestHttp(`${baseUrl}/`, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 2_000,
  });
  const body = String(response.text || "");
  const recognized = Boolean(
    response.ok &&
      body.includes("<title>Tandem") &&
      (body.includes("/@vite/client") || body.includes("/src/main.tsx")),
  );
  return {
    recognized,
    ready: recognized,
    reachable: response.reachable,
    status: response.status,
    error: response.error,
  };
}

export async function probeDistributedApi(hostPort, options = {}) {
  const baseUrl = `http://127.0.0.1:${hostPort}`;
  const response = await requestHttp(`${baseUrl}/readyz`, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 2_000,
  });
  const body = response.json;
  const recognized = Boolean(
    body &&
      typeof body === "object" &&
      Object.hasOwn(body, "store") &&
      Object.hasOwn(body, "schemaVersion") &&
      ["ready", "not-ready"].includes(body.status),
  );
  return {
    recognized,
    ready: Boolean(recognized && response.ok && body.status === "ready"),
    reachable: response.reachable,
    status: response.status,
    body,
    error: response.error,
  };
}

export function findMissingOllamaModels(available, required) {
  const availableSet = new Set();
  for (const model of available) {
    try {
      availableSet.add(normalizeOllamaModelName(model));
    } catch {
      availableSet.add(String(model).trim().toLowerCase());
    }
  }
  return required.filter((model) => !availableSet.has(model.key));
}

export function ollamaHostSideBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  const hostname = normalizeHostname(url.hostname);
  if (hostname.toLowerCase() === "host.docker.internal") {
    url.hostname = "127.0.0.1";
  }
  return url.toString();
}

export function localServiceUrl(host, port) {
  return `http://${formatHostForUrl(host)}:${port}`;
}
