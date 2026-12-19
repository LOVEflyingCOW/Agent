import { publicRuntimeMetadata, resolveProviderConfig } from "../provider.mjs";
import { MAX_WORKFLOW_STEPS } from "./shared.mjs";
import { repositoryToolDefinitions, truncateText } from "./repository-tools.mjs";
import { buildLiveMessages, buildWorkflowMessages } from "./messages.mjs";
import { executeChatTool, executeWorkflowTool, runModelToolLoop } from "./model-loop.mjs";
import { WORKFLOWS, abortError, buildAnswer, buildPlan, chunkText, normalizeKnowledge, send, task, throwIfAborted } from "./planner.mjs";
import { buildExecutionReceipt } from "../execution-receipt.mjs";

/** @type {(ms: number, signal?: AbortSignal | null) => Promise<void>} */
export const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export async function demoChatStream(body, res, runtime = {}) {
  const signal = runtime.signal;
  const prompt = String(body?.message || "").trim();
  const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
  const knowledge = normalizeKnowledge(body?.knowledge);
  const options = body?.options || {};
  const settings = body?.settings || {};
  const plan = buildPlan(prompt, attachments, options);
  const workspaceStore = runtime.workspaceStore;
  const workspaceId = runtime.workspaceId;
  const canPersist = Boolean(workspaceStore && workspaceId);
  const run = canPersist
    ? workspaceStore.createAgentRun(workspaceId, {
        conversationId: body?.conversationId,
        mode: "demo",
        provider: "demo",
        model: "Tandem orchestrator",
        input: prompt.slice(0, 120_000),
      })
    : null;
  let finalText = "";
  let finished = false;

  if (run) runtime.onRunStarted?.(run);

  try {
    throwIfAborted(signal);
    send(res, "meta", {
      mode: "demo",
      provider: "demo",
      providerLabel: "Deterministic demo",
      model: "Tandem orchestrator",
      runId: run?.id || null,
      requestId: runtime.requestId || null,
    });
    await sleep(180, signal);
    send(res, "plan", { tasks: plan.tasks });

    const activeAgents =
      options.agentMode === "solo"
        ? ["coordinator", "coder"]
        : ["coordinator", "researcher", "coder", "reviewer"];
    for (let index = 0; index < activeAgents.length; index += 1) {
      await sleep(180, signal);
      throwIfAborted(signal);
      send(res, "agent", {
        id: activeAgents[index],
        status: index === 0 ? "working" : "queued",
      });
    }

    send(res, "agent", { id: "coordinator", status: "done" });
    if (activeAgents.includes("researcher")) {
      send(res, "agent", { id: "researcher", status: "working" });
    } else {
      send(res, "agent", { id: "coder", status: "working" });
    }
    await sleep(320, signal);

    finalText = buildAnswer(
      prompt,
      attachments,
      plan,
      options,
      settings,
      knowledge,
    );
    for (const chunk of chunkText(finalText, 10)) {
      throwIfAborted(signal);
      send(res, "token", { text: chunk });
      await sleep(12, signal);
    }

    for (const task of plan.tasks) {
      throwIfAborted(signal);
      send(res, "task", { id: task.id, status: "done" });
      await sleep(110, signal);
    }

    for (const id of activeAgents.filter((id) => id !== "coordinator")) {
      send(res, "agent", { id, status: "done" });
    }

    if (run) {
      workspaceStore.finishAgentRun(workspaceId, run.id, {
        status: "completed",
        result: finalText,
        toolCallCount: 0,
      });
      finished = true;
    }
    const executionReceipt = buildExecutionReceipt({
      workspaceStore,
      workspaceId,
      runId: run?.id || null,
    });
    send(res, "done", {
      finishReason: "complete",
      status: "completed",
      runId: run?.id || null,
      credits: 4,
      executionReceipt,
    });
    res.tandemSseLifecycle?.markOutcome("completed");
    res.end();
  } catch (error) {
    const cancelled = Boolean(signal?.aborted);
    if (run && !finished) {
      workspaceStore.finishAgentRun(workspaceId, run.id, {
        status: cancelled ? "cancelled" : "failed",
        result: finalText || null,
        error:
          error instanceof Error ? error.message : "The demo agent run failed.",
        toolCallCount: 0,
      });
      finished = true;
    }
    throw cancelled ? abortError() : error;
  } finally {
    if (run) runtime.onRunFinished?.(run.id);
  }
}

export async function liveChatStream(body, res, runtime = {}) {
  const env = runtime.env || process.env;
  const signal = runtime.signal;
  const prompt = String(body?.message || "").trim();
  const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
  const knowledge = normalizeKnowledge(body?.knowledge);
  const options = body?.options || {};
  const settings = body?.settings || {};
  const history = Array.isArray(body?.history) ? body.history : [];
  const memory = Array.isArray(body?.memory) ? body.memory : [];
  const config = runtime.providerConfig || resolveProviderConfig(env);
  const workspaceStore = runtime.workspaceStore;
  const workspaceId = runtime.workspaceId;
  const repository = runtime.repository;
  if (!config?.configured || config.mode !== "live") {
    throw new Error(
      config?.configurationError || "The live model provider is not configured.",
    );
  }
  if (!workspaceStore || !workspaceId || !repository) {
    throw new Error("The live runtime is missing its workspace dependencies.");
  }
  if (!prompt && !attachments.length) {
    throw new Error("A message or attachment is required for a live run.");
  }

  const startedAt = Date.now();
  const run = workspaceStore.createAgentRun(workspaceId, {
    conversationId: body?.conversationId,
    mode: "live",
    provider: config.provider,
    model: config.model,
    input: prompt.slice(0, 120_000),
  });
  const planTasks = [
    task("scope", "Scope the request and runtime limits", "coordinator", "working"),
    task(
      "inspect",
      "Inspect the repository and prepare reviewable proposals",
      "coordinator",
      "queued",
    ),
    task("answer", "Synthesize the verified result", "coordinator", "queued"),
  ];
  const tools =
    options.contextMode === "none" ? [] : repositoryToolDefinitions;
  let toolCallCount = 0;
  let finalText = "";
  let streamedToken = false;
  let finished = false;

  runtime.onRunStarted?.(run);
  send(res, "meta", {
    ...publicRuntimeMetadata(config, {
      runId: run.id,
      requestId: runtime.requestId || null,
      health: "configured",
      plannerRunId: runtime.plannerRunId || null,
    }),
  });
  send(res, "plan", { tasks: planTasks });
  send(res, "agent", { id: "coordinator", status: "working" });

  try {
    const messages = buildLiveMessages({
      prompt,
      attachments,
      history,
      memory,
      knowledge,
      options,
      settings,
      config,
    });
    send(res, "task", { ...planTasks[0], status: "done" });
    send(res, "task", { ...planTasks[1], status: "working" });
    const result = await runModelToolLoop({
      config,
      messages,
      tools,
      signal,
      fetchImpl: runtime.fetchImpl,
      timeoutMs: runtime.timeoutMs || env.TANDEM_MODEL_TIMEOUT_MS,
      onUsage: runtime.onUsage,
      stream: tools.length === 0,
      onToken:
        tools.length === 0
          ? (text) => {
              streamedToken = true;
              if (!send(res, "token", { text })) {
                throw abortError();
              }
            }
          : null,
      executeToolCall: ({ call, parsedArguments, sequence }) =>
        executeChatTool({
          call,
          parsedArguments,
          sequence,
          workspaceStore,
          workspaceId,
          runId: run.id,
          repository,
          res,
          options,
        }),
    });

    finalText = result.content;
    toolCallCount = result.toolCallCount;
    if (!finalText.trim()) {
      throw new Error(`${config.providerLabel} returned an empty final response.`);
    }

    send(res, "task", { ...planTasks[1], status: "done" });
    send(res, "task", { ...planTasks[2], status: "working" });
    if (!streamedToken) {
      for (const chunk of chunkText(finalText, 18)) {
        throwIfAborted(signal);
        send(res, "token", { text: chunk });
      }
    }
    send(res, "task", { ...planTasks[2], status: "done" });
    send(res, "agent", { id: "coordinator", status: "done" });

    workspaceStore.finishAgentRun(workspaceId, run.id, {
      status: "completed",
      result: finalText,
      toolCallCount,
    });
    finished = true;
    const executionReceipt = buildExecutionReceipt({
      workspaceStore,
      workspaceId,
      runId: run.id,
    });
    send(res, "done", {
      finishReason: result.finishReason || "complete",
      status: "completed",
      runId: run.id,
      toolCallCount,
      durationMs: Date.now() - startedAt,
      executionReceipt,
    });
    res.tandemSseLifecycle?.markOutcome("completed");
    res.end();
  } catch (error) {
    const cancelled = Boolean(signal?.aborted);
    if (!finished) {
      workspaceStore.finishAgentRun(workspaceId, run.id, {
        status: cancelled ? "cancelled" : "failed",
        result: finalText || null,
        error:
          error instanceof Error ? error.message : "The live agent run failed.",
        toolCallCount,
      });
      finished = true;
    }
    send(res, "agent", { id: "coordinator", status: "idle" });
    throw cancelled ? abortError() : error;
  } finally {
    runtime.onRunFinished?.(run.id);
  }
}

export async function workflowRunStream(id, body, res, hooks = {}) {
  const signal = hooks.signal;
  const submittedWorkflow = body?.workflow;
  const workflow =
    submittedWorkflow && Array.isArray(submittedWorkflow.steps) && submittedWorkflow.steps.length
      ? {
          name: String(submittedWorkflow.name || id),
          trigger: String(submittedWorkflow.trigger || "manual run"),
          steps: submittedWorkflow.steps
            .map((step) => String(step).trim())
            .filter(Boolean)
            .slice(0, MAX_WORKFLOW_STEPS),
        }
      : WORKFLOWS[id] || WORKFLOWS["weekly-insight"];
  const config = hooks.providerConfig || resolveProviderConfig(hooks.env || process.env);
  const mode = config.configured && config.mode === "live" ? "live" : "demo";
  const delayScale = Number.isFinite(hooks.stepDelayScale)
    ? Math.max(0, hooks.stepDelayScale)
    : 1;
  throwIfAborted(signal);
  send(res, "meta", {
    ...publicRuntimeMetadata(config, {
      mode,
      workflow: workflow.name,
      runId: hooks.runId || null,
      agentRunId: hooks.agentRunId || null,
      requestId: hooks.requestId || null,
      health: mode === "live" ? "configured" : "unconfigured",
    }),
    workflow: workflow.name,
    runId: hooks.runId || null,
    agentRunId: hooks.agentRunId || null,
    requestId: hooks.requestId || null,
  });

  if (mode === "demo") {
    for (let index = 0; index < workflow.steps.length; index += 1) {
      const step = workflow.steps[index];
      throwIfAborted(signal);
      send(res, "step", { index, status: "running", label: step });
      hooks.onStep?.({ index, status: "running", label: step });
      try {
        await sleep((500 + index * 180) * delayScale, signal);
      } catch (error) {
        hooks.onStep?.({ index, status: "cancelled", label: step });
        throw error;
      }
      throwIfAborted(signal);
      send(res, "step", { index, status: "done", label: step });
      hooks.onStep?.({ index, status: "done", label: step });
    }

    const result = {
      summary: `Demo run completed ${workflow.steps.length} scripted steps. No model inference or external delivery was executed.`,
      runtime: "demo",
    };
    hooks.onComplete?.({ status: "done", summary: result.summary });
    send(res, "result", result);
    send(res, "done", { finishReason: "complete", status: "done" });
    res.tandemSseLifecycle?.markOutcome("completed");
    res.end();
    return result;
  }

  const outputs = [];
  let toolCallCount = 0;
  const seenToolCallIds = new Set();
  for (let index = 0; index < workflow.steps.length; index += 1) {
    const step = workflow.steps[index];
    throwIfAborted(signal);
    send(res, "step", { index, status: "running", label: step });
    hooks.onStep?.({ index, status: "running", label: step });

    try {
      const messages = buildWorkflowMessages({
        workflow,
        trigger: body?.trigger || workflow.trigger,
        step,
        index,
        total: workflow.steps.length,
        outputs,
      });
      const result = await runModelToolLoop({
        config,
        messages,
        tools: hooks.repository ? repositoryToolDefinitions : [],
        signal,
        fetchImpl: hooks.fetchImpl,
        timeoutMs: hooks.timeoutMs,
        initialSequence: toolCallCount,
        seenToolCallIds,
        onUsage: hooks.onUsage,
        executeToolCall: ({ call, parsedArguments, sequence }) =>
          executeWorkflowTool({
            call,
            parsedArguments,
            sequence,
            hooks: { ...hooks, res },
          }),
      });
      toolCallCount = result.toolCallCount;
      const output = result.content.trim();
      if (!output) {
        throw new Error(`${config.providerLabel} returned an empty workflow step.`);
      }
      outputs.push({ label: step, output: output.slice(0, 12_000) });
      send(res, "step", {
        index,
        status: "done",
        label: step,
        output: output.slice(0, 2_000),
      });
      hooks.onStep?.({ index, status: "done", label: step });
    } catch (error) {
      const cancelled = Boolean(signal?.aborted);
      hooks.onStep?.({
        index,
        status: cancelled ? "cancelled" : "failed",
        label: step,
      });
      if (cancelled) throw abortError();
      throw new Error(
        `Workflow step ${index + 1} "${step}" failed: ${
          error instanceof Error ? error.message : "unknown provider error"
        }`,
        { cause: error },
      );
    }
  }

  const finalOutput = outputs.at(-1)?.output || "";
  const summary = truncateText(
    `Live ${config.providerLabel} run completed ${workflow.steps.length} model steps. Final output: ${finalOutput}`,
    1_900,
  );
  const result = {
    summary,
    runtime: "live",
    toolCallCount,
    outputs: outputs.map((output) => ({
      label: output.label,
      output: truncateText(output.output, 1_000),
    })),
  };
  hooks.onComplete?.({ status: "done", summary, toolCallCount });
  send(res, "result", result);
  send(res, "done", {
    finishReason: "complete",
    status: "done",
    toolCallCount,
  });
  res.tandemSseLifecycle?.markOutcome("completed");
  res.end();
  return result;
}
