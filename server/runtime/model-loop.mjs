import { requestChatCompletion } from "../provider.mjs";
import { DEFAULT_MAX_MODEL_ROUNDS, DEFAULT_MAX_TOOL_CALLS } from "./shared.mjs";
import { executeRepositoryTool, serializeToolResult } from "./repository-tools.mjs";
import { createProviderDeadline, throwIfAborted } from "./planner.mjs";

/**
 * @param {TandemRunModelToolLoopOptions} options
 * @returns {Promise<{
 *   content: string;
 *   finishReason: string;
 *   toolCallCount: number;
 *   usage: TandemUsageSnapshot;
 * }>}
 */
export async function runModelToolLoop({
  config,
  messages,
  tools = [],
  stream = false,
  onToken = null,
  allowedToolNames: allowedToolNamesInput,
  signal,
  fetchImpl,
  requestCompletion = requestChatCompletion,
  timeoutMs,
  executeToolCall,
  initialSequence = 0,
  seenToolCallIds = new Set(),
  maxModelRounds = DEFAULT_MAX_MODEL_ROUNDS,
  maxToolCalls = DEFAULT_MAX_TOOL_CALLS,
  onUsage,
}) {
  const allowedToolNames = new Set(
    (Array.isArray(allowedToolNamesInput)
      ? allowedToolNamesInput
      : tools.map((tool) => tool?.function?.name)
    )
      .filter((name) => typeof name === "string" && name),
  );
  let totalToolCalls = Math.max(0, Number(initialSequence) || 0);
  let lastFinishReason = null;
  let lastContent = "";
  const usage = createUsageAccumulator(config);

  for (let round = 1; round <= maxModelRounds; round += 1) {
    throwIfAborted(signal);
    const deadline = createProviderDeadline(signal, timeoutMs);
    let response;
    try {
      response = await requestCompletion({
        config,
        messages,
        tools,
        signal: deadline.signal,
        fetchImpl,
        stream: Boolean(stream),
        onToken: stream ? onToken : null,
      });
    } catch (error) {
      if (deadline.timedOut()) {
        throw new Error(
          `${config.providerLabel} did not respond within ${deadline.timeoutMs} ms.`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      deadline.dispose();
    }

    throwIfAborted(signal);
    if (response.usage) {
      const roundUsage = accumulateUsage(usage, response.usage, config);
      onUsage?.(roundUsage);
    }
    const assistantMessage = response.message;
    lastContent =
      typeof assistantMessage.content === "string"
        ? assistantMessage.content
        : assistantMessage.content
            .map((part) =>
              part.type === "text" && typeof part.text === "string"
                ? part.text
                : "",
            )
            .join("");
    lastFinishReason = response.finishReason;
    const calls = assistantMessage.tool_calls || [];
    if (!calls.length) {
      return {
        content: lastContent,
        finishReason: lastFinishReason || "stop",
        toolCallCount: totalToolCalls,
        usage: finalizeUsage(usage),
      };
    }

    const validatedCalls = validateAssistantToolRound({
      calls,
      allowedToolNames,
      totalToolCalls,
      maxToolCalls,
      seenToolCallIds,
    });
    messages.push({
      role: "assistant",
      content: assistantMessage.content || "",
      tool_calls: calls.map((call) => ({
        id: call.id,
        type: "function",
        function: {
          name: call.function.name,
          arguments: call.function.arguments,
        },
      })),
    });

    for (const validated of validatedCalls) {
      throwIfAborted(signal);
      totalToolCalls += 1;
      seenToolCallIds.add(validated.call.id);
      const result = await executeToolCall({
        call: validated.call,
        argumentsText: validated.call.function.arguments,
        parsedArguments: validated.arguments,
        sequence: totalToolCalls,
        round,
      });
      messages.push({
        role: "tool",
        tool_call_id: validated.call.id,
        name: validated.call.function.name,
        content: serializeToolResult(result),
      });
    }
  }

  throw new Error(
    `The model exceeded the ${maxModelRounds}-round tool limit without producing a final answer.`,
  );
}

export function createUsageAccumulator(config) {
  return {
    provider: config?.provider || "unknown",
    model: config?.model || "unknown",
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostMicros: 0,
  };
}

export function accumulateUsage(usage, providerUsage, config) {
  const inputTokens = tokenCount(
    providerUsage.inputTokens ?? providerUsage.prompt_tokens,
  );
  const outputTokens = tokenCount(
    providerUsage.outputTokens ?? providerUsage.completion_tokens,
  );
  const totalTokens = tokenCount(
    providerUsage.totalTokens ?? providerUsage.total_tokens,
    inputTokens + outputTokens,
  );
  usage.inputTokens += inputTokens;
  usage.outputTokens += outputTokens;
  usage.totalTokens += totalTokens;
  const estimatedCostMicros = tokenCount(
    providerUsage.estimatedCostMicros ?? providerUsage.estimated_cost_micros,
  );
  usage.estimatedCostMicros += estimatedCostMicros;
  return {
    provider: usage.provider,
    model: usage.model,
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostMicros,
  };
}

export function finalizeUsage(usage) {
  return {
    provider: usage.provider,
    model: usage.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    estimatedCostMicros: usage.estimatedCostMicros,
  };
}

export function tokenCount(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(number));
}

/**
 * @param {{
 *   calls: TandemToolCall[];
 *   allowedToolNames: Set<string>;
 *   totalToolCalls?: number;
 *   maxToolCalls?: number;
 *   seenToolCallIds?: Set<string>;
 * }} input
 * @returns {Array<{ call: TandemToolCall; arguments: TandemJsonObject }>}
 */
export function validateAssistantToolRound({
  calls,
  allowedToolNames,
  totalToolCalls = 0,
  maxToolCalls = DEFAULT_MAX_TOOL_CALLS,
  seenToolCallIds = new Set(),
}) {
  if (!Array.isArray(calls) || calls.length === 0) {
    throw new Error("The assistant tool round is empty.");
  }
  if (totalToolCalls + calls.length > maxToolCalls) {
    throw new Error(
      `The agent requested more than ${maxToolCalls} tool calls in one run.`,
    );
  }

  const roundIds = new Set();
  return calls.map((call, index) => {
    const callId =
      typeof call?.id === "string" ? call.id.trim() : "";
    if (!callId) {
      throw new Error(`Tool call ${index + 1} is missing its identifier.`);
    }
    if (roundIds.has(callId) || seenToolCallIds.has(callId)) {
      throw new Error(`Duplicate tool call identifier: ${callId}`);
    }
    roundIds.add(callId);

    if (call?.type && call.type !== "function") {
      throw new Error(`Tool call ${callId} is not a function call.`);
    }
    const name =
      typeof call?.function?.name === "string"
        ? call.function.name.trim()
        : "";
    if (!name || !allowedToolNames.has(name)) {
      throw new Error(`Unknown tool requested by the model: ${name || "(missing)"}`);
    }
    const argumentsText =
      typeof call?.function?.arguments === "string"
        ? call.function.arguments
        : "";
    let parsedArguments;
    try {
      parsedArguments = JSON.parse(argumentsText);
    } catch {
      throw new Error(`Tool call ${name} returned malformed JSON arguments.`);
    }
    if (
      !parsedArguments ||
      typeof parsedArguments !== "object" ||
      Array.isArray(parsedArguments)
    ) {
      throw new Error(`Tool call ${name} arguments must be a JSON object.`);
    }

    return {
      call: {
        id: callId,
        type: "function",
        function: { name, arguments: argumentsText },
      },
      arguments: parsedArguments,
    };
  });
}

/**
 * @param {{
 *   call: TandemToolCall;
 *   parsedArguments: TandemJsonObject;
 *   sequence: number;
 *   workspaceStore: unknown;
 *   workspaceId: string;
 *   runId: string;
 *   repository: unknown;
 *   res: unknown;
 *   options: TandemJsonObject;
 * }} input
 * @returns {Promise<unknown>}
 */
export async function executeChatTool({
  call,
  parsedArguments,
  sequence,
  workspaceStore,
  workspaceId,
  runId,
  repository,
  res,
}) {
  return executeRepositoryTool({
    call,
    parsedArguments,
    sequence,
    workspaceStore,
    workspaceId,
    runId,
    repository,
    res,
  });
}

/**
 * @param {{
 *   call: TandemToolCall;
 *   parsedArguments: TandemJsonObject;
 *   sequence: number;
 *   hooks: TandemJsonObject;
 * }} input
 * @returns {Promise<unknown>}
 */
export async function executeWorkflowTool({
  call,
  parsedArguments,
  sequence,
  hooks,
}) {
  if (
    !hooks.workspaceStore ||
    !hooks.workspaceId ||
    !hooks.agentRunId ||
    !hooks.repository
  ) {
    throw new Error("The workflow runtime is missing its repository dependencies.");
  }
  return executeRepositoryTool({
    call,
    parsedArguments,
    sequence,
    workspaceStore: hooks.workspaceStore,
    workspaceId: hooks.workspaceId,
    runId: hooks.agentRunId,
    repository: hooks.repository,
    res: hooks.res,
  });
}
