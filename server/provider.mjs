import { randomUUID } from "node:crypto";

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OPENAI_MODEL = "gpt-4.1-mini";
const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";
const DEFAULT_OLLAMA_MODEL = "qwen2.5-coder:3b";
const DEFAULT_COMPATIBLE_MODEL = "local-model";

export class ModelProviderError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ModelProviderError";
  }
}

export function resolveProviderConfig(env = process.env) {
  const explicitProvider = clean(env.TANDEM_MODEL_PROVIDER).toLowerCase();
  const legacyOpenAiKey = clean(env.OPENAI_API_KEY);
  const provider =
    explicitProvider ||
    (legacyOpenAiKey ? "openai" : "demo");

  if (provider === "demo" || provider === "offline" || provider === "none") {
    return {
      mode: "demo",
      provider: "demo",
      providerLabel: "Deterministic demo",
      model: "Tandem orchestrator",
      baseUrl: null,
      endpoint: null,
      apiKey: "",
      configured: false,
      supportsTools: false,
      supportsVision: false,
      visionPolicy: visionPolicy(env),
      configurationError: null,
    };
  }

  const isOllama = provider === "ollama";
  const isOpenAi = provider === "openai";
  const baseUrl =
    clean(env.TANDEM_MODEL_BASE_URL) ||
    (isOllama
      ? DEFAULT_OLLAMA_BASE_URL
      : isOpenAi
        ? DEFAULT_OPENAI_BASE_URL
        : "http://127.0.0.1:11434/v1");
  const apiKey =
    clean(env.TANDEM_MODEL_API_KEY) ||
    (isOpenAi ? legacyOpenAiKey : "");
  const model =
    clean(env.TANDEM_MODEL) ||
    (isOllama
      ? DEFAULT_OLLAMA_MODEL
      : isOpenAi
        ? clean(env.OPENAI_MODEL) || DEFAULT_OPENAI_MODEL
        : DEFAULT_COMPATIBLE_MODEL);

  let configurationError = null;
  let endpoint = null;
  try {
    endpoint = resolveChatCompletionsEndpoint(baseUrl);
  } catch (error) {
    configurationError =
      error instanceof Error ? error.message : "The model base URL is invalid.";
  }

  if (isOpenAi && !apiKey) {
    configurationError = "TANDEM_MODEL_API_KEY or OPENAI_API_KEY is required.";
  }

  return {
    mode: configurationError ? "demo" : "live",
    provider,
    providerLabel:
      provider === "ollama"
        ? "Ollama"
        : provider === "openai"
          ? "OpenAI"
          : "OpenAI-compatible",
    model,
    baseUrl: safeBaseUrl(baseUrl),
    endpoint,
    apiKey,
    configured: !configurationError,
    supportsTools: !configurationError,
    supportsVision:
      !configurationError && modelSupportsVision(model, env, provider),
    visionPolicy: visionPolicy(env),
    configurationError,
  };
}

export function publicRuntimeMetadata(config, extra = {}) {
  return {
    mode: config.mode,
    provider: config.provider,
    providerLabel: config.providerLabel,
    model: config.model,
    baseUrl: config.baseUrl,
    configured: config.configured,
    supportsTools: config.supportsTools,
    supportsVision: Boolean(config.supportsVision),
    health: config.configured ? "configured" : "unconfigured",
    ...(config.configurationError
      ? { configurationError: config.configurationError }
      : {}),
    ...extra,
  };
}

export async function probeProvider({
  config,
  fetchImpl = fetch,
  timeoutMs = 2_500,
}) {
  if (!config?.configured || !config.baseUrl) {
    return {
      status: "unconfigured",
      detail:
        config?.configurationError || "No live model provider is configured.",
      checkedAt: new Date().toISOString(),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), clampProbeTimeout(timeoutMs));
  try {
    const headers = { Accept: "application/json" };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    const response = await fetchImpl(`${config.baseUrl.replace(/\/$/, "")}/models`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await readResponseDetail(response);
      return {
        status: "unreachable",
        detail: `${config.providerLabel} returned HTTP ${response.status}: ${detail}`,
        checkedAt: new Date().toISOString(),
      };
    }
    return {
      status: "reachable",
      detail: `${config.providerLabel} answered its model-list endpoint.`,
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      status: "unreachable",
      detail:
        controller.signal.aborted
          ? `${config.providerLabel} did not answer within ${clampProbeTimeout(timeoutMs)} ms.`
          : error instanceof Error
            ? error.message
            : `${config.providerLabel} could not be reached.`,
      checkedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {TandemRequestCompletionOptions} options
 * @returns {Promise<TandemProviderResponse>}
 */
export async function requestChatCompletion({
  config,
  messages,
  tools,
  signal,
  stream = false,
  onToken = null,
  fetchImpl = fetch,
  idempotencyKey = "",
}) {
  try {
    return await requestChatCompletionInternal({
      config,
      messages,
      tools,
      signal,
      stream,
      onToken,
      fetchImpl,
      idempotencyKey,
    });
  } catch (error) {
    if (signal?.aborted || error instanceof ModelProviderError) {
      throw error;
    }
    throw new ModelProviderError(
      error instanceof Error && error.message
        ? error.message
        : "The model provider request failed.",
      { cause: error },
    );
  }
}

/**
 * @param {TandemRequestCompletionOptions} options
 * @returns {Promise<TandemProviderResponse>}
 */
async function requestChatCompletionInternal({
  config,
  messages,
  tools = [],
  signal,
  stream = false,
  onToken = null,
  fetchImpl = fetch,
  idempotencyKey = "",
}) {
  if (!config?.configured || !config.endpoint) {
    throw new ModelProviderError(
      config?.configurationError ||
        "No live model provider is configured.",
    );
  }

  const headers = {
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream, application/json" : "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  if (typeof idempotencyKey === "string" && idempotencyKey.trim()) {
    headers["Idempotency-Key"] = idempotencyKey.trim();
  }

  /** @type {TandemJsonObject & {
   *   model: string;
   *   messages: TandemChatMessage[];
   *   stream: boolean;
   *   tools?: TandemToolDefinition[];
   *   tool_choice?: string;
   * }} */
  const body = {
    model: config.model,
    messages,
    stream: Boolean(stream),
  };
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  let response;
  try {
    response = await fetchImpl(config.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ModelProviderError(
      `Could not reach ${config.providerLabel} at ${config.baseUrl}: ${
        error instanceof Error ? error.message : "network request failed"
      }`,
      { cause: error },
    );
  }

  if (!response.ok) {
    const detail = await readResponseDetail(response);
    throw new ModelProviderError(
      `${config.providerLabel} request failed (${response.status}): ${detail}`,
    );
  }

  if (stream && isEventStream(response)) {
    return parseChatCompletionStream({
      response,
      config,
      tools,
      onToken,
      signal,
    });
  }

  /** @type {TandemJsonObject} */
  let payload = {};
  try {
    payload = asObject(await response.json()) || {};
  } catch (error) {
    throw new ModelProviderError(
      `${config.providerLabel} returned a response that was not valid JSON.`,
      { cause: error },
    );
  }

  const choice = asObject(Array.isArray(payload.choices) ? payload.choices[0] : null);
  const message = asObject(choice?.message);
  if (!message) {
    throw new ModelProviderError(
      `${config.providerLabel} returned no assistant message.`,
    );
  }

  return {
    message: normalizeAssistantMessage(message, { config, tools }),
    finishReason:
      typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
    usage: asProviderUsage(payload.usage),
  };
}

/**
 * @param {{
 *   response: Response;
 *   config: TandemProviderConfig;
 *   tools?: TandemToolDefinition[];
 *   onToken?: ((text: string) => void | Promise<void>) | null;
 *   signal?: AbortSignal | null;
 * }} input
 * @returns {Promise<TandemProviderResponse>}
 */
async function parseChatCompletionStream({
  response,
  config,
  tools = [],
  onToken,
  signal,
}) {
  if (!response.body?.getReader) {
    throw new ModelProviderError(
      `${config.providerLabel} returned no streaming response body.`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  /** @type {{
   *   content: string;
   *   toolCalls: Map<number, TandemToolCall>;
   *   finishReason: string | null;
   *   usage: TandemProviderUsage | null;
   *   sawChoice: boolean;
   *   done: boolean;
   * }} */
  const streamState = {
    content: "",
    toolCalls: new Map(),
    finishReason: null,
    usage: null,
    sawChoice: false,
    done: false,
  };
  let lineBuffer = "";
  let dataLines = [];

  const dispatch = async () => {
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (data.trim() === "[DONE]") {
      streamState.done = true;
      return;
    }
    /** @type {TandemJsonObject} */
    let payload = {};
    try {
      payload = asObject(JSON.parse(data)) || {};
    } catch (error) {
      throw new Error(
        `${config.providerLabel} returned malformed streaming JSON.`,
        { cause: error },
      );
    }
    const providerError = asObject(payload.error);
    if (payload.error) {
      throw new Error(
        `${config.providerLabel} streaming request failed: ${String(
          providerError?.message || payload.error,
        ).slice(0, 800)}`,
      );
    }
    streamState.usage = asProviderUsage(payload.usage);
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const choice = asObject(choices[0]);
    if (!choice) return;
    streamState.sawChoice = true;
    if (typeof choice.finish_reason === "string") {
      streamState.finishReason = choice.finish_reason;
    }
    const delta =
      asObject(choice.delta) || asObject(choice.message) || {};
    const text = normalizeContent(delta.content);
    if (text) {
      streamState.content += text;
      if (typeof onToken === "function") await onToken(text);
    }
    const toolCalls = Array.isArray(delta.tool_calls)
      ? delta.tool_calls
      : Array.isArray(asObject(choice.message)?.tool_calls)
        ? /** @type {unknown[]} */ (asObject(choice.message)?.tool_calls)
        : [];
    for (let position = 0; position < toolCalls.length; position += 1) {
      mergeStreamToolCall(streamState.toolCalls, toolCalls[position], position);
    }
  };

  const processLine = async (line) => {
    const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (normalized === "") {
      await dispatch();
      return;
    }
    if (normalized.startsWith(":")) return;
    const separator = normalized.indexOf(":");
    const field = separator === -1 ? normalized : normalized.slice(0, separator);
    if (field !== "data") return;
    let value = separator === -1 ? "" : normalized.slice(separator + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
  };

  try {
    while (!streamState.done) {
      if (signal?.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (done) break;
      lineBuffer += decoder.decode(value, { stream: true });
      let newline = lineBuffer.indexOf("\n");
      while (newline !== -1) {
        const line = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        await processLine(line);
        if (streamState.done) break;
        newline = lineBuffer.indexOf("\n");
      }
    }
    if (!streamState.done) {
      lineBuffer += decoder.decode();
      if (lineBuffer) await processLine(lineBuffer);
      await dispatch();
    }
  } catch (error) {
    try {
      await reader.cancel(error);
    } catch {
      // The provider connection is already unusable.
    }
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (!streamState.sawChoice) {
    throw new Error(`${config.providerLabel} returned no streaming assistant message.`);
  }
  const message = normalizeAssistantMessage(
    {
      role: "assistant",
      content: streamState.content,
      tool_calls: [...streamState.toolCalls.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, call]) => call),
    },
    { config, tools },
  );
  return {
    message,
    finishReason: streamState.finishReason,
    usage: streamState.usage,
  };
}

/**
 * @param {Map<number, TandemToolCall>} toolCalls
 * @param {unknown} rawCall
 * @param {number} fallbackIndex
 */
function mergeStreamToolCall(toolCalls, rawCall, fallbackIndex) {
  const call = asObject(rawCall);
  if (!call) return;
  const index = Number.isInteger(call.index) ? Number(call.index) : fallbackIndex;
  const existing = toolCalls.get(index) || {
    id: "",
    type: "function",
    function: { name: "", arguments: "" },
  };
  const id = typeof call.id === "string" ? call.id : "";
  const name =
    typeof asObject(call.function)?.name === "string"
      ? String(asObject(call.function)?.name)
      : "";
  const argumentFragment =
    typeof asObject(call.function)?.arguments === "string"
      ? String(asObject(call.function)?.arguments)
      : asObject(call.function)?.arguments === undefined
        ? ""
        : JSON.stringify(asObject(call.function)?.arguments);
  existing.id = appendStreamFragment(existing.id, id);
  existing.function.name = appendStreamFragment(
    existing.function.name,
    name,
  );
  existing.function.arguments += argumentFragment;
  toolCalls.set(index, existing);
}

function appendStreamFragment(current, fragment) {
  if (!fragment) return current;
  if (!current || current === fragment || current.endsWith(fragment)) {
    return current || fragment;
  }
  return `${current}${fragment}`;
}

function isEventStream(response) {
  return String(response.headers?.get?.("content-type") || "")
    .toLowerCase()
    .includes("text/event-stream");
}

function abortError() {
  const error = new Error("The provider stream was cancelled.");
  error.name = "AbortError";
  return error;
}

/**
 * @param {TandemJsonObject} message
 * @param {{ config?: TandemProviderConfig; tools?: TandemToolDefinition[] }} [options]
 * @returns {TandemChatMessage}
 */
function normalizeAssistantMessage(message, { config, tools = [] } = {}) {
  /** @type {TandemToolCall[]} */
  const toolCalls = [];
  if (Array.isArray(message.tool_calls)) {
    for (const rawCall of message.tool_calls) {
      const call = asObject(rawCall);
      if (!call) continue;
      const fn = asObject(call.function);
      toolCalls.push({
        id: typeof call.id === "string" && call.id ? call.id : "",
        type: "function",
        function: {
          name: typeof fn?.name === "string" ? fn.name : "",
          arguments:
            typeof fn?.arguments === "string"
              ? fn.arguments
              : JSON.stringify(fn?.arguments || {}),
        },
      });
    }
  }
  const content = normalizeContent(message.content);

  if (toolCalls.length) {
    return {
      role: "assistant",
      content,
      tool_calls: toolCalls,
    };
  }

  const ollamaIntent =
    config?.provider === "ollama"
      ? parseOllamaToolIntent(content, tools)
      : null;
  if (ollamaIntent) {
    return {
      role: "assistant",
      content: "",
      tool_calls: [ollamaIntent],
    };
  }

  return {
    role: "assistant",
    content,
  };
}

/**
 * @param {string} content
 * @param {TandemToolDefinition[]} tools
 * @returns {TandemToolCall | null}
 */
function parseOllamaToolIntent(content, tools) {
  if (typeof content !== "string" || !content.trim()) return null;

  let intent;
  try {
    intent = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isPlainObject(intent)) return null;

  const keys = Object.keys(intent);
  if (
    !keys.length ||
    keys.some((key) => key !== "name" && key !== "arguments") ||
    typeof intent.name !== "string" ||
    !intent.name
  ) {
    return null;
  }

  const tool = tools.find(
    (candidate) => candidate?.function?.name === intent.name,
  );
  if (!tool) return null;

  const schema = asObject(tool.function.parameters);
  const required = Array.isArray(schema?.required)
    ? schema.required.filter((key) => typeof key === "string")
    : [];
  let args;
  if (Object.hasOwn(intent, "arguments")) {
    if (!isPlainObject(intent.arguments)) return null;
    args = intent.arguments;
  } else {
    if (required.length) return null;
    args = {};
  }

  const argumentKeys = Object.keys(args);
  /** @type {Set<string>} */
  const allowedKeys = new Set();
  const schemaProperties = asObject(schema?.properties);
  if (schemaProperties) {
    for (const key of Object.keys(schemaProperties)) {
      allowedKeys.add(key);
    }
  }
  if (
    schema?.additionalProperties === false &&
    argumentKeys.some((key) => !allowedKeys.has(key))
  ) {
    return null;
  }
  if (required.some((key) => !Object.hasOwn(args, key))) {
    return null;
  }

  return {
    id: `ollama-${randomUUID()}`,
    type: "function",
    function: {
      name: intent.name,
      arguments: JSON.stringify(args),
    },
  };
}

function isPlainObject(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null),
  );
}

/**
 * @param {unknown} content
 * @returns {string}
 */
function normalizeContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text" && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

async function readResponseDetail(response) {
  try {
    const raw = await response.text();
    if (!raw) return "No response detail.";
    try {
      const parsed = JSON.parse(raw);
      return String(
        parsed?.error?.message ||
          parsed?.message ||
          raw,
      ).slice(0, 800);
    } catch {
      return raw.slice(0, 800);
    }
  } catch {
    return "No response detail.";
  }
}

/**
 * @param {unknown} value
 * @returns {TandemJsonObject | null}
 */
function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {TandemJsonObject} */ (value)
    : null;
}

/**
 * @param {unknown} value
 * @returns {TandemProviderUsage | null}
 */
function asProviderUsage(value) {
  return asObject(value);
}

function resolveChatCompletionsEndpoint(baseUrl) {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("The model base URL must use http or https.");
  }
  parsed.hash = "";
  parsed.search = "";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/chat/completions")) {
    parsed.pathname = pathname;
  } else if (pathname.endsWith("/v1")) {
    parsed.pathname = `${pathname}/chat/completions`;
  } else {
    parsed.pathname = `${pathname}/v1/chat/completions`;
  }
  return parsed.toString();
}

function safeBaseUrl(value) {
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function visionPolicy(env = process.env) {
  return clean(env.TANDEM_MODEL_VISION);
}

export function resolveModelVisionSupport({
  provider = "",
  model = "",
  policy = "",
} = {}) {
  const configured = clean(policy).toLowerCase();
  if (configured === "true" || configured === "1" || configured === "on") {
    return true;
  }
  if (configured === "false" || configured === "0" || configured === "off") {
    return false;
  }
  const normalizedProvider = clean(provider).toLowerCase();
  const normalizedModel = clean(model).toLowerCase();
  if (!normalizedModel) return false;
  if (
    /(?:^|[-_:])(vl|vision|llava|pixtral|gemma3|minicpm-v|qvq|moondream)(?:$|[-_:])/i.test(
      normalizedModel,
    ) ||
    /(?:vl|vision)(?:$|[-_:])/i.test(normalizedModel)
  ) {
    return true;
  }
  if (
    normalizedProvider === "openai" &&
    /^(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|chatgpt-4o|o1|o3|o4)/i.test(normalizedModel)
  ) {
    return true;
  }
  if (/^claude-(?:3|4|3\.5|3\.7|sonnet-4|opus-4|haiku-4)/i.test(normalizedModel)) {
    return true;
  }
  if (/^gemini-(?:1\.5|2(?:\.|$))/i.test(normalizedModel)) {
    return true;
  }
  return false;
}

export function modelSupportsVision(model, env = process.env, provider = "") {
  return resolveModelVisionSupport({
    provider,
    model,
    policy: visionPolicy(env),
  });
}

function clampProbeTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 2_500;
  return Math.min(10_000, Math.max(100, Math.floor(parsed)));
}

