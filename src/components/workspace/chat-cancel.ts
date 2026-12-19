import { reportClientFailure } from "../../lib";
import { settleAgentStatuses } from "./model";
import type { WorkspaceOperationContext } from "./operation-types";

export function cancelActiveChatRun(
  context: WorkspaceOperationContext,
  notice = "Agent run cancelled",
) {
  const {
    notify,
    workspaceClient,
    activeChatRunRef,
    chatGenerationRef,
    resumingWorkflowIdRef,
    setResumingWorkflowId,
    setRunning,
    setAgents,
    updateConversation,
  } = context;
  const run = activeChatRunRef.current;
  activeChatRunRef.current = null;
  chatGenerationRef.current += 1;
  run?.controller.abort();
  resumingWorkflowIdRef.current = null;
  setResumingWorkflowId(null);
  setRunning(false);
  setAgents((current) =>
    settleAgentStatuses(current, "cancelled").map((agent) =>
      agent.status === "working" || agent.status === "queued"
        ? { ...agent, status: "cancelled" }
        : agent,
    ),
  );

  if (!run) return;

  updateConversation(run.conversationId, (current) => ({
    ...current,
    tasks: current.tasks.map((task) =>
      task.status === "queued" || task.status === "working"
        ? { ...task, status: "cancelled" }
        : task,
    ),
    messages: current.messages.map((message) => {
      if (message.id !== run.assistantMessageId) return message;
      return {
        ...message,
        content:
          message.content ||
          "The run was cancelled before a response was completed.",
        pending: false,
        cancelled: true,
        failed: false,
        runId: run.serverRunId || message.runId,
        workflowStatus: message.workflowId
          ? "cancelled"
          : message.workflowStatus,
        toolActivities: message.toolActivities?.map((activity) =>
          activity.status === "running"
            ? {
                ...activity,
                status: "failed",
                error: "Cancelled before the tool call completed.",
              }
            : activity,
        ),
      };
    }),
  }));

  if (run.workflowId) {
    void workspaceClient
      .cancelAgentWorkflow(run.workflowId, "Cancelled by the user.")
      .catch((error) => {
        reportClientFailure(
          "workspace.workflow_cancel_request_failed",
          { workflowId: run.workflowId },
          error,
        );
      });
  } else if (run.serverRunId) {
    void workspaceClient.cancelAgentRun(run.serverRunId).catch((error) => {
      reportClientFailure(
        "workspace.agent_cancel_request_failed",
        { runId: run.serverRunId },
        error,
      );
    });
  }
  notify(notice);
}
