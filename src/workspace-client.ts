import type {
  AgentWorkflowEventPage,
  AgentWorkflowRecord,
  AgentRunRecord,
  ApiErrorPayload,
  AuditEvent,
  AuthSessionResponse,
  HealthResponse,
  KnowledgeSearchResult,
  LoginInput,
  RegisterInput,
  RepositoryFile,
  RepositoryProposal,
  RepositoryQuota,
  RuntimeMeta,
  UsageEvent,
  UsageSummary,
  Worker,
  WorkerAttestation,
  WorkerSigningKey,
  WorkflowRunRecord,
  WorkspaceMember,
  WorkspaceRecord,
  WorkspaceSnapshot,
  WorkspaceSummary,
} from "./types";

type ApiRequestInit = Omit<RequestInit, "body"> & {
  body?: BodyInit | Record<string, unknown>;
  workspaceId?: string;
};

export const AUTH_EXPIRED_EVENT = "tandem:auth-expired";

export class ApiClientError extends Error {
  status: number;
  code: string;
  details?: unknown;
  requestId?: string;

  constructor(
    message: string,
    options: {
      status: number;
      code?: string;
      details?: unknown;
      requestId?: string;
    },
  ) {
    super(message);
    this.name = "ApiClientError";
    this.status = options.status;
    this.code = options.code || "request_failed";
    this.details = options.details;
    this.requestId = options.requestId;
  }
}

export type WorkspaceSaveResult =
  | { ok: true; record: WorkspaceRecord }
  | {
      ok: false;
      conflict: true;
      revision: number;
      message: string;
    };

export const authClient = {
  getSession() {
    return requestJson<AuthSessionResponse>("/api/auth/session");
  },
  login(input: LoginInput) {
    return requestJson<AuthSessionResponse>("/api/auth/login", {
      method: "POST",
      body: input,
    });
  },
  register(input: RegisterInput) {
    return requestJson<AuthSessionResponse>("/api/auth/register", {
      method: "POST",
      body: input,
    });
  },
  logout() {
    return requestJson<{ loggedOut: boolean }>("/api/auth/logout", {
      method: "POST",
    });
  },
  listWorkspaces() {
    return requestJson<{ workspaces: WorkspaceSummary[] }>("/api/workspaces");
  },
  createWorkspace(name: string, state: WorkspaceSnapshot) {
    return requestJson<WorkspaceRecord>("/api/workspaces", {
      method: "POST",
      body: { name, state },
    });
  },
};

export async function fetchRuntimeMeta(): Promise<RuntimeMeta> {
  const health = await requestJson<HealthResponse>("/api/health");
  return runtimeMetaFromHealth(health);
}

export function runtimeMetaFromHealth(health: HealthResponse): RuntimeMeta {
  return {
    mode: health.mode,
    provider: health.provider.provider,
    providerLabel: health.provider.providerLabel,
    model: health.provider.model || "Tandem orchestrator",
    baseUrl: health.provider.baseUrl,
    configured: health.provider.configured,
    supportsTools: health.provider.supportsTools,
    supportsVision: health.provider.supportsVision,
    health: health.provider.health,
    configurationError: health.provider.configurationError,
    requestId: health.requestId,
  };
}

export function createWorkspaceClient(workspaceId: string) {
  const request = <T>(path: string, init: ApiRequestInit = {}) =>
    requestJson<T>(path, { ...init, workspaceId });

  const fetchResponse = (path: string, init: ApiRequestInit = {}) =>
    requestResponse(path, { ...init, workspaceId });

  return {
    async loadSnapshot(): Promise<WorkspaceRecord | null> {
      try {
        return await request<WorkspaceRecord>("/api/workspace");
      } catch (error) {
        if (error instanceof ApiClientError && error.status === 404) return null;
        throw error;
      }
    },

    async saveSnapshot(
      state: WorkspaceSnapshot,
      revision: number,
    ): Promise<WorkspaceSaveResult> {
      try {
        const record = await request<WorkspaceRecord>("/api/workspace", {
          method: "PUT",
          body: { state, revision },
        });
        return { ok: true, record };
      } catch (error) {
        if (
          error instanceof ApiClientError &&
          error.status === 409 &&
          error.details &&
          typeof error.details === "object"
        ) {
          const details = error.details as { revision?: unknown };
          return {
            ok: false,
            conflict: true,
            revision:
              typeof details.revision === "number"
                ? details.revision
                : revision,
            message: error.message,
          };
        }
        throw error;
      }
    },

    async deleteSnapshot() {
      return request<{ deleted: boolean }>("/api/workspace", {
        method: "DELETE",
      });
    },

    async fetchWorkflowRuns(workflowId: string) {
      const payload = await request<{ runs: WorkflowRunRecord[] }>(
        `/api/workflows/${encodeURIComponent(workflowId)}/runs`,
      );
      return payload.runs.map(normalizeWorkflowRunRecord);
    },

    async fetchAllWorkflowRuns(limit = 50) {
      const params = new URLSearchParams({
        limit: String(Math.max(1, Math.min(100, limit))),
      });
      const payload = await request<{ runs: WorkflowRunRecord[] }>(
        `/api/workflow-runs?${params}`,
      );
      return payload.runs.map(normalizeWorkflowRunRecord);
    },

    fetchAgentRun(runId: string) {
      return request<AgentRunRecord>(
        `/api/agent-runs/${encodeURIComponent(runId)}`,
      );
    },

    cancelAgentRun(runId: string) {
      return request<{
        cancellationRequested: boolean;
        runId: string;
      }>(
        `/api/agents/runs/${encodeURIComponent(runId)}/cancel`,
        { method: "POST" },
      );
    },

    fetchAgentWorkflow(workflowId: string) {
      return request<AgentWorkflowRecord>(
        `/api/agent-workflows/${encodeURIComponent(workflowId)}`,
      );
    },

    fetchAgentWorkflowEvents(workflowId: string, after = 0, limit = 500) {
      const params = new URLSearchParams({
        after: String(Math.max(0, after)),
        limit: String(Math.max(1, Math.min(2_000, limit))),
      });
      return request<AgentWorkflowEventPage>(
        `/api/agent-workflows/${encodeURIComponent(workflowId)}/events?${params}`,
      );
    },

    resumeAgentWorkflow(
      workflowId: string,
      input: { after?: number; agentRunId?: string } = {},
    ) {
      return fetchResponse(
        `/api/agent-workflows/${encodeURIComponent(workflowId)}/resume`,
        {
          method: "POST",
          body: input,
        },
      );
    },

    cancelAgentWorkflow(workflowId: string, reason = "Workflow cancelled.") {
      return request<{ workflow: AgentWorkflowRecord }>(
        `/api/agent-workflows/${encodeURIComponent(workflowId)}/cancel`,
        {
          method: "POST",
          body: { reason },
        },
      );
    },

    ingestKnowledge(input: {
      itemId: string;
      name: string;
      content: string;
    }) {
      return request<{ itemId: string; chunks: number; indexedAt: string }>(
        "/api/knowledge",
        { method: "POST", body: input },
      );
    },

    async searchKnowledge(query: string) {
      const params = new URLSearchParams({ q: query, limit: "6" });
      const payload = await request<{ results: KnowledgeSearchResult[] }>(
        `/api/knowledge/search?${params}`,
      );
      return payload.results.map((result) => ({
        itemId: result.itemId,
        name: result.name,
        chunkIndex: result.chunkIndex,
        score: result.score,
        snippet: result.snippet,
        indexedAt: result.indexedAt,
      }));
    },

    removeKnowledge(itemId: string) {
      return request<{ deleted: boolean }>(
        `/api/knowledge/${encodeURIComponent(itemId)}`,
        { method: "DELETE" },
      );
    },

    readRepositoryFile(filePath: string) {
      const params = new URLSearchParams({ path: filePath });
      return request<RepositoryFile>(`/api/repository/file?${params}`);
    },

    createRepositoryProposal(
      files: Array<{
        path: string;
        content: string;
        expectedHash?: string;
      }>,
    ) {
      return request<RepositoryProposal>("/api/repository/proposals", {
        method: "POST",
        body: { files },
      });
    },

    getRepositoryProposal(proposalId: string) {
      return request<RepositoryProposal>(
        `/api/repository/proposals/${encodeURIComponent(proposalId)}`,
      );
    },

    async listRepositoryProposals() {
      const payload = await request<{ proposals: RepositoryProposal[] }>(
        "/api/repository/proposals",
      );
      return payload.proposals;
    },

    getRepositoryQuota() {
      return request<RepositoryQuota>("/api/repository/quota");
    },

    applyRepositoryProposal(proposalId: string) {
      return request<{
        id: string;
        appliedAt: string;
        files: Array<{ path: string; additions: number; deletions: number }>;
      }>(
        `/api/repository/proposals/${encodeURIComponent(proposalId)}/apply`,
        { method: "POST", body: { approved: true } },
      );
    },

    rejectRepositoryProposal(proposalId: string) {
      return request<RepositoryProposal>(
        `/api/repository/proposals/${encodeURIComponent(proposalId)}/reject`,
        { method: "POST" },
      );
    },

    async listMembers() {
      const payload = await request<{ members: WorkspaceMember[] }>(
        "/api/workspace/members",
      );
      return payload.members;
    },

    addMember(email: string, role: "owner" | "viewer") {
      return request<{ member: WorkspaceMember }>("/api/workspace/members", {
        method: "POST",
        body: { email, role },
      });
    },

    removeMember(userId: string) {
      return request<{ removed: boolean }>(
        `/api/workspace/members/${encodeURIComponent(userId)}`,
        { method: "DELETE" },
      );
    },

    async listAuditEvents(limit = 50) {
      const params = new URLSearchParams({ limit: String(limit) });
      const payload = await request<{ events: AuditEvent[] }>(
        `/api/audit-events?${params}`,
      );
      return payload.events;
    },

    async getUsage(limit = 25) {
      const params = new URLSearchParams({ limit: String(limit) });
      return request<{ summary: UsageSummary; events: UsageEvent[] }>(
        `/api/usage?${params}`,
      );
    },

    async listWorkers() {
      const payload = await request<{ workers: Worker[] }>("/api/workers");
      return payload.workers;
    },

    async listWorkerSigningKeys(workerId: string) {
      const payload = await request<{ signingKeys: WorkerSigningKey[] }>(
        `/api/workers/${encodeURIComponent(workerId)}/signing-keys`,
      );
      return payload.signingKeys;
    },

    async getWorkerAttestation(workerId: string) {
      const payload = await request<{
        attestation: WorkerAttestation | null;
      }>(`/api/workers/${encodeURIComponent(workerId)}/attestation`);
      return payload.attestation;
    },

    revokeWorkerSigningKey(workerId: string, keyId: string) {
      return request<{ revoked: true }>(
        `/api/workers/${encodeURIComponent(workerId)}/signing-keys/${encodeURIComponent(keyId)}`,
        { method: "DELETE" },
      );
    },

    disableWorker(workerId: string) {
      return request<{ disabled: true }>(
        `/api/workers/${encodeURIComponent(workerId)}`,
        { method: "DELETE" },
      );
    },

    fetchResponse,
  };
}

export type WorkspaceClient = ReturnType<typeof createWorkspaceClient>;

export function isWorkspaceSnapshot(value: unknown): value is WorkspaceSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WorkspaceSnapshot>;
  return (
    candidate.schemaVersion === 1 &&
    Array.isArray(candidate.conversations) &&
    typeof candidate.activeConversationId === "string" &&
    Array.isArray(candidate.agents) &&
    Array.isArray(candidate.workflows) &&
    Array.isArray(candidate.projects) &&
    Array.isArray(candidate.library) &&
    Boolean(candidate.settings && typeof candidate.settings === "object")
  );
}

function normalizeWorkflowRunRecord(
  record: WorkflowRunRecord,
): WorkflowRunRecord {
  return {
    ...record,
    steps: record.steps.map((step) => ({
      ...step,
      status:
        (step.status as string) === "done" ? "completed" : step.status,
    })),
  };
}

async function requestJson<T>(
  path: string,
  init: ApiRequestInit = {},
): Promise<T> {
  const response = await requestResponse(path, init);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

async function requestResponse(
  path: string,
  init: ApiRequestInit = {},
) {
  const headers = new Headers(init.headers);
  const method = (init.method || "GET").toUpperCase();
  const isMutation = !["GET", "HEAD", "OPTIONS"].includes(method);
  headers.set("Accept", "application/json");

  if (init.body !== undefined && !(init.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }
  if (init.workspaceId) {
    headers.set("X-Workspace-Id", init.workspaceId);
  }
  if (isMutation) {
    const csrfToken = readCookie("tandem_csrf");
    if (csrfToken) headers.set("X-CSRF-Token", csrfToken);
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: "include",
    body:
      typeof init.body === "string" || init.body === undefined
        ? init.body
        : init.body instanceof FormData
          ? init.body
          : JSON.stringify(init.body),
  });

  if (!response.ok) {
    let payload: ApiErrorPayload = {};
    try {
      payload = (await response.json()) as ApiErrorPayload;
    } catch {
      // Non-JSON failures still receive a useful status-based fallback.
    }
    const error = new ApiClientError(
      payload.error?.message || `Request failed with ${response.status}.`,
      {
        status: response.status,
        code: payload.error?.code,
        details: payload.error?.details,
        requestId:
          payload.requestId || response.headers.get("X-Request-Id") || undefined,
      },
    );
    if (response.status === 401 && shouldSignalSessionExpiry(path)) {
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    }
    throw error;
  }

  return response;
}

function shouldSignalSessionExpiry(path: string) {
  const pathname = path.split("?")[0];
  return ![
    "/api/auth/session",
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/logout",
  ].includes(pathname);
}

function readCookie(name: string) {
  const prefix = `${encodeURIComponent(name)}=`;
  const value = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return value ? decodeURIComponent(value.slice(prefix.length)) : "";
}
