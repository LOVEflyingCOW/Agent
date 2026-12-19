export type ViewId =
  | "workspace"
  | "workflows"
  | "agents"
  | "workers"
  | "projects"
  | "library";
export type AgentStatus =
  | "idle"
  | "queued"
  | "working"
  | "done"
  | "failed"
  | "cancelled";
export type TaskStatus =
  | "queued"
  | "working"
  | "done"
  | "failed"
  | "cancelled";
export type WorkflowStepStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";
export type WorkspaceRole = "owner" | "viewer";
export type TaskRole = "researcher" | "coder" | "reviewer" | "synthesizer";
export type ChatRunMode = "team" | "dag" | "solo";

export type TaskGraphNode = {
  key: string;
  role: TaskRole;
  title: string;
  dependsOn?: string[];
  depth?: number;
  sequence?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  input?: Record<string, unknown>;
};

export type TaskGraphEdge = {
  from: string;
  to: string;
};

export type TaskGraph = {
  key: string;
  name: string;
  version?: number;
  maxConcurrency: number;
  nodes: TaskGraphNode[];
  edges?: TaskGraphEdge[];
  depth?: number;
};

export type WorkflowEvent = {
  sequence: number;
  type: string;
  payload: unknown;
  createdAt?: string;
};

export type AgentWorkflowStatus =
  | "running"
  | "interrupted"
  | "completed"
  | "failed"
  | "cancelled";

export type AgentWorkflowTask = {
  id: string;
  workflowId: string;
  workspaceId: string;
  key: string;
  role: TaskRole;
  title: string;
  sequence: number;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "skipped";
  input: Record<string, unknown>;
  output: unknown;
  error: string | null;
  dependsOn: string[];
  maxAttempts: number;
  retryDelayMs: number;
  timeoutMs: number;
  availableAt: string;
  attemptCount: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

export type AgentWorkflowRecord = {
  id: string;
  workspaceId: string;
  agentRunId: string | null;
  key: string;
  name: string;
  version: number;
  status: AgentWorkflowStatus;
  graph: TaskGraph;
  checkpoint: unknown;
  maxConcurrency: number;
  error: string | null;
  createdAt: string;
  startedAt: string;
  completedAt: string | null;
  tasks: AgentWorkflowTask[];
  progress: {
    queued: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    total: number;
  };
};

export type AgentWorkflowEventPage = {
  workflowId: string;
  after: number;
  events: WorkflowEvent[];
};

export type AuthUser = {
  id: string;
  email: string;
  displayName: string;
};

export type AuthSession = {
  expiresAt: string;
  createdAt?: string | null;
};

export type WorkspaceSummary = {
  id: string;
  name: string;
  revision: number;
  role: WorkspaceRole;
  createdAt: string;
  updatedAt: string;
};

export type AuthSessionResponse = {
  user: AuthUser;
  session: AuthSession;
  workspaces: WorkspaceSummary[];
};

export type LoginInput = {
  email: string;
  password: string;
};

export type RegisterInput = LoginInput & {
  displayName: string;
};

export type WorkspaceMember = {
  workspaceId: string;
  userId: string;
  email: string;
  displayName: string;
  role: WorkspaceRole;
  createdAt: string;
};

export type WorkerCapabilities = {
  roles: TaskRole[];
  labels: string[];
  maxConcurrency: number;
  sandbox: "container" | "process-only";
};

export type Worker = {
  id: string;
  workspaceId: string;
  name: string;
  capabilities: WorkerCapabilities;
  status: "online" | "disabled";
  leaseSeconds: number;
  lastHeartbeatAt: string | null;
  createdAt: string;
  disabledAt: string | null;
};

export type WorkerSigningKey = {
  id: string;
  workspaceId: string;
  workerId: string;
  publicKeyPem: string;
  fingerprint: string;
  createdAt: string;
  revokedAt: string | null;
};

export type WorkerAttestation = {
  id: string;
  workspaceId: string;
  workerId: string;
  keyId: string;
  protocolVersion: string;
  claims: Record<string, unknown> | null;
  signature: string;
  runtime: string;
  serverVersion: string;
  sandbox: string;
  imageReference: string;
  imageId: string;
  issuedAt: string;
  expiresAt: string;
  verifiedAt: string;
  revokedAt: string | null;
};

export type ApiErrorPayload = {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
  requestId?: string;
};

export type RuntimeProvider = {
  provider?: string;
  providerLabel?: string;
  model?: string;
  baseUrl?: string | null;
  configured?: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  health?: string;
  configurationError?: string;
};

export type HealthResponse = {
  ok: boolean;
  status: string;
  mode: "demo" | "live";
  provider: RuntimeProvider;
  checks: {
    database: string;
    schema: string;
  };
  schema?: {
    version: number;
    migrationCount: number;
    current: boolean;
  };
  requestId?: string;
  timestamp?: string;
};

export type Agent = {
  id: string;
  name: string;
  role: string;
  description: string;
  color: string;
  status: AgentStatus;
  model: string;
  specialty: string[];
  executionId?: string | null;
  pid?: number | null;
  toolCallCount?: number;
  error?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
};

export type Task = {
  id: string;
  title: string;
  owner: string;
  status: TaskStatus;
  key?: string;
  role?: TaskRole;
  dependsOn?: string[];
  depth?: number;
  sequence?: number;
  attempt?: number | null;
};

export type AttachmentParse = {
  kind?: string;
  detectedType?: string;
  declaredType?: string;
  declaredTypeMismatch?: string;
  status?: string;
  decodedBytes?: number;
  truncated?: boolean;
  truncationReason?: string;
  originalCharacters?: number;
  omitted?: boolean;
  reason?: string;
  preview?: string;
  previewTruncated?: boolean;
  pageCount?: number;
  extractedPages?: number;
  archiveEntries?: number;
  sheets?: number;
  slides?: number;
  parseWarning?: string;
};

export type Attachment = {
  id: string;
  name: string;
  type: string;
  size: number;
  dataUrl?: string | null;
  parsedText?: string;
  parse?: AttachmentParse;
  kind?: string;
  detectedType?: string;
  status?: string;
  decodedBytes?: number;
  truncated?: boolean;
  omitted?: boolean;
  reason?: string;
  preview?: string;
  previewTruncated?: boolean;
};

export type ExecutionReceiptProposal = {
  proposalId: string;
  path: string;
  additions: number;
  deletions: number;
};

export type ExecutionReceipt = {
  version: 1;
  status: "proposal_ready" | "answer_only";
  filesChanged: number;
  proposalCount: number;
  proposals: ExecutionReceiptProposal[];
  summary: string;
};

export type Artifact = {
  title: string;
  path: string;
  additions: number;
  deletions: number;
  proposalId?: string;
  content?: string;
};

export type ToolActivity = {
  callId: string;
  sequence: number;
  name: string;
  status: "running" | "completed" | "failed" | "denied";
  executionId?: string | null;
  arguments?: unknown;
  result?: unknown;
  error?: string;
  durationMs?: number;
};

export type SpecialistExecution = {
  id: string;
  workspaceId?: string;
  runId?: string;
  role: string;
  sequence: number;
  status: "running" | "completed" | "failed" | "cancelled";
  pid: number | null;
  provider?: string;
  model?: string;
  input?: string | null;
  output?: string | null;
  error?: string | null;
  toolCallCount: number;
  usage?: unknown;
  startedAt: string;
  completedAt: string | null;
};

export type Handoff = {
  id: string;
  workspaceId?: string;
  runId?: string;
  producerRole: string;
  consumerRole: string;
  sequence: number;
  payload?: {
    task?: string;
    output?: string;
    toolCallCount?: number;
    usage?: unknown;
    [key: string]: unknown;
  };
  preview?: string;
  toolCallCount?: number;
  createdAt?: string;
};

export type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  attachments?: Attachment[];
  artifact?: Artifact;
  runId?: string;
  durationMs?: number;
  toolCallCount?: number;
  toolActivities?: ToolActivity[];
  executionId?: string | null;
  specialistExecutions?: SpecialistExecution[];
  handoffs?: Handoff[];
  pending?: boolean;
  cancelled?: boolean;
  failed?: boolean;
  taskGraph?: TaskGraph;
  workflowId?: string;
  workflowStatus?: AgentWorkflowStatus;
  workflowEventSequence?: number;
  workflowEvents?: WorkflowEvent[];
  executionReceipt?: ExecutionReceipt | null;
};

export type Conversation = {
  id: string;
  title: string;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  tasks: Task[];
  runOptions?: ChatRunOptions;
};

export type Workflow = {
  id: string;
  name: string;
  description: string;
  trigger: string;
  cadence: string;
  enabled: boolean;
  steps: string[];
  accent: string;
};

export type Project = {
  id: string;
  name: string;
  description: string;
  color: string;
  updatedAt: string;
  files: number;
  members: number;
  status: "active" | "paused";
};

export type LibraryItem = {
  id: string;
  name: string;
  type: "document" | "link" | "dataset" | "image";
  source: string;
  updatedAt: string;
  indexed: boolean;
  size: string;
  content?: string;
};

export type RuntimeMeta = {
  mode: "demo" | "live";
  provider?: string;
  providerLabel?: string;
  model: string;
  specialistModels?: Record<string, string>;
  baseUrl?: string | null;
  configured?: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  health?: string;
  configurationError?: string;
  requestId?: string | null;
  runId?: string | null;
  workflowId?: string | null;
  orchestration?: string;
  topology?: string;
  maxConcurrency?: number;
  taskCount?: number;
  resumed?: boolean;
  specialistCount?: number;
};

export type ChatRunOptions = {
  agentMode: ChatRunMode;
  contextMode: "workspace" | "knowledge";
  taskGraph?: TaskGraph;
};

export type WorkspaceSettings = {
  memory: boolean;
  citations: boolean;
  requireApproval: boolean;
  allowNetwork: boolean;
};

export type WorkspaceSnapshot = {
  schemaVersion: 1;
  conversations: Conversation[];
  activeConversationId: string;
  agents: Agent[];
  workflows: Workflow[];
  projects: Project[];
  library: LibraryItem[];
  settings: WorkspaceSettings;
};

export type WorkspaceRecord = {
  id: string;
  state: WorkspaceSnapshot;
  revision: number;
  createdAt?: string;
  updatedAt: string;
};

export type WorkspaceSyncState =
  | "loading"
  | "synced"
  | "saving"
  | "offline"
  | "conflict";

export type WorkflowRunRecord = {
  id: string;
  agentRunId: string | null;
  workflowId: string;
  workflowName: string;
  trigger: string;
  status: "running" | "completed" | "failed" | "cancelled";
  steps: Array<{
    index: number;
    label: string;
    status: WorkflowStepStatus;
  }>;
  result: string | null;
  startedAt: string;
  completedAt: string | null;
};

export type AgentRunRecord = {
  id: string;
  conversationId: string | null;
  mode: "live" | "demo";
  provider: string;
  model: string;
  status: "running" | "completed" | "failed" | "cancelled";
  input: string | null;
  result: string | null;
  error: string | null;
  toolCallCount: number;
  startedAt: string;
  completedAt: string | null;
  traces: ToolTraceRecord[];
  specialistExecutions: SpecialistExecution[];
  handoffs: Handoff[];
};

export type ToolTraceRecord = {
  executionId: string | null;
  callId: string;
  sequence: number;
  name: string;
  status: "running" | "completed" | "failed" | "denied";
  arguments: unknown;
  result: unknown | null;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
};

export type KnowledgeSearchResult = {
  itemId: string;
  name: string;
  chunkIndex: number;
  score: number;
  snippet: string;
  indexedAt: string;
};

export type RepositoryFile = {
  path: string;
  content: string;
  size: number;
  updatedAt: string;
};

export type RepositoryProposal = {
  id: string;
  workspaceId?: string;
  status?:
    | "pending"
    | "approved"
    | "applying"
    | "applied"
    | "rejected"
    | "expired"
    | "failed";
  createdAt: string;
  expiresAt?: string | null;
  approvedBy?: string | null;
  approvedAt?: string | null;
  appliedAt?: string | null;
  rejectedAt?: string | null;
  fileCount?: number;
  files: Array<{
    path: string;
    content?: string;
    baselineHash?: string;
    resultHash?: string;
    additions?: number;
    deletions?: number;
  }>;
};

export type RepositoryQuota = {
  maxFiles: number;
  maxBytes: number;
  fileCount: number;
  totalBytes: number;
  remainingFiles: number;
  remainingBytes: number;
  exceeded: boolean;
};

export type AuditEvent = {
  id: string;
  workspaceId: string;
  actorUserId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: unknown;
  requestId: string | null;
  createdAt: string;
};

export type UsageEvent = {
  id: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostMicros: number;
  createdAt: string;
};

export type UsageSummary = {
  eventCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostMicros: number;
};
