import { ApiError } from "./database.mjs";

export const TASK_ROLES = ["researcher", "coder", "reviewer", "synthesizer"];

export const TASK_GRAPH_LIMITS = Object.freeze({
  maxNodes: 32,
  maxDepth: 12,
  maxDependencies: 12,
  maxConcurrency: 8,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 600_000,
  maxAttempts: 5,
  maxRetryDelayMs: 60_000,
  maxNodeInputCharacters: 120_000,
});

export const TASK_NODE_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const TASK_GRAPH_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

export function normalizeTaskGraph(input, options = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ApiError(400, "The task graph must be an object.");
  }
  const limits = { ...TASK_GRAPH_LIMITS, ...(options.limits || {}) };
  const allowedRoles = new Set(options.allowedRoles || TASK_ROLES);
  const name = requiredString(input.name, "taskGraph.name", 180);
  const graphKey = TASK_GRAPH_KEY_PATTERN.test(String(input.key || "dynamic"))
    ? String(input.key || "dynamic")
    : "dynamic";
  const version = clampInteger(input.version, 1, 100_000, 1);
  const maxConcurrency = clampInteger(
    input.maxConcurrency,
    1,
    limits.maxConcurrency,
    4,
  );
  if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
    throw new ApiError(400, "The task graph must include at least one node.");
  }
  if (input.nodes.length > limits.maxNodes) {
    throw new ApiError(
      400,
      `The task graph can include at most ${limits.maxNodes} nodes.`,
    );
  }

  const nodes = input.nodes.map((node, index) =>
    normalizeNode(node, index, {
      allowedRoles,
      limits,
    }),
  );
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  if (byKey.size !== nodes.length) {
    throw new ApiError(400, "Task graph node identifiers must be unique.");
  }

  const inputEdges = normalizeInputEdges(input.edges);
  const dependencySets = new Map(
    nodes.map((node) => [node.key, new Set(node.dependsOn)]),
  );
  for (const edge of inputEdges) {
    if (!byKey.has(edge.from)) {
      throw new ApiError(400, `Task edge references unknown node "${edge.from}".`);
    }
    if (!byKey.has(edge.to)) {
      throw new ApiError(400, `Task edge references unknown node "${edge.to}".`);
    }
    if (edge.from === edge.to) {
      throw new ApiError(400, `Task "${edge.to}" cannot depend on itself.`);
    }
    dependencySets.get(edge.to).add(edge.from);
  }

  for (const node of nodes) {
    const dependencies = [...dependencySets.get(node.key)];
    if (dependencies.length > limits.maxDependencies) {
      throw new ApiError(
        400,
        `Task "${node.key}" can include at most ${limits.maxDependencies} dependencies.`,
      );
    }
    node.dependsOn = dependencies;
    for (const dependency of dependencies) {
      if (!byKey.has(dependency)) {
        throw new ApiError(
          400,
          `Task "${node.key}" depends on unknown node "${dependency}".`,
        );
      }
      if (dependency === node.key) {
        throw new ApiError(400, `Task "${node.key}" cannot depend on itself.`);
      }
    }
  }

  const ordered = topologicalOrder(nodes, dependencySets);
  const depthByKey = new Map();
  for (const key of ordered) {
    const dependencies = dependencySets.get(key);
    const depth =
      1 +
      Math.max(
        0,
        ...[...dependencies].map((dependency) => depthByKey.get(dependency) || 0),
      );
    depthByKey.set(key, depth);
    if (depth > limits.maxDepth) {
      throw new ApiError(
        400,
        `The task graph exceeds the maximum depth of ${limits.maxDepth}.`,
      );
    }
  }

  const normalizedNodes = ordered.map((key, index) => ({
    ...withoutInternalFields(byKey.get(key)),
    sequence: index + 1,
    dependsOn: [...dependencySets.get(key)].sort(),
    depth: depthByKey.get(key),
  }));
  const edges = normalizedNodes.flatMap((node) =>
    node.dependsOn.map((from) => ({ from, to: node.key })),
  );
  return {
    key: graphKey,
    name,
    version,
    maxConcurrency,
    nodes: normalizedNodes,
    edges,
    depth: Math.max(0, ...depthByKey.values()),
  };
}

export function readyTaskKeys(nodes) {
  const complete = new Set(
    nodes.filter((node) => node.status === "completed").map((node) => node.key),
  );
  return nodes
    .filter(
      (node) =>
        node.status === "queued" &&
        node.dependsOn.every((dependency) => complete.has(dependency)),
    )
    .map((node) => node.key);
}

function normalizeNode(node, index, context) {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    throw new ApiError(400, `taskGraph.nodes[${index}] must be an object.`);
  }
  const key = String(node.key || node.id || "").trim();
  if (!TASK_NODE_KEY_PATTERN.test(key)) {
    throw new ApiError(
      400,
      `taskGraph.nodes[${index}].key must use 1-64 lowercase letters, numbers, underscores, or hyphens and start with a letter.`,
    );
  }
  const role = String(node.role || "").trim();
  if (!context.allowedRoles.has(role)) {
    throw new ApiError(
      400,
      `Task "${key}" has unsupported role "${role || "missing"}".`,
    );
  }
  const title = requiredString(node.title, `taskGraph.nodes[${index}].title`, 180);
  const dependsOn = Array.isArray(node.dependsOn)
    ? [...new Set(node.dependsOn.map((value) => String(value).trim()).filter(Boolean))]
    : [];
  const timeoutMs = clampInteger(
    node.timeoutMs,
    context.limits.minTimeoutMs,
    context.limits.maxTimeoutMs,
    180_000,
  );
  const maxAttempts = clampInteger(
    node.maxAttempts,
    1,
    context.limits.maxAttempts,
    1,
  );
  const retryDelayMs = clampInteger(
    node.retryDelayMs,
    0,
    context.limits.maxRetryDelayMs,
    1_000,
  );
  const input = node.input && typeof node.input === "object" ? node.input : {};
  if (JSON.stringify(input).length > context.limits.maxNodeInputCharacters) {
    throw new ApiError(400, `Task "${key}" input exceeds the 120,000 character limit.`);
  }
  return {
    order: index,
    key,
    role,
    title,
    dependsOn,
    timeoutMs,
    maxAttempts,
    retryDelayMs,
    input,
  };
}

function normalizeInputEdges(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ApiError(400, "taskGraph.edges must be an array.");
  }
  return value.map((edge, index) => {
    if (Array.isArray(edge) && edge.length === 2) {
      return {
        from: String(edge[0] || "").trim(),
        to: String(edge[1] || "").trim(),
      };
    }
    if (edge && typeof edge === "object") {
      const from = String(edge.from || edge.source || "").trim();
      const to = String(edge.to || edge.target || "").trim();
      if (from && to) return { from, to };
    }
    throw new ApiError(
      400,
      `taskGraph.edges[${index}] must contain from and to node identifiers.`,
    );
  });
}

function topologicalOrder(nodes, dependencySets) {
  const indegree = new Map(
    nodes.map((node) => [node.key, dependencySets.get(node.key).size]),
  );
  const dependents = new Map(nodes.map((node) => [node.key, []]));
  for (const node of nodes) {
    for (const dependency of dependencySets.get(node.key)) {
      dependents.get(dependency).push(node.key);
    }
  }
  const bySequence = new Map(nodes.map((node) => [node.key, node.order]));
  const queue = nodes
    .filter((node) => indegree.get(node.key) === 0)
    .sort((left, right) => bySequence.get(left.key) - bySequence.get(right.key))
    .map((node) => node.key);
  const result = [];
  while (queue.length) {
    const key = queue.shift();
    result.push(key);
    for (const dependent of dependents.get(key)) {
      indegree.set(dependent, indegree.get(dependent) - 1);
      if (indegree.get(dependent) === 0) {
        queue.push(dependent);
        queue.sort(
          (left, right) => bySequence.get(left) - bySequence.get(right),
        );
      }
    }
  }
  if (result.length !== nodes.length) {
    throw new ApiError(400, "The task graph contains a dependency cycle.");
  }
  return result;
}

function withoutInternalFields(node) {
  const { order: _order, ...publicNode } = node;
  return publicNode;
}

function requiredString(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ApiError(400, `${field} must be a non-empty string.`);
  }
  const result = value.trim();
  if (result.length > maximum) {
    throw new ApiError(400, `${field} must not exceed ${maximum} characters.`);
  }
  return result;
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
