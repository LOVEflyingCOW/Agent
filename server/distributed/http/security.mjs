import { createHash } from "node:crypto";
import {
  asyncRoute,
  bearerToken,
  clampInteger,
  headerText,
  httpError,
  timingSafeEqual,
} from "./support.mjs";

export function createPublicAuth({
  token,
  workspaceTokens,
  allowAnonymous,
  store,
  boundWorkspaceId,
  skipPrefixes = /** @type {string[]} */ ([]),
}) {
  return asyncRoute(async (request, response, next) => {
    if (
      skipPrefixes.some(
        (prefix) =>
          request.path === prefix ||
          request.path.startsWith(`${prefix}/`),
      )
    ) {
      next();
      return;
    }
    const requestedWorkspaceId = headerText(
      request,
      "x-workspace-id",
      120,
    );
    if (!token && !Object.keys(workspaceTokens).length && allowAnonymous) {
      request.tenantWorkspaceId = requestedWorkspaceId;
      if (requestedWorkspaceId) {
        await requireWorkspace(store, requestedWorkspaceId);
      }
      next();
      return;
    }
    const supplied = bearerToken(request);
    if (Object.keys(workspaceTokens).length) {
      const matchedWorkspaceId = workspaceTokenWorkspace(
        supplied,
        workspaceTokens,
      );
      if (!matchedWorkspaceId) {
        throw httpError(401, "A valid workspace API token is required.");
      }
      if (
        requestedWorkspaceId &&
        requestedWorkspaceId !== matchedWorkspaceId
      ) {
        throw httpError(
          403,
          "The workspace API token is not valid for that workspace.",
        );
      }
      await requireWorkspace(store, matchedWorkspaceId);
      request.tenantWorkspaceId = matchedWorkspaceId;
      next();
      return;
    }
    if (!token || !timingSafeEqual(supplied, token)) {
      throw httpError(401, "A valid workspace API token is required.");
    }
    const boundWorkspace = String(boundWorkspaceId || "").trim();
    if (
      boundWorkspace &&
      requestedWorkspaceId &&
      requestedWorkspaceId !== boundWorkspace
    ) {
      throw httpError(
        403,
        "The workspace API token is not valid for that workspace.",
      );
    }
    const workspaceId = boundWorkspace || requestedWorkspaceId;
    if (workspaceId) {
      await requireWorkspace(store, workspaceId);
    }
    request.tenantWorkspaceId = workspaceId;
    next();
  });
}

export function requireMetricsToken(token) {
  const expected = String(token || "");
  if (!expected) {
    return (_request, response) => {
      response.status(404).json({ error: "Not found." });
    };
  }
  return (request, response, next) => {
    const supplied = bearerToken(request);
    if (!timingSafeEqual(supplied, expected)) {
      response.setHeader("WWW-Authenticate", "Bearer");
      next(httpError(401, "A valid metrics bearer token is required."));
      return;
    }
    next();
  };
}

export function createRateLimitMiddleware({
  store,
  defaultWorkspaceId,
  rateLimits,
  disabled,
}) {
  return asyncRoute(async (request, response, next) => {
    if (
      disabled ||
      request.path === "/worker" ||
      request.path.startsWith("/worker/")
    ) {
      next();
      return;
    }
    const workspaceId = resolveWorkspace(
      request,
      request.tenantWorkspaceId,
      defaultWorkspaceId,
    );
    const category = rateLimitCategory(request);
    const policy = resolveRatePolicy(rateLimits, category);
    const result = await store.consumeRateLimit({
      workspaceId,
      bucketKey: `public:${workspaceId}:${category}`,
      limit: policy.limit,
      windowMs: policy.windowMs,
    });
    const resetSeconds = Math.max(
      0,
      Math.ceil((Date.parse(result.resetAt) - Date.now()) / 1_000),
    );
    response.setHeader("RateLimit-Limit", String(result.limit));
    response.setHeader("RateLimit-Remaining", String(result.remaining));
    response.setHeader("RateLimit-Reset", String(resetSeconds));
    response.setHeader(
      "RateLimit-Policy",
      `${result.limit};w=${Math.ceil(policy.windowMs / 1_000)}`,
    );
    if (!result.allowed) {
      throw Object.assign(
        httpError(
          429,
          "The workspace request rate limit was exceeded.",
        ),
        { retryAfterSeconds: Math.max(1, resetSeconds) },
      );
    }
    next();
  });
}

export function resolveRatePolicy(rateLimits, category) {
  const defaults = {
    reads: { limit: 600, windowMs: 60_000 },
    writes: { limit: 120, windowMs: 60_000 },
    streams: { limit: 60, windowMs: 60_000 },
  };
  const selected = rateLimits?.[category] || defaults[category];
  return {
    limit: clampInteger(selected?.limit, 1, 1_000_000, defaults[category].limit),
    windowMs: clampInteger(
      selected?.windowMs,
      1_000,
      86_400_000,
      defaults[category].windowMs,
    ),
  };
}

export function rateLimitCategory(request) {
  if (request.path.endsWith("/stream")) return "streams";
  if (request.path.endsWith("/events") || request.path === "/dead-letters") {
    return "reads";
  }
  return request.method === "GET" || request.method === "HEAD"
    ? "reads"
    : "writes";
}

export function workspaceTokenWorkspace(supplied, workspaceTokens) {
  if (!supplied) return "";
  let matched = "";
  for (const [workspaceId, token] of Object.entries(workspaceTokens)) {
    if (timingSafeEqual(supplied, token)) matched = workspaceId;
  }
  return matched;
}

export async function requireWorkspace(store, workspaceId) {
  const workspace = await store.getWorkspace(workspaceId);
  if (!workspace) throw httpError(404, "Workspace not found.");
  return workspace;
}

export function normalizeWorkspaceTokens(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  const seenTokens = new Set();
  for (const [workspaceId, tokenValue] of Object.entries(value)) {
    const normalizedWorkspaceId = String(workspaceId || "").trim();
    const normalizedToken = String(tokenValue || "").trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,119}$/.test(normalizedWorkspaceId)) {
      throw new Error("A workspace token mapping contains an invalid workspace identifier.");
    }
    if (!normalizedToken) {
      throw new Error("A workspace token mapping contains an empty token.");
    }
    if (seenTokens.has(normalizedToken)) {
      throw new Error("Two workspaces cannot share the same public API token.");
    }
    seenTokens.add(normalizedToken);
    result[normalizedWorkspaceId] = normalizedToken;
  }
  return result;
}

export function resolveWorkerFromBearer(request, store) {
  const token = bearerToken(request);
  if (!token) return Promise.resolve(null);
  const tokenHash = createHash("sha256").update(token).digest("hex");
  return store.getWorkerByTokenHash(tokenHash);
}

export function createWorkerAuth({ store }) {
  return asyncRoute(async (request, _response, next) => {
    const worker = await resolveWorkerFromBearer(request, store);
    if (!worker) throw httpError(401, "The worker token is invalid or disabled.");
    request.worker = worker;
    next();
  });
}

export function createWorkerOrInternalAuth({ store, token }) {
  return asyncRoute(async (request, _response, next) => {
    const supplied = bearerToken(request);
    if (token && timingSafeEqual(supplied, token)) {
      next();
      return;
    }
    const worker = await resolveWorkerFromBearer(request, store);
    if (!worker) {
      throw httpError(
        401,
        "A worker or trusted internal bearer token is required.",
      );
    }
    request.worker = worker;
    next();
  });
}

export function resolveWorkspace(request, value, fallback) {
  const workspaceId = String(value || fallback || "").trim();
  if (!workspaceId) {
    throw httpError(400, "The x-workspace-id header is required.");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,119}$/.test(workspaceId)) {
    throw httpError(400, "The workspace identifier is invalid.");
  }
  return workspaceId;
}

export function publicWorker(worker) {
  return {
    id: worker.id,
    workspaceId: worker.workspaceId,
    name: worker.name,
    roles: worker.roles,
    sandboxMode: worker.sandboxMode,
    capacity: worker.capacity,
    lastHeartbeatAt: worker.lastHeartbeatAt,
  };
}

export function normalizeMessages(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw httpError(400, "messages must contain 1-64 chat messages.");
  }
  return value.map((message, index) => {
    const role = String(message?.role || "").trim();
    if (!["system", "user", "assistant", "tool"].includes(role)) {
      throw httpError(400, `messages[${index}].role is invalid.`);
    }
    const content = String(message?.content || "");
    if (!content || content.length > 120_000) {
      throw httpError(400, `messages[${index}].content is invalid.`);
    }
    return {
      role: /** @type {"system" | "user" | "assistant" | "tool"} */ (role),
      content,
    };
  });
}
