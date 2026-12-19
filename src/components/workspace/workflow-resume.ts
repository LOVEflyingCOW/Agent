import { clockNow, streamSse } from "../../lib";
import { parseExecutionReceipt } from "../../execution-receipt";
import {
  appendWorkflowEvent,
  applyTaskUpdate,
  latestWorkflowSequence,
  mergePlanTasks,
  normalizeAgentStatus,
  normalizeTaskStatus,
} from "../../task-graph";
import type {
  Artifact,
  Conversation,
  Handoff,
  Message,
  RuntimeMeta,
  SpecialistExecution,
  ToolActivity,
} from "../../types";
import {
  mergeRuntimeAgents,
  RUNTIME_AGENT_IDS,
  settleAgentStatuses,
  workflowEventFromSse,
  workflowStatusFromTaskStatus,
  type ActiveChatRun,
} from "./model";
import type { WorkspaceOperationContext } from "./operation-types";

export async function resumeWorkflow(
  context: WorkspaceOperationContext,
  messageId: string,
  workflowId: string,
) {
  const {
    canMutate,
    notify,
    runtime,
    workspaceClient,
    conversations,
    activeChatRunRef,
    chatGenerationRef,
    resumingWorkflowIdRef,
    setRunning,
    setResumingWorkflowId,
    setRuntime,
    setAgents,
    updateConversation,
  } = context;

  if (!canMutate) {
    notify("Viewer access is read-only.");
    return;
  }
  if (resumingWorkflowIdRef.current || activeChatRunRef.current) {
    notify("Another agent run is already active.");
    return;
  }

  let targetConversation: Conversation | undefined;
  let targetMessage: Message | undefined;
  for (const conversation of conversations) {
    const message = conversation.messages.find(
      (candidate) =>
        candidate.id === messageId &&
        candidate.role === "assistant" &&
        candidate.workflowId === workflowId,
    );
    if (!message) continue;
    targetConversation = conversation;
    targetMessage = message;
    break;
  }
  if (!targetConversation || !targetMessage) {
    notify("The failed workflow could not be found.");
    return;
  }

  const conversation = targetConversation;
  const message = targetMessage;
  const taskGraph = conversation.runOptions?.taskGraph;
  const controller = new AbortController();
  const generation = chatGenerationRef.current + 1;
  chatGenerationRef.current = generation;
  const activeRun: ActiveChatRun = {
    controller,
    conversationId: conversation.id,
    assistantMessageId: message.id,
    generation,
    serverRunId: message.runId,
    workflowId,
  };
  activeChatRunRef.current = activeRun;
  resumingWorkflowIdRef.current = workflowId;
  setResumingWorkflowId(workflowId);
  setRunning(true);

  const liveExecutions = new Map<string, SpecialistExecution>(
    (message.specialistExecutions || []).map((execution) => [
      execution.id,
      execution,
    ]),
  );
  const liveHandoffs: Handoff[] = [...(message.handoffs || [])];
  let liveWorkflowEvents = [...(message.workflowEvents || [])];
  let liveWorkflowId = workflowId;
  let finalExecutionId = message.executionId || null;
  let terminalOutcome: "done" | "failed" | "cancelled" | null = null;
  const isCurrentGeneration = () =>
    chatGenerationRef.current === generation &&
    activeChatRunRef.current?.generation === generation;

  updateConversation(conversation.id, (current) => ({
    ...current,
    messages: current.messages.map((candidate) =>
      candidate.id === message.id
        ? {
            ...candidate,
            content: "",
            pending: true,
            failed: false,
            cancelled: false,
            artifact: undefined,
            executionReceipt: null,
            workflowId,
            workflowStatus: "running",
            workflowEvents: liveWorkflowEvents,
            workflowEventSequence:
              candidate.workflowEventSequence ||
              latestWorkflowSequence(liveWorkflowEvents),
          }
        : candidate,
    ),
    tasks: current.tasks.map((task) =>
      task.status === "failed" || task.status === "working"
        ? { ...task, status: "queued" }
        : task,
    ),
  }));
  setAgents((current) =>
    mergeRuntimeAgents(current).map((agent) => ({
      ...agent,
      status: RUNTIME_AGENT_IDS.has(agent.id) ? "queued" : "idle",
      executionId: null,
      pid: null,
      toolCallCount: 0,
      error: null,
      startedAt: null,
      completedAt: null,
    })),
  );

  try {
    const response = await workspaceClient.resumeAgentWorkflow(workflowId, {
      after: message.workflowEventSequence || 0,
      agentRunId: message.runId,
    });

    await streamSse(response, (event, data) => {
      if (!isCurrentGeneration()) return;

      const persistWorkflowEvent = () => {
        const workflowEvent = workflowEventFromSse(data);
        if (!workflowEvent) return;
        liveWorkflowEvents = appendWorkflowEvent(
          liveWorkflowEvents,
          workflowEvent,
        );
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) =>
            candidate.id === message.id
              ? {
                  ...candidate,
                  workflowId: liveWorkflowId,
                  workflowStatus: "running",
                  workflowEvents: liveWorkflowEvents,
                  workflowEventSequence:
                    latestWorkflowSequence(liveWorkflowEvents),
                  artifact: undefined,
                  executionReceipt: null,
                }
              : candidate,
          ),
        }));
      };

      const persistRuntimeEvidence = () => {
        const specialistExecutions = [...liveExecutions.values()].sort(
          (left, right) => left.sequence - right.sequence,
        );
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) =>
            candidate.id === message.id
              ? {
                  ...candidate,
                  executionId: finalExecutionId || candidate.executionId,
                  specialistExecutions,
                  handoffs: [...liveHandoffs],
                }
              : candidate,
          ),
        }));
      };

      if (event === "workflow_event") {
        persistWorkflowEvent();
      }

      if (event === "meta") {
        const meta = data as Partial<RuntimeMeta>;
        setRuntime((current) => ({
          ...current,
          ...meta,
          mode: meta.mode || current.mode,
          model: meta.model || current.model,
        }));
        if (typeof meta.workflowId === "string") {
          liveWorkflowId = meta.workflowId;
          activeRun.workflowId = meta.workflowId;
        }
        if (typeof meta.runId === "string" && meta.runId) {
          activeRun.serverRunId = meta.runId;
        }
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) =>
            candidate.id === message.id
              ? {
                  ...candidate,
                  runId: activeRun.serverRunId || candidate.runId,
                  workflowId: liveWorkflowId,
                  workflowStatus: "running",
                }
              : candidate,
          ),
        }));
        if (meta.specialistModels) {
          setAgents((current) =>
            mergeRuntimeAgents(current).map((agent) => ({
              ...agent,
              model: meta.specialistModels?.[agent.id] || agent.model,
            })),
          );
        }
      }

      if (event === "plan" && Array.isArray(data.tasks)) {
        updateConversation(conversation.id, (current) => ({
          ...current,
          tasks: mergePlanTasks(current.tasks, data.tasks, taskGraph),
        }));
      }

      if (event === "task" && typeof data.id === "string") {
        updateConversation(conversation.id, (current) => ({
          ...current,
          tasks: applyTaskUpdate(current.tasks, data, taskGraph),
        }));
      }

      if (event === "agent" && typeof data.id === "string") {
        const eventStatus = normalizeAgentStatus(data.status);
        const taskStatus = normalizeTaskStatus(data.status);
        const storedStatus: SpecialistExecution["status"] =
          taskStatus === "done"
            ? "completed"
            : taskStatus === "failed" || taskStatus === "cancelled"
              ? taskStatus
              : "running";
        const eventRole =
          typeof data.role === "string" ? data.role : String(data.id);
        const executionId =
          typeof data.executionId === "string" ? data.executionId : null;
        const eventModel =
          typeof data.model === "string" ? data.model : runtime.model;
        const eventTime = new Date().toISOString();
        if (executionId) {
          const existing = liveExecutions.get(executionId);
          liveExecutions.set(executionId, {
            id: executionId,
            role: eventRole,
            sequence: Number(data.sequence) || existing?.sequence || 0,
            status: storedStatus,
            pid:
              typeof data.pid === "number" ? data.pid : existing?.pid || null,
            provider: runtime.provider,
            model: eventModel,
            error:
              typeof data.error === "string"
                ? data.error
                : existing?.error || null,
            toolCallCount:
              typeof data.toolCallCount === "number"
                ? data.toolCallCount
                : existing?.toolCallCount || 0,
            startedAt: existing?.startedAt || eventTime,
            completedAt:
              storedStatus === "completed" ||
              storedStatus === "failed" ||
              storedStatus === "cancelled"
                ? eventTime
                : null,
          });
          if (eventRole === "synthesizer") finalExecutionId = executionId;
        }
        setAgents((current) =>
          mergeRuntimeAgents(current).map((agent) =>
            agent.id === eventRole || agent.role.toLowerCase() === eventRole
              ? {
                  ...agent,
                  status: eventStatus,
                  model:
                    typeof data.model === "string" ? data.model : agent.model,
                  executionId,
                  pid: typeof data.pid === "number" ? data.pid : agent.pid,
                  toolCallCount:
                    typeof data.toolCallCount === "number"
                      ? data.toolCallCount
                      : agent.toolCallCount,
                  error:
                    typeof data.error === "string" ? data.error : agent.error,
                  startedAt:
                    eventStatus === "working" ? eventTime : agent.startedAt,
                  completedAt:
                    eventStatus === "done" ||
                    eventStatus === "failed" ||
                    eventStatus === "cancelled"
                      ? eventTime
                      : agent.completedAt,
                }
              : agent,
          ),
        );
        persistRuntimeEvidence();
      }

      if (event === "handoff" && typeof data.producerRole === "string") {
        const handoffSequence =
          Number(data.sequence) || liveHandoffs.length + 1;
        if (
          !liveHandoffs.some((handoff) => handoff.sequence === handoffSequence)
        ) {
          liveHandoffs.push({
            id: typeof data.id === "string" ? data.id : crypto.randomUUID(),
            producerRole: data.producerRole,
            consumerRole: String(data.consumerRole || ""),
            sequence: handoffSequence,
            payload: {
              output:
                typeof data.preview === "string" ? data.preview : undefined,
              toolCallCount:
                typeof data.toolCallCount === "number"
                  ? data.toolCallCount
                  : undefined,
            },
            preview:
              typeof data.preview === "string" ? data.preview : undefined,
            toolCallCount:
              typeof data.toolCallCount === "number"
                ? data.toolCallCount
                : undefined,
            createdAt: new Date().toISOString(),
          });
          persistRuntimeEvidence();
        }
      }

      if (event === "token" && typeof data.text === "string") {
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) =>
            candidate.id === message.id
              ? { ...candidate, content: candidate.content + data.text }
              : candidate,
          ),
        }));
      }

      if (event === "artifact" && data.path) {
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) =>
            candidate.id === message.id
              ? {
                  ...candidate,
                  artifact: data as unknown as Artifact,
                }
              : candidate,
          ),
        }));
      }

      if (event === "tool_start" && typeof data.callId === "string") {
        const activity: ToolActivity = {
          callId: data.callId,
          sequence: Number(data.sequence) || 0,
          name: String(data.name || "Tool"),
          status: "running",
          arguments: data.arguments,
          executionId:
            typeof data.executionId === "string" ? data.executionId : null,
        };
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) => {
            if (candidate.id !== message.id) return candidate;
            const activities = candidate.toolActivities || [];
            const existing = activities.findIndex(
              (item) => item.callId === activity.callId,
            );
            const next =
              existing === -1
                ? [...activities, activity]
                : activities.map((item, index) =>
                    index === existing ? { ...item, ...activity } : item,
                  );
            return { ...candidate, toolActivities: next };
          }),
        }));
      }

      if (event === "tool_end" && typeof data.callId === "string") {
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) =>
            candidate.id === message.id
              ? {
                  ...candidate,
                  toolActivities: candidate.toolActivities?.map((activity) =>
                    activity.callId === data.callId
                      ? {
                          ...activity,
                          status:
                            data.status === "failed"
                              ? ("failed" as const)
                              : data.status === "denied"
                                ? ("denied" as const)
                                : ("completed" as const),
                          result: data.result,
                          error:
                            typeof data.error === "string"
                              ? data.error
                              : undefined,
                          durationMs:
                            typeof data.durationMs === "number"
                              ? data.durationMs
                              : undefined,
                        }
                      : activity,
                  ),
                }
              : candidate,
          ),
        }));
      }

      if (event === "error") {
        terminalOutcome = "failed";
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) =>
            candidate.id === message.id
              ? {
                  ...candidate,
                  content: `The workflow could not be resumed.\n\n> ${String(
                    data.message || "Unknown runtime error",
                  )}`,
                  pending: false,
                  failed: true,
                  cancelled: false,
                  workflowStatus: "failed",
                  workflowEvents: liveWorkflowEvents,
                  workflowEventSequence:
                    latestWorkflowSequence(liveWorkflowEvents),
                }
              : candidate,
          ),
          tasks: current.tasks.map((task) =>
            task.status === "queued" || task.status === "working"
              ? { ...task, status: "failed" }
              : task,
          ),
        }));
      }

      if (event === "done") {
        const doneStatus =
          data.status === undefined
            ? "done"
            : normalizeTaskStatus(data.status);
        const doneOutcome =
          doneStatus === "done"
            ? "done"
            : doneStatus === "cancelled"
              ? "cancelled"
              : "failed";
        terminalOutcome = doneOutcome;
        const doneSucceeded = doneStatus === "done";
        const executionReceipt = doneSucceeded
          ? parseExecutionReceipt(data.executionReceipt)
          : null;
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((candidate) => {
            if (candidate.id !== message.id) return candidate;
            const failureMessage = String(
              data.error ||
                (doneStatus === "cancelled"
                  ? "The workflow was cancelled."
                  : "The workflow did not complete successfully."),
            );
            return {
              ...candidate,
              pending: false,
              createdAt: clockNow(),
              runId:
                typeof data.runId === "string" ? data.runId : candidate.runId,
              durationMs:
                typeof data.durationMs === "number"
                  ? data.durationMs
                  : candidate.durationMs,
              toolCallCount:
                typeof data.toolCallCount === "number"
                  ? data.toolCallCount
                  : candidate.toolCallCount,
              executionId: finalExecutionId || candidate.executionId,
              workflowId:
                typeof data.workflowId === "string"
                  ? data.workflowId
                  : liveWorkflowId,
              workflowStatus: workflowStatusFromTaskStatus(doneStatus),
              workflowEvents: liveWorkflowEvents,
              workflowEventSequence:
                Number(data.eventSequence) ||
                latestWorkflowSequence(liveWorkflowEvents),
              failed: doneOutcome === "failed",
              cancelled: doneOutcome === "cancelled",
              artifact: doneSucceeded ? candidate.artifact : undefined,
              executionReceipt,
              content:
                doneStatus === "done" || candidate.content
                  ? candidate.content
                  : `The workflow did not finish.\n\n> ${failureMessage}`,
            };
          }),
        }));
      }
    });
  } catch (error) {
    if (
      isCurrentGeneration() &&
      !(error instanceof DOMException && error.name === "AbortError")
    ) {
      const failureMessage =
        error instanceof Error
          ? error.message
          : "The workflow resume request failed.";
      terminalOutcome = "failed";
      updateConversation(conversation.id, (current) => ({
        ...current,
        messages: current.messages.map((candidate) =>
          candidate.id === message.id
            ? {
                ...candidate,
                content: `The workflow could not be resumed.\n\n> ${failureMessage}`,
                pending: false,
                failed: true,
                cancelled: false,
                workflowStatus: "failed",
                workflowEvents: liveWorkflowEvents,
                workflowEventSequence:
                  latestWorkflowSequence(liveWorkflowEvents),
                artifact: undefined,
                executionReceipt: null,
              }
            : candidate,
        ),
        tasks: current.tasks.map((task) =>
          task.status === "queued" || task.status === "working"
            ? { ...task, status: "failed" }
            : task,
        ),
      }));
    }
  } finally {
    if (isCurrentGeneration()) {
      activeChatRunRef.current = null;
      resumingWorkflowIdRef.current = null;
      setResumingWorkflowId(null);
      setRunning(false);
      setAgents((current) =>
        settleAgentStatuses(current, terminalOutcome || "failed"),
      );
      updateConversation(conversation.id, (current) => {
        let changed = false;
        const nextMessages = current.messages.map((candidate) => {
          if (candidate.id !== message.id || !candidate.pending) {
            return candidate;
          }
          changed = true;
          return {
            ...candidate,
            pending: false,
            failed: true,
            cancelled: false,
            workflowStatus: "failed" as const,
            workflowEvents: liveWorkflowEvents,
            workflowEventSequence: latestWorkflowSequence(liveWorkflowEvents),
          artifact: undefined,
          executionReceipt: null,
            content:
              candidate.content ||
              "The workflow resume ended before a final response was received.",
          };
        });
        return changed ? { ...current, messages: nextMessages } : current;
      });
    }
  }
}
