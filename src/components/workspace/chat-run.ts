import { clockNow, reportClientFailure, streamSse } from "../../lib";
import { parseExecutionReceipt } from "../../execution-receipt";
import {
  appendWorkflowEvent,
  applyTaskUpdate,
  initialTasksFromGraph,
  latestWorkflowSequence,
  mergePlanTasks,
  normalizeAgentStatus,
  normalizeTaskStatus,
} from "../../task-graph";
import type {
  Artifact,
  Attachment,
  ChatRunOptions,
  Conversation,
  Handoff,
  KnowledgeSearchResult,
  Message,
  RuntimeMeta,
  SpecialistExecution,
  ToolActivity,
  WorkflowEvent,
} from "../../types";
import {
  createQueuedTasks,
  defaultRunOptions,
  mergeRuntimeAgents,
  RUNTIME_AGENT_IDS,
  settleAgentStatuses,
  titleFromPrompt,
  workflowStatusFromTaskStatus,
  type ActiveChatRun,
} from "./model";
import type { WorkspaceOperationContext } from "./operation-types";

export async function launchChat(
  context: WorkspaceOperationContext,
  text: string,
  runAttachments: Attachment[],
  conversation: Conversation,
  options: ChatRunOptions = defaultRunOptions,
) {
  const {
    canMutate,
    notify,
    settings,
    runtime,
    workspaceClient,
    activeChatRunRef,
    chatGenerationRef,
    setRunning,
    setRuntime,
    setAgents,
    updateConversation,
  } = context;

  if (!canMutate) {
    notify("Viewer access is read-only.");
    return;
  }
  const runOptions = options;
  const taskGraph =
    runOptions.agentMode === "dag" ? runOptions.taskGraph : undefined;
  const userMessage: Message = {
    id: crypto.randomUUID(),
    role: "user",
    content: text,
    createdAt: clockNow(),
    attachments: runAttachments,
  };
  const assistantId = crypto.randomUUID();
  const assistantMessage: Message = {
    id: assistantId,
    role: "assistant",
    content: "",
    createdAt: clockNow(),
    pending: true,
    taskGraph,
    executionReceipt: null,
  };
  const liveExecutions = new Map<string, SpecialistExecution>();
  const liveHandoffs: Handoff[] = [];
  let liveWorkflowEvents: WorkflowEvent[] = [];
  let liveWorkflowId: string | null = null;
  let finalExecutionId: string | null = null;
  let terminalOutcome: "done" | "failed" | "cancelled" | null = null;
  const history = conversation.messages.slice(-12).map((message) => ({
    role: message.role,
    content: message.content,
  }));
  const controller = new AbortController();
  const generation = chatGenerationRef.current + 1;
  chatGenerationRef.current = generation;
  const activeRun: ActiveChatRun = {
    controller,
    conversationId: conversation.id,
    assistantMessageId: assistantId,
    generation,
  };
  activeChatRunRef.current = activeRun;
  const isCurrentGeneration = () =>
    chatGenerationRef.current === generation &&
    activeChatRunRef.current?.generation === generation;
  let knowledge: KnowledgeSearchResult[] = [];
  if (
    text.trim() &&
    (settings.memory || runOptions.contextMode === "knowledge")
  ) {
    try {
      knowledge = await workspaceClient.searchKnowledge(text);
    } catch (error) {
      reportClientFailure("workspace.knowledge_search_failed", {}, error);
      knowledge = [];
    }
  }
  if (!isCurrentGeneration()) return;

  updateConversation(conversation.id, (current) => ({
    ...current,
    title:
      current.title === "New task"
        ? titleFromPrompt(text.trim() || runAttachments[0]?.name || "New task")
        : current.title,
    runOptions,
    messages: [...current.messages, userMessage, assistantMessage],
    tasks: taskGraph
      ? initialTasksFromGraph(taskGraph)
      : (current.tasks.length ? current.tasks : createQueuedTasks()).map(
          (task, index) => ({
            ...task,
            status: index === 0 ? "working" : "queued",
          }),
        ),
  }));
  setRunning(true);
  setAgents((current) =>
    mergeRuntimeAgents(current).map((agent) => ({
      ...agent,
      status:
        runOptions.agentMode === "solo"
          ? agent.id === "coordinator"
            ? "working"
            : "idle"
          : RUNTIME_AGENT_IDS.has(agent.id)
            ? "queued"
            : "idle",
      executionId: null,
      pid: null,
      toolCallCount: 0,
      error: null,
      startedAt: null,
      completedAt: null,
    })),
  );

  try {
    const response = await workspaceClient.fetchResponse("/api/chat", {
      method: "POST",
      body: JSON.stringify({
        message: text,
        attachments: runAttachments,
        conversationId: conversation.id,
        projectId: conversation.projectId,
        history,
        knowledge,
        options: runOptions,
        settings,
      }),
      signal: controller.signal,
    });

    await streamSse(response, (event, data) => {
      if (!isCurrentGeneration()) return;

      const persistWorkflowEvent = () => {
        const sequence = Number(data.sequence);
        if (!Number.isFinite(sequence) || sequence <= 0) return;
        const workflowEvent: WorkflowEvent = {
          sequence,
          type: typeof data.type === "string" ? data.type : "workflow.event",
          payload: data.payload ?? null,
          createdAt:
            typeof data.createdAt === "string"
              ? data.createdAt
              : new Date().toISOString(),
        };
        liveWorkflowEvents = appendWorkflowEvent(
          liveWorkflowEvents,
          workflowEvent,
        );
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((message) =>
            message.id === assistantId
              ? {
                  ...message,
                  workflowId: liveWorkflowId || message.workflowId,
                  workflowStatus: "running",
                  workflowEvents: liveWorkflowEvents,
                  workflowEventSequence:
                    latestWorkflowSequence(liveWorkflowEvents),
                }
              : message,
          ),
        }));
      };

      const persistRuntimeEvidence = () => {
        const specialistExecutions = [...liveExecutions.values()].sort(
          (left, right) => left.sequence - right.sequence,
        );
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((message) =>
            message.id === assistantId
              ? {
                  ...message,
                  executionId: finalExecutionId || message.executionId,
                  specialistExecutions,
                  handoffs: [...liveHandoffs],
                }
              : message,
          ),
        }));
      };

      if (event === "meta") {
        const meta = data as Partial<RuntimeMeta>;
        setRuntime((current) => ({
          ...current,
          ...meta,
          mode: meta.mode || current.mode,
          model: meta.model || current.model,
        }));
        if (meta.specialistModels) {
          setAgents((current) =>
            mergeRuntimeAgents(current).map((agent) => ({
              ...agent,
              model: meta.specialistModels?.[agent.id] || agent.model,
            })),
          );
        }
        if (typeof meta.workflowId === "string") {
          liveWorkflowId = meta.workflowId;
          activeRun.workflowId = meta.workflowId;
        }
        if (typeof meta.runId === "string" && meta.runId) {
          activeRun.serverRunId = meta.runId;
        }
        if (activeRun.serverRunId || liveWorkflowId) {
          updateConversation(conversation.id, (current) => ({
            ...current,
            messages: current.messages.map((message) =>
              message.id === assistantId
                ? {
                    ...message,
                    runId: activeRun.serverRunId || message.runId,
                    workflowId: liveWorkflowId || message.workflowId,
                    workflowStatus: liveWorkflowId
                      ? "running"
                      : message.workflowStatus,
                  }
                : message,
            ),
          }));
        }
      }

      if (event === "workflow_event") {
        persistWorkflowEvent();
      }

      if (event === "plan" && Array.isArray(data.tasks)) {
        if (typeof data.workflowId === "string") {
          liveWorkflowId = data.workflowId;
          activeRun.workflowId = data.workflowId;
        }
        updateConversation(conversation.id, (current) => ({
          ...current,
          tasks: mergePlanTasks(current.tasks, data.tasks, taskGraph),
          messages: current.messages.map((message) =>
            message.id === assistantId
              ? {
                  ...message,
                  workflowId: liveWorkflowId || message.workflowId,
                  workflowStatus: liveWorkflowId
                    ? "running"
                    : message.workflowStatus,
                  taskGraph,
                }
              : message,
          ),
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
          if (eventRole === "synthesizer") {
            finalExecutionId = executionId;
          }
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
        liveHandoffs.push({
          id: typeof data.id === "string" ? data.id : crypto.randomUUID(),
          producerRole: data.producerRole,
          consumerRole: String(data.consumerRole || ""),
          sequence: Number(data.sequence) || liveHandoffs.length + 1,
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

      if (event === "token" && typeof data.text === "string") {
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((message) =>
            message.id === assistantId
              ? { ...message, content: message.content + data.text }
              : message,
          ),
        }));
      }

      if (event === "task" && typeof data.id === "string") {
        updateConversation(conversation.id, (current) => ({
          ...current,
          tasks: applyTaskUpdate(current.tasks, data, taskGraph),
        }));
      }

      if (event === "artifact" && data.path) {
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((message) =>
            message.id === assistantId
              ? { ...message, artifact: data as unknown as Artifact }
              : message,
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
          messages: current.messages.map((message) => {
            if (message.id !== assistantId) return message;
            const activities = message.toolActivities || [];
            const existing = activities.findIndex(
              (item) => item.callId === activity.callId,
            );
            const next =
              existing === -1
                ? [...activities, activity]
                : activities.map((item, index) =>
                    index === existing ? { ...item, ...activity } : item,
                  );
            return { ...message, toolActivities: next };
          }),
        }));
      }

      if (event === "tool_end" && typeof data.callId === "string") {
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((message) => {
            if (message.id !== assistantId) return message;
            const activities = message.toolActivities || [];
            const next = activities.map((item) =>
              item.callId === data.callId
                ? {
                    ...item,
                    status:
                      data.status === "failed"
                        ? ("failed" as const)
                        : data.status === "denied"
                          ? ("denied" as const)
                          : ("completed" as const),
                    result: data.result,
                    error:
                      typeof data.error === "string" ? data.error : undefined,
                    durationMs:
                      typeof data.durationMs === "number"
                        ? data.durationMs
                        : undefined,
                  }
                : item,
            );
            return { ...message, toolActivities: next };
          }),
        }));
      }

      if (event === "error") {
        terminalOutcome = "failed";
        updateConversation(conversation.id, (current) => ({
          ...current,
          messages: current.messages.map((message) =>
            message.id === assistantId
              ? {
                  ...message,
                  content:
                    `I couldn't complete the live model request.\n\n> ${String(data.message || "Unknown runtime error")}\n\n` +
                    "Check the provider configuration and API health, then try again.",
                  toolActivities: message.toolActivities?.map((activity) =>
                    activity.status === "running"
                      ? {
                          ...activity,
                          status: "failed",
                          error: String(
                            data.message || "The run stopped before completion.",
                          ),
                        }
                      : activity,
                  ),
                  pending: false,
                  failed: true,
                  cancelled: false,
                  workflowId: liveWorkflowId || message.workflowId,
                  workflowStatus: liveWorkflowId
                    ? "failed"
                    : message.workflowStatus,
                  workflowEvents: liveWorkflowEvents,
                  workflowEventSequence:
                    latestWorkflowSequence(liveWorkflowEvents),
                  artifact: undefined,
                  executionReceipt: null,
                }
              : message,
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
        updateConversation(conversation.id, (current) => {
          const nextMessages = current.messages.map((message) => {
            if (message.id !== assistantId) return message;
            const failureMessage = String(
              data.error ||
                (doneStatus === "cancelled"
                  ? "The workflow was cancelled."
                  : "The workflow did not complete successfully."),
            );
            return {
              ...message,
              pending: false,
              createdAt: clockNow(),
              runId:
                typeof data.runId === "string" ? data.runId : message.runId,
              durationMs:
                typeof data.durationMs === "number"
                  ? data.durationMs
                  : message.durationMs,
              toolCallCount:
                typeof data.toolCallCount === "number"
                  ? data.toolCallCount
                  : message.toolCallCount,
              executionId: finalExecutionId || message.executionId,
              workflowId:
                typeof data.workflowId === "string"
                  ? data.workflowId
                  : liveWorkflowId || message.workflowId,
              workflowStatus:
                liveWorkflowId ||
                typeof data.workflowId === "string" ||
                message.workflowId
                  ? workflowStatusFromTaskStatus(doneStatus)
                  : message.workflowStatus,
              workflowEvents: liveWorkflowEvents,
              workflowEventSequence:
                Number(data.eventSequence) ||
                latestWorkflowSequence(liveWorkflowEvents),
              failed: doneOutcome === "failed",
              cancelled: doneOutcome === "cancelled",
              artifact: doneSucceeded ? message.artifact : undefined,
              executionReceipt,
              content:
                doneStatus === "done" || message.content
                  ? message.content
                  : `The workflow did not finish.\n\n> ${failureMessage}`,
            };
          });
          return { ...current, messages: nextMessages };
        });
        activeChatRunRef.current = null;
        setRunning(false);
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
          : "The agent service stopped before returning a response.";
      updateConversation(conversation.id, (current) => ({
        ...current,
        messages: current.messages.map((message) =>
          message.id === assistantId
            ? {
                ...message,
                content: `I couldn't complete the request.\n\n> ${failureMessage}`,
                pending: false,
                failed: true,
                cancelled: false,
                workflowId: liveWorkflowId || message.workflowId,
                workflowStatus: liveWorkflowId
                  ? "failed"
                  : message.workflowStatus,
                workflowEvents: liveWorkflowEvents,
                workflowEventSequence:
                  latestWorkflowSequence(liveWorkflowEvents),
                artifact: undefined,
                executionReceipt: null,
                toolActivities: message.toolActivities?.map((activity) =>
                  activity.status === "running"
                    ? {
                        ...activity,
                        status: "failed",
                        error:
                          "The run ended before this tool call completed.",
                      }
                    : activity,
                ),
              }
            : message,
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
      setRunning(false);
      setAgents((current) =>
        settleAgentStatuses(current, terminalOutcome || "failed"),
      );
      updateConversation(conversation.id, (current) => {
        let changed = false;
        const nextMessages = current.messages.map((message) => {
          if (message.id !== assistantId || !message.pending) return message;
          changed = true;
          return {
            ...message,
            pending: false,
            failed: true,
            cancelled: false,
            workflowId: liveWorkflowId || message.workflowId,
            workflowStatus: liveWorkflowId
              ? "failed"
              : message.workflowStatus,
            workflowEvents: liveWorkflowEvents,
            workflowEventSequence: latestWorkflowSequence(liveWorkflowEvents),
            artifact: undefined,
            executionReceipt: null,
            content:
              message.content ||
              "The run ended before a final response was received.",
            toolActivities: message.toolActivities?.map((activity) =>
              activity.status === "running"
                ? {
                    ...activity,
                    status: "failed" as const,
                    error: "The run ended before this tool call completed.",
                  }
                : activity,
            ),
          };
        });
        const tasks = current.tasks.map((task) =>
          task.status === "queued" || task.status === "working"
            ? { ...task, status: "failed" as const }
            : task,
        );
        return changed
          ? { ...current, messages: nextMessages, tasks }
          : current;
      });
    }
  }
}
