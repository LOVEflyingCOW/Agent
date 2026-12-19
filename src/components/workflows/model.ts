import type {
  AgentRunRecord,
  RuntimeMeta,
  Workflow,
  WorkflowRunRecord,
  WorkflowStepStatus,
} from "../../types";
import type { WorkspaceClient } from "../../workspace-client";

export type WorkflowRun = {
  id: string;
  runId?: string;
  agentRunId?: string;
  running: boolean;
  status: "running" | "completed" | "failed" | "cancelled";
  steps: Array<{ label: string; status: WorkflowStepStatus }>;
  result?: string;
  error?: string;
};

export type WorkflowsViewProps = {
  workspaceClient: WorkspaceClient;
  workflows: Workflow[];
  runtime: RuntimeMeta;
  run?: WorkflowRun;
  canMutate: boolean;
  onToggle: (id: string) => void;
  onRun: (workflow: Workflow) => void;
  onStopRun: () => void;
  onSaveWorkflow: (workflow: Workflow) => void;
  onMenu: () => void;
  onCommand: () => void;
  onNotify: (message: string) => void;
};

export type WorkflowDraft = {
  id?: string;
  name: string;
  description: string;
  trigger: string;
  cadence: string;
  steps: string;
  enabled: boolean;
  accent: string;
};

export const emptyDraft: WorkflowDraft = {
  name: "",
  description: "",
  trigger: "Manual start",
  cadence: "Runs on demand",
  steps: "",
  enabled: true,
  accent: "#f97316",
};

export function draftFromWorkflow(workflow: Workflow): WorkflowDraft {
  return {
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    trigger: workflow.trigger,
    cadence: workflow.cadence,
    steps: workflow.steps.join("\n"),
    enabled: workflow.enabled,
    accent: workflow.accent,
  };
}

export function mergeWorkflowRuns(
  current: WorkflowRunRecord[],
  incoming: WorkflowRunRecord[],
) {
  const byId = new Map(current.map((run) => [run.id, run]));
  for (const run of incoming) {
    const existing = byId.get(run.id);
    if (
      !existing ||
      existing.status === "running" ||
      run.status !== "running"
    ) {
      byId.set(run.id, run);
    }
  }
  return [...byId.values()].sort(
    (left, right) =>
      new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime(),
  );
}

export function formatRunTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function workflowMetrics(
  workflowId: string,
  runs: WorkflowRunRecord[],
) {
  const matching = runs
    .filter((run) => run.workflowId === workflowId)
    .sort(
      (left, right) =>
        new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime(),
    );
  const terminalRuns = matching.filter((run) => run.status !== "running");
  const completedRuns = terminalRuns.filter(
    (run) => run.status === "completed",
  );
  return {
    lastRun: matching[0] || null,
    terminalRuns: terminalRuns.length,
    successRate:
      terminalRuns.length > 0
        ? Math.round((completedRuns.length / terminalRuns.length) * 100)
        : null,
  };
}

export function formatRole(role: string) {
  if (!role) return "Unknown";
  return role.charAt(0).toUpperCase() + role.slice(1);
}

export function shortId(id: string) {
  return id.slice(0, 8);
}

export function executionLabel(
  executionId: string,
  executions: AgentRunRecord["specialistExecutions"],
) {
  const execution = executions.find((item) => item.id === executionId);
  return execution
    ? `${formatRole(execution.role)} · ${shortId(executionId)}`
    : shortId(executionId);
}

export function formatTraceValue(value: unknown) {
  if (value === null || value === undefined) return "Not recorded";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "Value could not be displayed";
  }
}
