import { repositoryToolDefinitions } from "../runtime.mjs";
import {
  publicRuntimeMetadata,
  resolveModelVisionSupport,
} from "../provider.mjs";
import { buildExecutionReceipt } from "../execution-receipt.mjs";
import { hasChatAttachmentContent } from "../validation.mjs";
import { MAX_SPECIALIST_OUTPUT_CHARS, ROLE_CONFIGS, SPECIALIST_DAG } from "./shared.mjs";
import { createWorker } from "./workers.mjs";
import { buildSpecialistMessages } from "./protocol.mjs";
import { abortError, chunkText, clampModelTimeout, errorMessage, isAbortError, logBestEffortFailure, normalizeKnowledge, resolveRoleModel, send, specialistInputSummary, throwIfAborted, truncate } from "./support.mjs";

export async function multiAgentChatStream(body, res, runtime = {}) {
  const signal = runtime.signal;
  const env = runtime.env || process.env;
  const config = runtime.providerConfig;
  const workspaceStore = runtime.workspaceStore;
  const workspaceId = runtime.workspaceId;
  const repository = runtime.repository;
  const prompt = String(body?.message || "").trim();
  const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
  const history = Array.isArray(body?.history) ? body.history : [];
  const memory = Array.isArray(body?.memory) ? body.memory : [];
  const knowledge = normalizeKnowledge(body?.knowledge);
  const options = body?.options || {};
  const settings = body?.settings || {};

  if (!config?.configured || config.mode !== "live") {
    throw new Error(
      config?.configurationError ||
        "The live model provider is not configured.",
    );
  }
  if (!workspaceStore || !workspaceId || !repository) {
    throw new Error(
      "The multi-agent runtime is missing workspace dependencies.",
    );
  }
  if (!prompt && !hasChatAttachmentContent(attachments)) {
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
  // These values are scoped to the current HTTP request and are used by the
  // parent-side tool bridge when a child asks to execute a repository tool.
  runtime.runId = run.id;
  runtime.res = res;
  const planTasks = SPECIALIST_DAG.map((node) => ({
    id: node.id,
    title: node.title,
    owner: node.role,
    status: "queued",
  }));
  const handoffs = [];
  const specialistResults = new Map();
  const roleModels = Object.fromEntries(
    SPECIALIST_DAG.map((node) => [
      node.role,
      resolveRoleModel(node.role, runtime, env),
    ]),
  );
  let totalToolCalls = 0;
  let globalToolSequence = 0;
  let finalText = "";
  let synthesizerDidStream = false;
  let currentIndex = -1;
  let finished = false;
  let currentWorker = null;
  let currentExecution = null;

  runtime.onRunStarted?.(run);
  send(res, "meta", {
    ...publicRuntimeMetadata(config, {
      runId: run.id,
      requestId: runtime.requestId || null,
      health: "configured",
      orchestration: "process-isolated-dag",
      specialistCount: SPECIALIST_DAG.length,
      specialistModels: roleModels,
      plannerRunId: runtime.plannerRunId || null,
    }),
  });
  send(res, "plan", { tasks: planTasks });
  for (const node of SPECIALIST_DAG) {
    send(res, "agent", {
      id: node.role,
      role: node.role,
      name: ROLE_CONFIGS[node.role].name,
      status: "queued",
      sequence: SPECIALIST_DAG.indexOf(node) + 1,
    });
  }

  try {
    throwIfAborted(signal);

    for (let index = 0; index < SPECIALIST_DAG.length; index += 1) {
      currentIndex = index;
      const node = SPECIALIST_DAG[index];
      const role = node.role;
      const roleConfig = ROLE_CONFIGS[role];
      const roleModel = roleModels[role];
      const roleMessageConfig = {
        ...config,
        model: roleModel,
        supportsVision: resolveModelVisionSupport({
          provider: config.provider,
          model: roleModel,
          policy: config.visionPolicy,
        }),
      };
      const taskState = planTasks[index];
      throwIfAborted(signal);

      send(res, "task", { ...taskState, status: "working" });
      const messages = buildSpecialistMessages({
        role,
        prompt,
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
      currentExecution = null;
      const worker = createWorker(role, runtime, {
        execution: () => currentExecution,
        onToken:
          role === "synthesizer"
            ? (text) => {
                synthesizerDidStream = true;
                if (!send(res, "token", { text })) {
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
      currentWorker = worker;
      runtime.workerRegistry?.add(worker.child);
      const abortWorker = () => {
        void worker.cancel(abortError());
      };
      signal?.addEventListener("abort", abortWorker, { once: true });

      try {
        await worker.ready;
        throwIfAborted(signal);
        currentExecution = workspaceStore.createSpecialistExecution(
          workspaceId,
          run.id,
          {
            role,
            sequence: index + 1,
            pid: worker.child.pid,
            provider: config.provider,
            model: roleModel,
            input: specialistInputSummary(messages),
          },
        );
        send(res, "agent", {
          id: role,
          role,
          name: roleConfig.name,
          status: "working",
          sequence: index + 1,
          executionId: currentExecution.id,
          pid: worker.child.pid,
          model: roleModel,
          toolCallCount: 0,
        });

        const result = await worker.run({
          type: "start",
          role,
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

        totalToolCalls += result.toolCallCount;
        specialistResults.set(role, result);
        workspaceStore.finishSpecialistExecution(
          workspaceId,
          run.id,
          currentExecution.id,
          {
            status: "completed",
            output: truncate(result.content, MAX_SPECIALIST_OUTPUT_CHARS),
            toolCallCount: result.toolCallCount,
            usage: result.usage,
          },
        );
        send(res, "agent", {
          id: role,
          role,
          name: roleConfig.name,
          status: "done",
          sequence: index + 1,
          executionId: currentExecution.id,
          pid: worker.child.pid,
          model: roleModel,
          toolCallCount: result.toolCallCount,
        });
        send(res, "task", { ...taskState, status: "done" });
        runtime.onUsage?.(result.usage);

        if (index < SPECIALIST_DAG.length - 1) {
          const nextNode = SPECIALIST_DAG[index + 1];
          const handoff = workspaceStore.recordHandoff(workspaceId, run.id, {
            producerRole: role,
            consumerRole: nextNode.role,
            sequence: index + 1,
            payload: {
              task: node.title,
              output: truncate(result.content, 16_000),
              toolCallCount: result.toolCallCount,
              usage: result.usage,
            },
          });
          handoffs.push({
            producerRole: role,
            consumerRole: nextNode.role,
            output: result.content,
            toolCallCount: result.toolCallCount,
          });
          send(res, "handoff", {
            id: handoff.id,
            sequence: handoff.sequence,
            producerRole: role,
            consumerRole: nextNode.role,
            toolCallCount: result.toolCallCount,
            preview: truncate(result.content, 600),
          });
        } else {
          finalText = result.content;
        }
      } finally {
        signal?.removeEventListener("abort", abortWorker);
        currentWorker = null;
        await worker.close().catch((error) => {
          logBestEffortFailure(
            runtime,
            "worker.team.cleanup_failed",
            { workspaceId, runId: run.id, role },
            error,
          );
        });
        runtime.workerRegistry?.delete(worker.child);
      }
    }

    if (!finalText.trim()) {
      throw new Error("The synthesizer did not produce a final answer.");
    }
    if (!synthesizerDidStream) {
      for (const chunk of chunkText(finalText, 18)) {
        throwIfAborted(signal);
        send(res, "token", { text: chunk });
      }
    }

    workspaceStore.finishAgentRun(workspaceId, run.id, {
      status: "completed",
      result: finalText,
      toolCallCount: totalToolCalls,
    });
    const executionReceipt = buildExecutionReceipt({
      workspaceStore,
      workspaceId,
      runId: run.id,
    });
    finished = true;
    send(res, "done", {
      finishReason: "complete",
      status: "completed",
      runId: run.id,
      toolCallCount: totalToolCalls,
      durationMs: Date.now() - startedAt,
      specialistCount: SPECIALIST_DAG.length,
      executionReceipt,
    });
    res.tandemSseLifecycle?.markOutcome("completed");
    res.end();
  } catch (error) {
    const cancelled = Boolean(signal?.aborted) || isAbortError(error);
    const failureMessage = errorMessage(error);
    if (currentExecution) {
      workspaceStore.finishSpecialistExecution(
        workspaceId,
        run.id,
        currentExecution.id,
        {
          status: cancelled ? "cancelled" : "failed",
          error: failureMessage,
        },
      );
      send(res, "agent", {
        id: currentExecution.role,
        role: currentExecution.role,
        name: ROLE_CONFIGS[currentExecution.role].name,
        status: cancelled ? "cancelled" : "failed",
        sequence: currentExecution.sequence,
        executionId: currentExecution.id,
        pid: currentExecution.pid,
        toolCallCount: currentExecution.toolCallCount || 0,
        error: failureMessage,
      });
    }
    if (currentIndex >= 0) {
      send(res, "task", {
        ...planTasks[currentIndex],
        status: cancelled ? "cancelled" : "failed",
      });
      for (const task of planTasks.slice(currentIndex + 1)) {
        send(res, "task", { ...task, status: "cancelled" });
      }
    }
    if (!finished) {
      workspaceStore.finishAgentRun(workspaceId, run.id, {
        status: cancelled ? "cancelled" : "failed",
        result: finalText || null,
        error: failureMessage,
        toolCallCount: totalToolCalls,
      });
      finished = true;
    }
    if (currentWorker) {
      runtime.workerRegistry?.delete(currentWorker.child);
      await currentWorker
        .cancel(cancelled ? abortError() : error)
        .catch((cancelError) => {
          logBestEffortFailure(
            runtime,
            "worker.team.cancel_failed",
            {
              workspaceId,
              runId: run.id,
              role: currentExecution?.role || null,
            },
            cancelError,
          );
        });
      await currentWorker.close().catch((closeError) => {
        logBestEffortFailure(
          runtime,
          "worker.team.close_failed",
          {
            workspaceId,
            runId: run.id,
            role: currentExecution?.role || null,
          },
          closeError,
        );
      });
    }
    throw cancelled ? abortError() : error;
  } finally {
    if (currentWorker) {
      runtime.workerRegistry?.delete(currentWorker.child);
      await currentWorker.cancel(abortError()).catch((cancelError) => {
        logBestEffortFailure(
          runtime,
          "worker.team.final_cancel_failed",
          {
            workspaceId,
            runId: run.id,
            role: currentExecution?.role || null,
          },
          cancelError,
        );
      });
      await currentWorker.close().catch((closeError) => {
        logBestEffortFailure(
          runtime,
          "worker.team.final_close_failed",
          {
            workspaceId,
            runId: run.id,
            role: currentExecution?.role || null,
          },
          closeError,
        );
      });
    }
    runtime.onRunFinished?.(run.id);
  }
}
