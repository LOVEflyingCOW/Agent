/**
 * These ambient contracts describe values that cross process, provider,
 * repository, and SQLite boundaries. They are intentionally structural so
 * the CommonJS/ESM JavaScript runtime can share them without a build step.
 */

type TandemJsonObject = Record<string, unknown>;

type TandemProviderConfig = {
  mode: string;
  provider: string;
  providerLabel: string;
  model: string;
  baseUrl?: string | null;
  endpoint?: string | null;
  apiKey?: string;
  configured: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  configurationError?: string | null;
  [key: string]: unknown;
};

type TandemTextContentPart = {
  type: "text";
  text: string;
};

type TandemImageContentPart = {
  type: "image_url";
  image_url: {
    url: string;
  };
};

type TandemMessageContentPart =
  | TandemTextContentPart
  | TandemImageContentPart
  | (TandemJsonObject & { type: string });

type TandemToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

type TandemChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | TandemMessageContentPart[];
  name?: string;
  tool_call_id?: string;
  tool_calls?: TandemToolCall[];
};

type TandemToolDefinition = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: TandemJsonObject;
  };
};

type TandemProviderUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  estimatedCostMicros?: number;
  estimated_cost_micros?: number;
  [key: string]: unknown;
};

type TandemAttachmentInput = {
  id?: string;
  type?: string;
  name?: string;
  dataUrl?: string;
  content?: string;
  size?: number;
  source?: string;
  parsedText?: string;
  parse?: {
    kind?: string;
    detectedType?: string;
    status?: string;
    decodedBytes?: number;
    omitted?: boolean;
    truncated?: boolean;
    reason?: string;
    [key: string]: unknown;
  };
};

type TandemHistoryMessageInput = {
  role?: string;
  content?: unknown;
};

type TandemConversationMemoryInput = {
  sequence?: number;
  role?: "user" | "assistant";
  content?: string;
  kind?: "durable" | "relevant";
  score?: number;
};

type TandemUsageSnapshot = {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostMicros: number;
};

type TandemProviderResponse = {
  message: TandemChatMessage;
  finishReason: string | null;
  usage: TandemProviderUsage | null;
};

type TandemToolExecutionRequest = {
  call: TandemToolCall;
  argumentsText: string;
  parsedArguments: TandemJsonObject;
  sequence: number;
  round: number;
};

type TandemRequestCompletionOptions = {
  config: TandemProviderConfig;
  messages: TandemChatMessage[];
  tools?: TandemToolDefinition[];
  signal?: AbortSignal | null;
  stream?: boolean;
  onToken?: ((text: string) => void | Promise<void>) | null;
  fetchImpl?: typeof fetch;
  idempotencyKey?: string;
};

type TandemRequestCompletion = (
  options: TandemRequestCompletionOptions,
) => Promise<TandemProviderResponse>;

type TandemRunModelToolLoopOptions = TandemRequestCompletionOptions & {
  allowedToolNames?: string[] | null;
  requestCompletion?: TandemRequestCompletion;
  timeoutMs?: number | string | null;
  executeToolCall: (
    request: TandemToolExecutionRequest,
  ) => unknown | Promise<unknown>;
  initialSequence?: number;
  seenToolCallIds?: Set<string>;
  maxModelRounds?: number;
  maxToolCalls?: number;
  onUsage?: ((usage: TandemUsageSnapshot) => void) | null;
};

type TandemWorkerIpcMessage = {
  type: string;
  pid?: number;
  role?: unknown;
  messages?: unknown;
  toolNames?: unknown;
  model?: {
    provider?: unknown;
    providerLabel?: unknown;
    model?: unknown;
  } | null;
  timeoutMs?: unknown;
  maxModelRounds?: unknown;
  maxToolCalls?: unknown;
  requestId?: string;
  sequence?: number;
  response?: unknown;
  result?: unknown;
  usage?: TandemProviderUsage | null;
  error?: unknown;
  call?: TandemToolCall;
  parsedArguments?: TandemJsonObject;
  content?: unknown;
  finishReason?: unknown;
  toolCallCount?: unknown;
};

type TandemWorkflowEvent = {
  sequence: number;
  type: string;
  payload: TandemJsonObject;
  createdAt: string;
};

type TandemTaskAttempt = {
  id: string;
  leaseToken: string;
  number: number;
};

type TandemDurableTask = {
  id: string;
  key: string;
  role: string;
  title: string;
  sequence: number;
  status: string;
  timeoutMs: number;
  dependencies: TandemDurableTask[];
  input?: TandemJsonObject;
  attempt?: TandemTaskAttempt;
  attemptCount?: number;
  executionId?: string | null;
  pid?: number | null;
  model?: string | null;
  toolCallCount?: number;
  error?: string | null;
  output?: unknown;
};

type TandemDurableWorkflow = {
  id: string;
  status: string;
  maxConcurrency: number;
  tasks: TandemDurableTask[];
  progress: {
    completed: number;
    running: number;
    queued: number;
    failed: number;
    cancelled: number;
    total: number;
  };
};

type TandemTaskClaim = {
  task: TandemDurableTask;
  attempt: TandemTaskAttempt;
  event: TandemWorkflowEvent;
};

type TandemTaskMutation = {
  task: TandemDurableTask;
  attempt: TandemTaskAttempt & {
    workflowId: string;
    taskId: string;
    status: string;
    result?: unknown;
    error?: string | null;
    completedAt?: string | null;
  };
  event: TandemWorkflowEvent;
  replayed: boolean;
};

type TandemWorkflowMutation = {
  workflow: TandemDurableWorkflow;
  event: TandemWorkflowEvent;
};

type TandemDurableWorkflowStore = {
  getAgentWorkflow(
    workspaceId: string,
    workflowId: string,
  ): TandemDurableWorkflow | null;
  appendAgentWorkflowEvent(
    workspaceId: string,
    workflowId: string,
    event: { type: string; payload: unknown },
  ): TandemWorkflowEvent;
  cancelAgentWorkflow(
    workspaceId: string,
    workflowId: string,
    reason: string,
  ): unknown;
  heartbeatAgentTaskLease(
    workspaceId: string,
    workflowId: string,
    attemptId: string,
    leaseToken: string,
    options: { leaseSeconds: number },
  ): unknown;
  completeAgentTaskAttempt(
    workspaceId: string,
    workflowId: string,
    attemptId: string,
    leaseToken: string,
    result: { output: unknown },
  ): TandemTaskMutation;
  failAgentTaskAttempt(
    workspaceId: string,
    workflowId: string,
    attemptId: string,
    leaseToken: string,
    result: { error: string; cancelled: boolean },
  ): TandemTaskMutation;
  expireAgentTaskLeases(
    workspaceId: string,
    workflowId: string,
  ): Array<{ event: TandemWorkflowEvent }>;
  failBlockedAgentTasks(
    workspaceId: string,
    workflowId: string,
  ): Array<{ event: TandemWorkflowEvent }>;
  claimReadyAgentTask(
    workspaceId: string,
    workflowId: string,
    options: {
      workerId: string;
      leaseSeconds: number;
      roles: string[] | null;
    },
  ): TandemTaskClaim | null;
  finishAgentWorkflowWithEvent(
    workspaceId: string,
    workflowId: string,
    result: { status: string; error?: string },
  ): TandemWorkflowMutation;
  resumeAgentWorkflow(
    workspaceId: string,
    workflowId: string,
  ): TandemDurableWorkflow;
};

type TandemRunDurableTaskWorkflowOptions = {
  store: TandemDurableWorkflowStore;
  workspaceId: string;
  workflowId: string;
  workerId?: string;
  roles?: string[] | null;
  executeTask: (
    task: TandemDurableTask & { signal: AbortSignal },
  ) => unknown | Promise<unknown>;
  signal?: AbortSignal | null;
  maxConcurrency?: number | null;
  pollIntervalMs?: number | null;
  leaseSeconds?: number | null;
  onEvent?: ((event: TandemWorkflowEvent) => void) | null;
  onTask?: ((task: TandemDurableTask) => void) | null;
  wait?: (milliseconds: number) => Promise<void>;
};
