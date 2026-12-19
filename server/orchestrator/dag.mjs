import { repositoryToolDefinitions } from "../runtime.mjs";
import {
  publicRuntimeMetadata,
  resolveModelVisionSupport,
} from "../provider.mjs";
import { attachmentsFromPersistedMetadata } from "../attachment-parser.mjs";
import { buildExecutionReceipt } from "../execution-receipt.mjs";
import { writeSseEvent } from "../sse.mjs";
import { normalizeTaskGraph } from "../task-graph.mjs";
import { runDurableTaskWorkflow } from "../task-runtime.mjs";
import { hasChatAttachmentContent } from "../validation.mjs";
import { MAX_SPECIALIST_OUTPUT_CHARS, ROLE_CONFIGS } from "./shared.mjs";
import { createWorker } from "./workers.mjs";
import { buildSpecialistMessages } from "./protocol.mjs";
import { abortError, chunkText, clampInteger, clampModelTimeout, errorMessage, isAbortError, logBestEffortFailure, normalizeKnowledge, resolveRoleModel, safeCount, send, specialistInputSummary, throwIfAborted, truncate } from "./support.mjs";

export async function multiAgentDagChatStream(body, res, runtime = {}) {
  const config = runtime.providerConfig;
  const workspaceStore = runtime.workspaceStore;
  const workspaceId = runtime.workspaceId;
  const repository = runtime.repository;
  const prompt = String(body?.message || "").trim();
  const attachments = Array.isArray(body?.attachments) ? body.attachments : [];

  if (!config?.configured || config.mode !== "live") {
    throw new Error(
      config?.configurationError ||
        "The live model provider is not configured.",
    );
  }
  if (!workspaceStore || !workspaceId || !repository) {
    throw new Error(
      "The durable multi-agent runtime is missing workspace dependencies.",
    );
  }
  if (!prompt && !hasChatAttachmentContent(attachments)) {
    throw new Error("A message or attachment is required for a live run.");
  }

  const graph = normalizeTaskGraph(body?.options?.taskGraph, {
    limits: durableGraphLimits(runtime.env || process.env),
  });
  const run = workspaceStore.createAgentRun(workspaceId, {
    conversationId: body?.conversationId,
    mode: "live",
    provider: config.provider,
    model: config.model,
    input: prompt.slice(0, 120_000),
  });
  let workflow;
  try {
    workflow = workspaceStore.createAgentWorkflow(workspaceId, {
      ...graph,
      agentRunId: run.id,
    });
  } catch (error) {
    workspaceStore.finishAgentRun(workspaceId, run.id, {
      status: "failed",
      error: errorMessage(error),
    });
    throw error;
  }

  runtime.onRunStarted?.(run);
  try {
    await executeDurableWorkflowStream({
      body,
      res,
      runtime,
      run,
      workflow,
      graph,
    });
  } finally {
    runtime.onRunFinished?.(run.id);
  }
}

export async function resumeDurableAgentWorkflow(
  workflowId,
  res,
  runtime = {},
) {
  const workspaceStore = runtime.workspaceStore;
  const workspaceId = runtime.workspaceId;
  let workflow = workspaceStore.getAgentWorkflow(
    runtime.workspaceId,
    workflowId,
  );
  if (!workflow) throw new Error("Agent workflow not found.");
  if (!workflow.agentRunId) {
    throw new Error("The workflow does not have a persisted agent run.");
  }
  const run = runtime.workspaceStore.getAgentRun(
    runtime.workspaceId,
    workflow.agentRunId,
  );
  if (!run) throw new Error("The workflow agent run not found.");
  if (!runtime.alreadyResumed) {
    workflow = workspaceStore.resumeAgentWorkflow(workspaceId, workflowId);
  }
  const graph = normalizeTaskGraph(workflow.graph, {
    limits: durableGraphLimits(runtime.env || process.env),
  });
  const replayAfter = workspaceStore.listAgentWorkflowEvents(
    workspaceId,
    workflowId,
    runtime.replayAfter || 0,
    2_000,
  );
  for (const event of replayAfter) {
    writeSseEvent(res, "workflow_event", {
      sequence: event.sequence,
      type: event.type,
      payload: event.payload,
      createdAt: event.createdAt,
    });
  }
  const initialEventSequence = replayAfter.at(-1)?.sequence || 0;
  const conversationMessages = run.conversationId
    ? workspaceStore.listConversationMessages(workspaceId, run.conversationId, {
        limit: 100,
      }).messages
    : [];
  const userMessagesBeforeRun = conversationMessages.filter(
    (message) =>
      message.role === "user" &&
      (message.content?.trim() ||
        (Array.isArray(message.attachments) && message.attachments.length > 0)) &&
      (!run.startedAt || !message.createdAt || message.createdAt <= run.startedAt),
  );
  const originalMessage =
    userMessagesBeforeRun.at(-1) ||
    conversationMessages
      .filter(
        (message) =>
          message.role === "user" &&
          (message.content?.trim() ||
            (Array.isArray(message.attachments) &&
              message.attachments.length > 0)),
      )
      .at(-1) ||
    null;
  const resumedAttachments = attachmentsFromPersistedMetadata(
    originalMessage?.attachments || [],
  );
  runtime.onRunStarted?.(run);
  try {
    await executeDurableWorkflowStream({
      body: {
        message:
          originalMessage?.content?.trim() ||
          run.input ||
          "Resume the durable workflow.",
        attachments: resumedAttachments,
        history: run.conversationId
          ? workspaceStore.getConversationHistory(
              workspaceId,
              run.conversationId,
              24,
            )
          : [],
        memory: run.conversationId
          ? workspaceStore.getConversationMemory(
              workspaceId,
              run.conversationId,
              run.input || "",
              { recentLimit: 24 },
            )
          : [],
        knowledge: [],
        settings: {},
        options: {},
      },
      res,
      runtime,
      run,
      workflow,
      graph,
      resume: true,
      initialEventSequence,
    });
  } finally {
    runtime.onRunFinished?.(run.id);
  }
}

export async function executeDurableWorkflowStream({
  body,
  res,
  runtime,
  run,
  workflow,
  graph,
  resume = false,
  initialEventSequence = 0,
}) {
  const signal = runtime.signal;
  const env = runtime.env || process.env;
  const config = runtime.providerConfig;
  const workspaceStore = runtime.workspaceStore;
  const workspaceId = runtime.workspaceId;
  const prompt = String(body?.message || "").trim();
  const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
  const history = Array.isArray(body?.history) ? body.history : [];
  const memory = Array.isArray(body?.memory) ? body.memory : [];
  const knowledge = normalizeKnowledge(body?.knowledge);
  const settings = body?.settings || {};
  const startedAt = Date.now();
  const roleModels = Object.fromEntries(
    Object.keys(ROLE_CONFIGS).map((role) => [
      role,
      resolveRoleModel(role, runtime, env),
    ]),
  );
  const terminalKeys = new Set(
    graph.nodes
      .filter((node) => !graph.edges.some((edge) => edge.from === node.key))
      .map((node) => node.key),
  );
  const streamTaskKey =
    [...graph.nodes]
      .reverse()
      .find((node) => node.role === "synthesizer" && terminalKeys.has(node.key))
      ?.key || null;
  const tasksByKey = new Map(workflow.tasks.map((task) => [task.key, task]));
  const planTasks = graph.nodes.map((node) => ({
    id: node.key,
    title: node.title,
    owner: node.role,
    status: tasksByKey.get(node.key)?.status || "queued",
    dependsOn: [...node.dependsOn],
    depth: node.depth,
  }));
  let globalToolSequence = 0;
  let streamedFinalText = "";
  let eventSequence = Number(initialEventSequence) || 0;
  let workflowForRun = workflow;

  const onEvent = (event) => {
    if (!event) return;
    eventSequence = Math.max(eventSequence, Number(event.sequence) || 0);
    send(res, "workflow_event", {
      sequence: event.sequence,
      type: event.type,
      payload: event.payload,
      createdAt: event.createdAt,
    });
  };
  const onTask = (task) => {
    const taskState = {
      id: task.key,
      key: task.key,
      title: task.title,
      owner: task.role,
      role: task.role,
      status: task.status,
      attempt: task.attempt?.number ?? task.attemptCount ?? null,
    };
    send(res, "task", taskState);
    send(res, "agent", {
      id: task.key,
      taskKey: task.key,
      role: task.role,
      name: ROLE_CONFIGS[task.role]?.name || task.role,
      status: task.status === "running" ? "working" : task.status,
      sequence: task.sequence,
      attempt: taskStatusAttempt(task),
      executionId: task.executionId || null,
      pid: task.pid || null,
      model: task.model || null,
      toolCallCount: task.toolCallCount || 0,
      error: task.error || undefined,
    });
  };

  send(res, "meta", {
    ...publicRuntimeMetadata(config, {
      runId: run.id,
      workflowId: workflow.id,
      requestId: runtime.requestId || null,
      health: "configured",
      orchestration: "durable-parallel-dag",
      topology: "dynamic",
      maxConcurrency: graph.maxConcurrency,
      taskCount: graph.nodes.length,
      specialistModels: roleModels,
      resumed: Boolean(resume),
      plannerRunId: runtime.plannerRunId || null,
    }),
  });
  send(res, "plan", { tasks: planTasks, workflowId: workflow.id });
  for (const node of graph.nodes) {
    send(res, "agent", {
      id: node.key,
      taskKey: node.key,
      role: node.role,
      name: ROLE_CONFIGS[node.role].name,
      status:
        tasksByKey.get(node.key)?.status === "completed" ? "done" : "queued",
      sequence: node.sequence,
      dependsOn: [...node.dependsOn],
    });
  }

  try {
    throwIfAborted(signal);
    const executeTask = async (task) => {
      const roleConfig = ROLE_CONFIGS[task.role];
      if (!roleConfig)
        throw new Error(`Unsupported specialist role "${task.role}".`);
      const roleModel = roleModels[task.role];
      const roleMessageConfig = {
        ...config,
        model: roleModel,
        supportsVision: resolveModelVisionSupport({
          provider: config.provider,
          model: roleModel,
          policy: config.visionPolicy,
        }),
      };
      const taskController = new AbortController();
      const abortTask = () =>
        taskController.abort(task.signal?.reason || abortError());
      if (task.signal?.aborted) abortTask();
      else task.signal?.addEventListener("abort", abortTask, { once: true });
      const taskSignal = taskController.signal;
      const taskRuntime = {
        ...runtime,
        signal: taskSignal,
        runId: run.id,
        res,
      };
      const handoffs = task.dependencies.map((dependency) => ({
        producerRole: dependency.role,
        consumerRole: task.role,
        output: outputText(dependency.output),
        toolCallCount: safeCount(dependency.output?.toolCallCount),
      }));
      const messages = buildSpecialistMessages({
        role: task.role,
        prompt: [
          prompt,
          `Current DAG task: ${task.title}`,
          Object.keys(task.input || {}).length
            ? `Task input:\n${truncate(JSON.stringify(task.input), 24_000)}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
        attachments,
        history,
        memory,
        knowledge,
        settings,
        handoffs,
        config: roleMessageConfig,
      });
      const tools = repositoryToolDefinitions.filter((tool) =>
        roleConfig.tools.includes(tool.function.name),
      );
      let execution = null;
      let worker = null;
      const abortWorker = () => {
        if (worker) void worker.cancel(abortError());
      };
      taskSignal.addEventListener("abort", abortWorker, { once: true });

      try {
        worker = createWorker(task.role, taskRuntime, {
          execution: () => execution,
          onToken:
            task.key === streamTaskKey && task.role === "synthesizer"
              ? (text) => {
                  streamedFinalText += text;
                  if (
                    !send(res, "token", {
                      text,
                      taskKey: task.key,
                      runId: run.id,
                    })
                  ) {
                    throw abortError();
                  }
                }
              : null,
          nextToolSequence: () => {
            globalToolSequence += 1;
            return globalToolSequence;
          },
          model: roleModel,
          tools,
        });
        runtime.workerRegistry?.add(worker.child);
        await worker.ready;
        throwIfAborted(taskSignal);
        execution = workspaceStore.createSpecialistExecution(
          workspaceId,
          run.id,
          {
            role: task.role,
            sequence: task.sequence,
            pid: worker.child.pid,
            provider: config.provider,
            model: roleModel,
            input: specialistInputSummary(messages),
          },
        );
        onTask({
          ...task,
          status: "running",
          pid: worker.child.pid,
          model: roleModel,
          executionId: execution.id,
        });

        const result = await worker.run({
          type: "start",
          role: task.role,
          messages,
          toolNames: roleConfig.tools,
          model: {
            provider: config.provider,
            providerLabel: config.providerLabel,
            model: roleModel,
          },
          timeoutMs: clampModelTimeout(
            runtime.modelTimeoutMs || env.TANDEM_MODEL_TIMEOUT_MS,
            120_000,
          ),
          maxModelRounds: runtime.maxModelRounds,
          maxToolCalls: runtime.maxToolCalls,
        });
        if (!result.content.trim()) {
          throw new Error(
            `${roleConfig.name} returned an empty final response.`,
          );
        }
        workspaceStore.finishSpecialistExecution(
          workspaceId,
          run.id,
          execution.id,
          {
            status: "completed",
            output: truncate(result.content, MAX_SPECIALIST_OUTPUT_CHARS),
            toolCallCount: result.toolCallCount,
            usage: result.usage,
          },
        );
        runtime.onUsage?.(result.usage);
        onTask({
          ...task,
          status: "completed",
          pid: worker.child.pid,
          model: roleModel,
          executionId: execution.id,
          toolCallCount: result.toolCallCount,
        });
        return {
          text: truncate(result.content, MAX_SPECIALIST_OUTPUT_CHARS),
          role: task.role,
          title: task.title,
          finishReason: result.finishReason,
          toolCallCount: result.toolCallCount,
          usage: result.usage,
        };
      } catch (error) {
        if (execution) {
          workspaceStore.finishSpecialistExecution(
            workspaceId,
            run.id,
            execution.id,
            {
              status:
                taskSignal.aborted || isAbortError(error)
                  ? "cancelled"
                  : "failed",
              error: errorMessage(error),
            },
          );
        }
        onTask({
          ...task,
          status:
            taskSignal.aborted || isAbortError(error) ? "cancelled" : "failed",
          pid: worker?.child.pid || null,
          model: roleModel,
          executionId: execution?.id || null,
          error: errorMessage(error),
        });
        throw error;
      } finally {
        taskSignal.removeEventListener("abort", abortWorker);
        if (worker) {
          await worker.close().catch((error) => {
            logBestEffortFailure(
              runtime,
              "worker.dag.cleanup_failed",
              { workspaceId, runId: run.id, role: task.role },
              error,
            );
          });
          runtime.workerRegistry?.delete(worker.child);
        }
      }
    };

    workflowForRun = await runDurableTaskWorkflow({
      store: workspaceStore,
      workspaceId,
      workflowId: workflow.id,
      workerId: `local-dag-${process.pid}`,
      executeTask,
      signal,
      onEvent,
      onTask,
    });

    workflowForRun = workspaceStore.getAgentWorkflow(workspaceId, workflow.id);
    const finalText = selectTerminalOutput(workflowForRun, terminalKeys);
    if (workflowForRun.status === "completed") {
      if (streamTaskKey && streamedFinalText.trim() !== finalText.trim()) {
        const unstreamedText = streamedFinalText
          ? finalText.slice(streamedFinalText.length)
          : finalText;
        for (const chunk of chunkText(unstreamedText, 18)) {
          throwIfAborted(signal);
          send(res, "token", {
            text: chunk,
            taskKey: streamTaskKey,
            runId: run.id,
          });
        }
      }
      workspaceStore.finishAgentRun(workspaceId, run.id, {
        status: "completed",
        result: finalText,
        toolCallCount: totalTaskToolCalls(workflowForRun),
      });
      const executionReceipt = buildExecutionReceipt({
        workspaceStore,
        workspaceId,
        runId: run.id,
      });
      send(res, "done", {
        finishReason: "complete",
        status: "completed",
        runId: run.id,
        workflowId: workflow.id,
        eventSequence,
        toolCallCount: totalTaskToolCalls(workflowForRun),
        durationMs: Date.now() - startedAt,
        taskCount: workflowForRun.tasks.length,
        executionReceipt,
      });
      res.tandemSseLifecycle?.markOutcome("completed");
      res.end();
      return;
    }

    const failure =
      workflowForRun.error ||
      "The durable workflow did not reach a completed state.";
    workspaceStore.finishAgentRun(workspaceId, run.id, {
      status: workflowForRun.status === "cancelled" ? "cancelled" : "failed",
      result: finalText || null,
      error: failure,
      toolCallCount: totalTaskToolCalls(workflowForRun),
    });
    send(res, "done", {
      finishReason: workflowForRun.status,
      status: workflowForRun.status,
      runId: run.id,
      workflowId: workflow.id,
      eventSequence,
      error: failure,
      durationMs: Date.now() - startedAt,
    });
    res.tandemSseLifecycle?.markOutcome(
      workflowForRun.status === "cancelled" ? "cancelled" : "failed",
    );
    res.end();
  } catch (error) {
    const cancelled = Boolean(signal?.aborted) || isAbortError(error);
    workspaceStore.finishAgentRun(workspaceId, run.id, {
      status: cancelled ? "cancelled" : "failed",
      error: errorMessage(error),
    });
    throw cancelled ? abortError() : error;
  }
}

export function durableGraphLimits(env) {
  return {
    maxNodes: clampInteger(env.TANDEM_TASK_GRAPH_MAX_NODES, 1, 128, 32),
    maxDepth: clampInteger(env.TANDEM_TASK_GRAPH_MAX_DEPTH, 1, 32, 12),
    maxDependencies: clampInteger(
      env.TANDEM_TASK_GRAPH_MAX_DEPENDENCIES,
      1,
      32,
      12,
    ),
    maxConcurrency: clampInteger(
      env.TANDEM_TASK_GRAPH_MAX_CONCURRENCY,
      1,
      64,
      8,
    ),
    maxAttempts: clampInteger(env.TANDEM_TASK_GRAPH_MAX_ATTEMPTS, 1, 10, 5),
    maxRetryDelayMs: clampInteger(
      env.TANDEM_TASK_GRAPH_MAX_RETRY_DELAY_MS,
      0,
      300_000,
      60_000,
    ),
  };
}

export function selectTerminalOutput(workflow, terminalKeys) {
  const completed = workflow.tasks
    .filter(
      (task) =>
        task.status === "completed" &&
        terminalKeys.has(task.key) &&
        task.output &&
        typeof task.output.text === "string",
    )
    .sort((left, right) => left.sequence - right.sequence);
  const synthesizer = [...completed]
    .reverse()
    .find((task) => task.role === "synthesizer");
  if (synthesizer) return synthesizer.output.text;
  return completed.map((task) => task.output.text).join("\n\n");
}

export function totalTaskToolCalls(workflow) {
  return workflow.tasks.reduce(
    (total, task) => total + safeCount(task.output?.toolCallCount),
    0,
  );
}

export function outputText(output) {
  if (output && typeof output.text === "string") return output.text;
  return JSON.stringify(output ?? {});
}

export function taskStatusAttempt(task) {
  return task.attempt?.number ?? task.attemptCount ?? null;
}
