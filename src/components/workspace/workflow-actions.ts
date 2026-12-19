import { reportClientFailure, streamSse } from "../../lib";
import type { RuntimeMeta, Workflow } from "../../types";
import { normalizeWorkflowStepStatus } from "./model";
import type { WorkspaceOperationContext } from "./operation-types";

export function cancelWorkflowRun(
  context: WorkspaceOperationContext,
  notice = "Workflow run cancelled",
) {
  const {
    notify,
    workflowRun: activeRun,
    workspaceClient,
    workflowGenerationRef,
    workflowControllerRef,
    setWorkflowRun,
  } = context;
  workflowGenerationRef.current += 1;
  workflowControllerRef.current?.abort();
  workflowControllerRef.current = null;
  if (!activeRun?.running) return;

  setWorkflowRun((current) =>
    current && current.id === activeRun.id
      ? {
          ...current,
          running: false,
          status: "cancelled",
          error: "Cancelled by the user.",
          steps: current.steps.map((step) =>
            step.status === "running"
              ? { ...step, status: "cancelled" as const }
              : step,
          ),
        }
      : current,
  );
  if (activeRun.agentRunId) {
    void workspaceClient
      .cancelAgentRun(activeRun.agentRunId)
      .catch((error) => {
        reportClientFailure(
          "workspace.active_agent_cancel_failed",
          { runId: activeRun.agentRunId },
          error,
        );
      });
  }
  notify(notice);
}

export async function runWorkflow(
  context: WorkspaceOperationContext,
  workflow: Workflow,
) {
  const {
    canMutate,
    notify,
    workflowRun,
    workspaceClient,
    workflowGenerationRef,
    workflowControllerRef,
    setRuntime,
    setWorkflowRun,
  } = context;

  if (!canMutate) {
    notify("Viewer access is read-only.");
    return;
  }
  if (workflowRun?.running) return;
  const controller = new AbortController();
  const generation = workflowGenerationRef.current + 1;
  workflowGenerationRef.current = generation;
  workflowControllerRef.current = controller;
  const isCurrentGeneration = () =>
    workflowGenerationRef.current === generation &&
    workflowControllerRef.current === controller;
  setWorkflowRun({
    id: workflow.id,
    running: true,
    status: "running",
    steps: workflow.steps.map((label) => ({ label, status: "queued" })),
  });

  try {
    const response = await workspaceClient.fetchResponse(
      `/api/workflows/${workflow.id}/run`,
      {
        method: "POST",
        body: JSON.stringify({
          trigger: "manual run",
          workflow: {
            name: workflow.name,
            trigger: workflow.trigger,
            cadence: workflow.cadence,
            steps: workflow.steps,
          },
        }),
        signal: controller.signal,
      },
    );
    await streamSse(response, (event, data) => {
      if (!isCurrentGeneration()) return;

      if (event === "meta") {
        const meta = data as Partial<RuntimeMeta>;
        setRuntime((current) => ({
          ...current,
          ...meta,
          mode: meta.mode || current.mode,
          model: meta.model || current.model,
        }));
        setWorkflowRun((current) =>
          current
            ? {
                ...current,
                runId:
                  typeof data.runId === "string" ? data.runId : current.runId,
                agentRunId:
                  typeof data.agentRunId === "string"
                    ? data.agentRunId
                    : current.agentRunId,
              }
            : current,
        );
      }

      if (event === "step" && typeof data.index === "number") {
        const status = normalizeWorkflowStepStatus(data.status);
        if (!status) return;
        setWorkflowRun((current) => {
          if (!current) return current;
          return {
            ...current,
            steps: current.steps.map((step, index) =>
              index === data.index
                ? {
                    ...step,
                    status,
                  }
                : step,
            ),
          };
        });
      }
      if (event === "result" && typeof data.summary === "string") {
        setWorkflowRun((current) =>
          current ? { ...current, result: data.summary as string } : current,
        );
      }
      if (event === "error" && typeof data.message === "string") {
        setWorkflowRun((current) =>
          current
            ? {
                ...current,
                running: false,
                status: "failed",
                error: data.message as string,
                steps: current.steps.map((step) =>
                  step.status === "running"
                    ? { ...step, status: "failed" as const }
                    : step,
                ),
              }
            : current,
        );
        notify(`${workflow.name} failed`);
      }
      if (event === "done") {
        const failed = data.status === "failed";
        setWorkflowRun((current) =>
          current
            ? {
                ...current,
                running: false,
                status: failed ? "failed" : "completed",
                error: failed
                  ? current.error || "The workflow ended with an error."
                  : undefined,
              }
            : current,
        );
        notify(`${workflow.name} ${failed ? "failed" : "completed"}`);
      }
    });
  } catch (error) {
    if (
      isCurrentGeneration() &&
      !(error instanceof DOMException && error.name === "AbortError")
    ) {
      const message =
        error instanceof Error
          ? error.message
          : "The workflow service stopped before returning a response.";
      setWorkflowRun((current) =>
        current
          ? {
              ...current,
              running: false,
              status: "failed",
              error: message,
              steps: current.steps.map((step) =>
                step.status === "running" || step.status === "queued"
                  ? { ...step, status: "failed" as const }
                  : step,
              ),
            }
          : current,
      );
      notify(`${workflow.name} failed`);
    }
  } finally {
    if (isCurrentGeneration()) {
      workflowControllerRef.current = null;
      setWorkflowRun((current) =>
        current?.running
          ? {
              ...current,
              running: false,
              status: "failed",
              error: "The workflow stream ended before completion.",
              steps: current.steps.map((step) =>
                step.status === "running"
                  ? { ...step, status: "failed" as const }
                  : step,
              ),
            }
          : current,
      );
    }
  }
}

export function saveWorkflow(
  context: WorkspaceOperationContext,
  workflow: Workflow,
) {
  const {
    canMutate,
    notify,
    workflowRun,
    setWorkflows,
    setWorkflowRun,
  } = context;
  if (!canMutate) {
    notify("Viewer access is read-only.");
    return;
  }
  setWorkflows((current) => {
    const exists = current.some((item) => item.id === workflow.id);
    return exists
      ? current.map((item) => (item.id === workflow.id ? workflow : item))
      : [workflow, ...current];
  });
  if (workflowRun?.id === workflow.id) {
    if (workflowRun.running) {
      cancelWorkflowRun(
        context,
        "Workflow run cancelled because its definition changed",
      );
    } else {
      setWorkflowRun(undefined);
    }
  }
}
