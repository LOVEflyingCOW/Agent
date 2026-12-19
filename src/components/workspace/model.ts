import {
  initialAgents,
  libraryItems as seedLibrary,
} from "../../data";
import { clockNow, reportClientFailure } from "../../lib";
import type {
  Agent,
  AgentWorkflowRecord,
  AgentWorkflowStatus,
  ChatRunOptions,
  Conversation,
  LibraryItem,
  Task,
  TaskStatus,
  WorkflowEvent,
  WorkflowStepStatus,
} from "../../types";
import type { WorkspaceClient } from "../../workspace-client";

export const defaultRunOptions: ChatRunOptions = {
  agentMode: "team",
  contextMode: "workspace",
};

export const RUNTIME_AGENT_IDS = new Set([
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
]);

export type ActiveChatRun = {
  controller: AbortController;
  conversationId: string;
  assistantMessageId: string;
  generation: number;
  serverRunId?: string;
  workflowId?: string;
};

const seedKnowledgeById = new Map(
  seedLibrary
    .filter((item) => item.indexed && item.content)
    .map((item) => [item.id, item.content as string]),
);

export function createQueuedTasks(): Task[] {
  return [
    {
      id: "scope",
      title: "Scope the objective",
      owner: "coordinator",
      status: "queued",
    },
    {
      id: "research",
      title: "Gather relevant context",
      owner: "researcher",
      status: "queued",
    },
    {
      id: "execute",
      title: "Execute the chosen approach",
      owner: "coder",
      status: "queued",
    },
    {
      id: "review",
      title: "Review the result",
      owner: "reviewer",
      status: "queued",
    },
    {
      id: "synthesize",
      title: "Synthesize the verified result",
      owner: "synthesizer",
      status: "queued",
    },
  ];
}

export function mergeRuntimeAgents(current: Agent[]): Agent[] {
  return initialAgents.map((required) => {
    const existing = current.find((agent) => agent.id === required.id);
    if (!existing) return required;
    return {
      ...required,
      status: existing.status,
      model: existing.model || required.model,
      executionId: existing.executionId,
      pid: existing.pid,
      toolCallCount: existing.toolCallCount,
      error: existing.error,
      startedAt: existing.startedAt,
      completedAt: existing.completedAt,
    };
  });
}

export function settleAgentStatuses(
  current: Agent[],
  outcome: "done" | "failed" | "cancelled",
): Agent[] {
  if (outcome === "done") return current;
  return current.map((agent) => {
    if (agent.status === "working") return { ...agent, status: outcome };
    if (agent.status === "queued") {
      return { ...agent, status: "cancelled" as const };
    }
    return agent;
  });
}

export function createConversation(projectId: string): Conversation {
  const now = clockNow();
  return {
    id: crypto.randomUUID(),
    title: "New task",
    projectId,
    createdAt: now,
    updatedAt: now,
    messages: [],
    tasks: createQueuedTasks(),
    runOptions: defaultRunOptions,
  };
}

export function titleFromPrompt(prompt: string) {
  const title = prompt.replace(/\s+/g, " ").trim();
  if (title.length <= 48) return title;
  return `${title.slice(0, 45).trim()}...`;
}

export function normalizeWorkflowStepStatus(
  value: unknown,
): WorkflowStepStatus | null {
  if (value === "done") return "completed";
  if (
    value === "queued" ||
    value === "running" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
  ) {
    return value;
  }
  return null;
}

export function taskFromWorkflowTask(
  task: AgentWorkflowRecord["tasks"][number],
): Task {
  const status =
    task.status === "running"
      ? "working"
      : task.status === "completed"
        ? "done"
        : task.status === "queued"
          ? "queued"
          : task.status === "skipped"
            ? "failed"
            : task.status;
  return {
    id: task.key,
    key: task.key,
    title: task.title,
    owner: task.role,
    role: task.role,
    status,
    dependsOn: task.dependsOn,
    sequence: task.sequence,
    attempt: task.attemptCount || null,
  };
}

function agentStatusFromWorkflowTask(
  status: AgentWorkflowRecord["tasks"][number]["status"],
): Agent["status"] {
  if (status === "running") return "working";
  if (status === "completed") return "done";
  if (status === "failed" || status === "cancelled") return status;
  return "queued";
}

export function mergeWorkflowTaskStatuses(
  current: Agent[],
  workflow: AgentWorkflowRecord,
): Agent[] {
  const tasksByRole = new Map<
    AgentWorkflowRecord["tasks"][number]["role"],
    AgentWorkflowRecord["tasks"]
  >();
  for (const task of workflow.tasks) {
    tasksByRole.set(task.role, [...(tasksByRole.get(task.role) || []), task]);
  }

  return mergeRuntimeAgents(current).map((agent) => {
    const tasks = tasksByRole.get(
      agent.id as AgentWorkflowRecord["tasks"][number]["role"],
    );
    if (!tasks?.length) return agent;
    const primary =
      tasks.find((task) => task.status === "running") ||
      tasks.find((task) => task.status === "failed") ||
      tasks.find((task) => task.status === "queued") ||
      tasks.find((task) => task.status === "cancelled") ||
      tasks[tasks.length - 1];
    return {
      ...agent,
      status: agentStatusFromWorkflowTask(primary.status),
      error: tasks.find((task) => task.error)?.error || null,
      startedAt:
        tasks
          .map((task) => task.startedAt)
          .filter((value): value is string => Boolean(value))
          .sort()[0] || null,
      completedAt:
        tasks
          .map((task) => task.completedAt)
          .filter((value): value is string => Boolean(value))
          .sort()
          .at(-1) || null,
    };
  });
}

export function workflowEventFromSse(
  data: Record<string, unknown>,
): WorkflowEvent | null {
  const sequence = Number(data.sequence);
  if (!Number.isFinite(sequence) || sequence <= 0) return null;
  return {
    sequence,
    type: typeof data.type === "string" ? data.type : "workflow.event",
    payload: data.payload ?? null,
    createdAt:
      typeof data.createdAt === "string"
        ? data.createdAt
        : new Date().toISOString(),
  };
}

export function workflowStatusFromTaskStatus(
  status: TaskStatus,
): AgentWorkflowStatus {
  if (status === "done") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "failed") return "failed";
  if (status === "working") return "running";
  return "interrupted";
}

export function withSeedKnowledge(library: LibraryItem[]) {
  let changed = false;
  const next = library.map((item) => {
    const content = seedKnowledgeById.get(item.id);
    if (!content || item.content === content) return item;
    changed = true;
    return { ...item, content };
  });
  return changed ? next : library;
}

export async function refreshSeedKnowledgeIndex(
  library: LibraryItem[],
  workspaceClient: WorkspaceClient,
) {
  const candidates = library.filter((item) => seedKnowledgeById.has(item.id));
  const results = await Promise.all(
    candidates.map(async (item) => {
      try {
        await workspaceClient.ingestKnowledge({
          itemId: item.id,
          name: item.name,
          content: seedKnowledgeById.get(item.id) as string,
        });
        return [item.id, true] as const;
      } catch (error) {
        reportClientFailure(
          "workspace.seed_knowledge_index_failed",
          { itemId: item.id },
          error,
        );
        return [item.id, false] as const;
      }
    }),
  );
  return new Map(results);
}

export function mergeSeedKnowledgeIndex(
  library: LibraryItem[],
  indexed: Map<string, boolean>,
) {
  return library.map((item) => {
    const status = indexed.get(item.id);
    const content = seedKnowledgeById.get(item.id);
    if (status === undefined || !content) return item;
    if (item.indexed === status && item.content === content) return item;
    return { ...item, content, indexed: status };
  });
}
