import type {
  AgentStatus,
  ChatRunMode,
  ChatRunOptions,
  Task,
  TaskGraph,
  TaskGraphNode,
  TaskRole,
  TaskStatus,
  WorkflowEvent,
} from "./types";

const workflowEventLimit = 500;
const taskRoles = new Set<TaskRole>([
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
]);

export function createDefaultTaskGraph(): TaskGraph {
  const nodes: TaskGraphNode[] = [
    {
      key: "scope",
      role: "researcher",
      title: "Scope the objective and evidence",
      depth: 1,
      sequence: 1,
      dependsOn: [],
    },
    {
      key: "architecture",
      role: "coder",
      title: "Design and implement the candidate",
      depth: 2,
      sequence: 2,
      dependsOn: ["scope"],
    },
    {
      key: "risk",
      role: "researcher",
      title: "Investigate risks and alternatives",
      depth: 2,
      sequence: 3,
      dependsOn: ["scope"],
    },
    {
      key: "review",
      role: "reviewer",
      title: "Review correctness and regressions",
      depth: 3,
      sequence: 4,
      dependsOn: ["architecture", "risk"],
    },
    {
      key: "synthesize",
      role: "synthesizer",
      title: "Synthesize the verified result",
      depth: 4,
      sequence: 5,
      dependsOn: ["review"],
    },
  ];

  return {
    key: "tandem-reviewable-delivery",
    name: "Reviewable delivery",
    version: 1,
    maxConcurrency: 3,
    depth: 4,
    nodes,
    edges: nodes.flatMap((node) =>
      (node.dependsOn || []).map((from) => ({ from, to: node.key })),
    ),
  };
}

export function runOptionsForMode(
  agentMode: ChatRunMode,
  contextMode: ChatRunOptions["contextMode"],
): ChatRunOptions {
  return {
    agentMode,
    contextMode,
    ...(agentMode === "dag"
      ? { taskGraph: cloneTaskGraph(createDefaultTaskGraph()) }
      : {}),
  };
}

export function cloneTaskGraph(graph: TaskGraph): TaskGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      dependsOn: [...(node.dependsOn || [])],
      input: node.input ? { ...node.input } : undefined,
    })),
    edges: graph.edges?.map((edge) => ({ ...edge })),
  };
}

export function normalizeTaskStatus(value: unknown): TaskStatus {
  const status = String(value || "").trim().toLowerCase();
  if (["working", "running", "active", "in_progress"].includes(status)) {
    return "working";
  }
  if (["done", "completed", "complete", "success", "succeeded"].includes(status)) {
    return "done";
  }
  if (["failed", "error"].includes(status)) return "failed";
  if (["cancelled", "canceled", "stopped"].includes(status)) {
    return "cancelled";
  }
  return "queued";
}

export function normalizeAgentStatus(value: unknown): AgentStatus {
  const status = String(value || "").trim().toLowerCase();
  if (["working", "running", "active", "in_progress"].includes(status)) {
    return "working";
  }
  if (["done", "completed", "complete", "success", "succeeded"].includes(status)) {
    return "done";
  }
  if (["failed", "error"].includes(status)) return "failed";
  if (["cancelled", "canceled", "stopped"].includes(status)) {
    return "cancelled";
  }
  if (status === "queued") return "queued";
  return "idle";
}

export function initialTasksFromGraph(graph: TaskGraph): Task[] {
  return graph.nodes.map((node) => taskFromGraphNode(node));
}

export function mergePlanTasks(
  currentTasks: Task[],
  incoming: unknown,
  graph?: TaskGraph,
): Task[] {
  if (!Array.isArray(incoming)) return currentTasks;
  const existing = new Map(currentTasks.map((task) => [task.id, task]));
  const graphNodes = graphNodeMap(graph);
  const next: Task[] = [];
  const seen = new Set<string>();

  for (const value of incoming) {
    if (!value || typeof value !== "object") continue;
    const item = value as Record<string, unknown>;
    const id = String(item.key || item.id || "").trim();
    if (!id) continue;
    seen.add(id);
    next.push(
      mergeTaskRecord(existing.get(id), item, graphNodes.get(id), {
        preserveStatus: false,
      }),
    );
  }

  for (const node of graph?.nodes || []) {
    if (seen.has(node.key)) continue;
    next.push(
      mergeTaskRecord(existing.get(node.key), {}, node, {
        preserveStatus: false,
      }),
    );
  }

  return next;
}

export function applyTaskUpdate(
  currentTasks: Task[],
  incoming: unknown,
  graph?: TaskGraph,
): Task[] {
  if (!incoming || typeof incoming !== "object") return currentTasks;
  const item = incoming as Record<string, unknown>;
  const id = String(item.key || item.id || "").trim();
  if (!id) return currentTasks;
  const graphNodes = graphNodeMap(graph);
  const existingIndex = currentTasks.findIndex((task) => task.id === id);
  const existing =
    existingIndex >= 0 ? currentTasks[existingIndex] : undefined;
  const updated = mergeTaskRecord(existing, item, graphNodes.get(id), {
    preserveStatus: false,
  });
  if (existingIndex === -1) return [...currentTasks, updated];
  return currentTasks.map((task, index) =>
    index === existingIndex ? updated : task,
  );
}

export function appendWorkflowEvent(
  current: WorkflowEvent[] | undefined,
  incoming: WorkflowEvent,
  limit = workflowEventLimit,
): WorkflowEvent[] {
  if (!Number.isFinite(incoming.sequence) || incoming.sequence <= 0) {
    return current || [];
  }
  const bySequence = new Map<number, WorkflowEvent>();
  for (const event of current || []) {
    bySequence.set(event.sequence, event);
  }
  bySequence.set(incoming.sequence, incoming);
  return [...bySequence.values()]
    .sort((left, right) => left.sequence - right.sequence)
    .slice(-Math.max(1, limit));
}

export function latestWorkflowSequence(
  events: WorkflowEvent[] | undefined,
): number {
  return (events || []).reduce(
    (maximum, event) => Math.max(maximum, event.sequence),
    0,
  );
}

export function rolesInTaskGraph(graph?: TaskGraph): Set<TaskRole> {
  return new Set((graph?.nodes || []).map((node) => node.role));
}

function taskFromGraphNode(
  node: TaskGraphNode,
  status: TaskStatus = "queued",
): Task {
  return {
    id: node.key,
    key: node.key,
    title: node.title,
    owner: node.role,
    role: node.role,
    status,
    dependsOn: [...(node.dependsOn || [])],
    depth: node.depth,
    sequence: node.sequence,
    attempt: null,
  };
}

function mergeTaskRecord(
  existing: Task | undefined,
  item: Record<string, unknown>,
  node: TaskGraphNode | undefined,
  options: { preserveStatus: boolean },
): Task {
  const id = String(item.key || item.id || node?.key || existing?.id || "");
  const role = normalizeRole(item.role ?? item.owner ?? node?.role ?? existing?.role);
  const status = options.preserveStatus
    ? existing?.status || normalizeTaskStatus(item.status)
    : normalizeTaskStatus(item.status ?? existing?.status);
  const dependsOn = stringArray(
    item.dependsOn ?? node?.dependsOn ?? existing?.dependsOn,
  );
  const depth = finiteNumber(
    item.depth ?? node?.depth ?? existing?.depth,
  );
  const sequence = finiteNumber(
    item.sequence ?? node?.sequence ?? existing?.sequence,
  );
  const attempt =
    item.attempt === null
      ? null
      : finiteNumber(item.attempt ?? existing?.attempt) ?? null;

  return {
    id,
    key: id,
    title: String(item.title || node?.title || existing?.title || id),
    owner: String(item.owner || role || existing?.owner || "coordinator"),
    role: role || existing?.role,
    status,
    dependsOn,
    depth,
    sequence,
    attempt,
  };
}

function graphNodeMap(graph?: TaskGraph) {
  return new Map((graph?.nodes || []).map((node) => [node.key, node]));
}

function normalizeRole(value: unknown): TaskRole | undefined {
  const role = String(value || "").trim() as TaskRole;
  return taskRoles.has(role) ? role : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.map((item) => String(item).trim()).filter(Boolean))]
    : [];
}

function finiteNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}
