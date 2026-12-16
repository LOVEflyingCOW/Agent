import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Sidebar } from "./Sidebar";
import { Toast } from "./Toast";
import type { SettingsTab } from "./SettingsModal";
import type { WorkflowRun } from "./WorkflowsView";
import {
  defaultSettings,
  initialAgents,
  initialConversations,
  initialWorkflows,
  libraryItems as seedLibrary,
  projects as seedProjects,
} from "../data";
import {
  clockNow,
  readIndexableFile,
  reportClientFailure,
  streamSse,
} from "../lib";
import {
  appendWorkflowEvent,
  applyTaskUpdate,
  initialTasksFromGraph,
  latestWorkflowSequence,
  mergePlanTasks,
  normalizeAgentStatus,
  normalizeTaskStatus,
} from "../task-graph";
import {
  markWorkspaceDirty,
  markWorkspaceSynced,
  persistWorkspaceSnapshot,
  readWorkspaceSyncMetadata,
  resetWorkspaceStorage,
  usePersistentState,
} from "../storage";
import {
  createWorkspaceClient,
  fetchRuntimeMeta,
  isWorkspaceSnapshot,
  type WorkspaceClient,
  type WorkspaceSaveResult,
} from "../workspace-client";
import type {
  Agent,
  AgentWorkflowStatus,
  AgentWorkflowRecord,
  Artifact,
  Attachment,
  AuthUser,
  ChatRunOptions,
  Conversation,
  Handoff,
  LibraryItem,
  KnowledgeSearchResult,
  Message,
  Project,
  RuntimeMeta,
  SpecialistExecution,
  Task,
  TaskStatus,
  ToolActivity,
  ViewId,
  WorkflowEvent,
  Workflow,
  WorkflowStepStatus,
  WorkspaceSummary,
  WorkspaceSnapshot,
  WorkspaceSettings,
  WorkspaceSyncState,
} from "../types";

const AgentsView = lazy(() =>
  import("./AgentsView").then((module) => ({ default: module.AgentsView })),
);
const CodeDrawer = lazy(() =>
  import("./CodeDrawer").then((module) => ({ default: module.CodeDrawer })),
);
const CommandPalette = lazy(() =>
  import("./CommandPalette").then((module) => ({
    default: module.CommandPalette,
  })),
);
const LibraryView = lazy(() =>
  import("./LibraryView").then((module) => ({ default: module.LibraryView })),
);
const ProjectsView = lazy(() =>
  import("./ProjectsView").then((module) => ({ default: module.ProjectsView })),
);
const SettingsModal = lazy(() =>
  import("./SettingsModal").then((module) => ({
    default: module.SettingsModal,
  })),
);
const WorkflowsView = lazy(() =>
  import("./WorkflowsView").then((module) => ({
    default: module.WorkflowsView,
  })),
);
const WorkersView = lazy(() =>
  import("./WorkersView").then((module) => ({ default: module.WorkersView })),
);
const WorkspaceView = lazy(() =>
  import("./WorkspaceView").then((module) => ({
    default: module.WorkspaceView,
  })),
);

type WorkspaceAppProps = {
  user: AuthUser;
  workspace: WorkspaceSummary;
  workspaces: WorkspaceSummary[];
  onSelectWorkspace: (workspaceId: string) => void;
  onCreateWorkspace: () => void;
  onLogout: () => void;
};

const defaultRunOptions: ChatRunOptions = {
  agentMode: "team",
  contextMode: "workspace",
};
const RUNTIME_AGENT_IDS = new Set([
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
]);

type ActiveChatRun = {
  controller: AbortController;
  conversationId: string;
  assistantMessageId: string;
  generation: number;
  serverRunId?: string;
  workflowId?: string;
};

const seedKnowledgeById = new Map(
  seedLibrary
    .filter((item) => item.indexed && item.content)
    .map((item) => [item.id, item.content as string]),
);

function createQueuedTasks(): Task[] {
  return [
    {
      id: "scope",
      title: "Scope the objective",
      owner: "coordinator",
      status: "queued",
    },
    {
      id: "research",
      title: "Gather relevant context",
      owner: "researcher",
      status: "queued",
    },
    {
      id: "execute",
      title: "Execute the chosen approach",
      owner: "coder",
      status: "queued",
    },
    {
      id: "review",
      title: "Review the result",
      owner: "reviewer",
      status: "queued",
    },
    {
      id: "synthesize",
      title: "Synthesize the verified result",
      owner: "synthesizer",
      status: "queued",
    },
  ];
}

function mergeRuntimeAgents(current: Agent[]): Agent[] {
  return initialAgents.map((required) => {
    const existing = current.find((agent) => agent.id === required.id);
    if (!existing) return required;
    return {
      ...required,
      status: existing.status,
      model: existing.model || required.model,
      executionId: existing.executionId,
      pid: existing.pid,
      toolCallCount: existing.toolCallCount,
      error: existing.error,
      startedAt: existing.startedAt,
      completedAt: existing.completedAt,
    };
  });
}

function settleAgentStatuses(
  current: Agent[],
  outcome: "done" | "failed" | "cancelled",
): Agent[] {
  if (outcome === "done") return current;
  return current.map((agent) => {
    if (agent.status === "working") return { ...agent, status: outcome };
    if (agent.status === "queued") {
      return { ...agent, status: "cancelled" as const };
    }
    return agent;
  });
}

function createConversation(projectId: string): Conversation {
  const now = clockNow();
  return {
    id: crypto.randomUUID(),
    title: "New task",
    projectId,
    createdAt: now,
    updatedAt: now,
    messages: [],
    tasks: createQueuedTasks(),
    runOptions: defaultRunOptions,
  };
}

function titleFromPrompt(prompt: string) {
  const title = prompt.replace(/\s+/g, " ").trim();
  if (title.length <= 48) return title;
  return `${title.slice(0, 45).trim()}...`;
}

function normalizeWorkflowStepStatus(
  value: unknown,
): WorkflowStepStatus | null {
  if (value === "done") return "completed";
  if (
    value === "queued" ||
    value === "running" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
  ) {
    return value;
  }
  return null;
}

function taskFromWorkflowTask(
  task: AgentWorkflowRecord["tasks"][number],
): Task {
  const status =
    task.status === "running"
      ? "working"
      : task.status === "completed"
        ? "done"
        : task.status === "queued"
          ? "queued"
          : task.status === "skipped"
            ? "failed"
            : task.status;
  return {
    id: task.key,
    key: task.key,
    title: task.title,
    owner: task.role,
    role: task.role,
    status,
    dependsOn: task.dependsOn,
    sequence: task.sequence,
    attempt: task.attemptCount || null,
  };
}

function agentStatusFromWorkflowTask(
  status: AgentWorkflowRecord["tasks"][number]["status"],
): Agent["status"] {
  if (status === "running") return "working";
  if (status === "completed") return "done";
  if (status === "failed" || status === "cancelled") return status;
  return "queued";
}

function mergeWorkflowTaskStatuses(
  current: Agent[],
  workflow: AgentWorkflowRecord,
): Agent[] {
  const tasksByRole = new Map<
    AgentWorkflowRecord["tasks"][number]["role"],
    AgentWorkflowRecord["tasks"]
  >();
  for (const task of workflow.tasks) {
    tasksByRole.set(task.role, [...(tasksByRole.get(task.role) || []), task]);
  }

  return mergeRuntimeAgents(current).map((agent) => {
    const tasks = tasksByRole.get(
      agent.id as AgentWorkflowRecord["tasks"][number]["role"],
    );
    if (!tasks?.length) return agent;
    const primary =
      tasks.find((task) => task.status === "running") ||
      tasks.find((task) => task.status === "failed") ||
      tasks.find((task) => task.status === "queued") ||
      tasks.find((task) => task.status === "cancelled") ||
      tasks[tasks.length - 1];
    return {
      ...agent,
      status: agentStatusFromWorkflowTask(primary.status),
      error: tasks.find((task) => task.error)?.error || null,
      startedAt:
        tasks
          .map((task) => task.startedAt)
          .filter((value): value is string => Boolean(value))
          .sort()[0] || null,
      completedAt:
        tasks
          .map((task) => task.completedAt)
          .filter((value): value is string => Boolean(value))
          .sort()
          .at(-1) || null,
    };
  });
}

function workflowEventFromSse(
  data: Record<string, unknown>,
): WorkflowEvent | null {
  const sequence = Number(data.sequence);
  if (!Number.isFinite(sequence) || sequence <= 0) return null;
  return {
    sequence,
    type: typeof data.type === "string" ? data.type : "workflow.event",
    payload: data.payload ?? null,
    createdAt:
      typeof data.createdAt === "string"
        ? data.createdAt
        : new Date().toISOString(),
  };
}

function workflowStatusFromTaskStatus(status: TaskStatus): AgentWorkflowStatus {
  if (status === "done") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "failed") return "failed";
  if (status === "working") return "running";
  return "interrupted";
}

function withSeedKnowledge(library: LibraryItem[]) {
  let changed = false;
  const next = library.map((item) => {
    const content = seedKnowledgeById.get(item.id);
    if (!content || item.content === content) return item;
    changed = true;
    return { ...item, content };
  });
  return changed ? next : library;
}

async function refreshSeedKnowledgeIndex(
  library: LibraryItem[],
  workspaceClient: WorkspaceClient,
) {
  const candidates = library.filter((item) => seedKnowledgeById.has(item.id));
  const results = await Promise.all(
    candidates.map(async (item) => {
      try {
        await workspaceClient.ingestKnowledge({
          itemId: item.id,
          name: item.name,
          content: seedKnowledgeById.get(item.id) as string,
        });
        return [item.id, true] as const;
      } catch (error) {
        reportClientFailure(
          "workspace.seed_knowledge_index_failed",
          { itemId: item.id },
          error,
        );
        return [item.id, false] as const;
      }
    }),
  );
  return new Map(results);
}

export function WorkspaceApp({
  user,
  workspace,
  workspaces,
  onSelectWorkspace,
  onCreateWorkspace,
  onLogout,
}: WorkspaceAppProps) {
  const canMutate = workspace.role === "owner";
  const storageScope = useMemo(
    () => ({ userId: user.id, workspaceId: workspace.id }),
    [user.id, workspace.id],
  );
  const workspaceClient = useMemo(
    () => createWorkspaceClient(workspace.id),
    [workspace.id],
  );
  const [activeView, setActiveView] = useState<ViewId>("workspace");
  const [conversations, setConversations] = usePersistentState<Conversation[]>(
    storageScope,
    "conversations",
    initialConversations,
    { readOnly: !canMutate },
  );
  const [activeConversationId, setActiveConversationId] = usePersistentState(
    storageScope,
    "active-conversation",
    initialConversations[0].id,
    { readOnly: !canMutate },
  );
  const [agents, setAgents] = usePersistentState<Agent[]>(
    storageScope,
    "agents",
    initialAgents,
    { readOnly: !canMutate },
  );
  const [workflows, setWorkflows] = usePersistentState<Workflow[]>(
    storageScope,
    "workflows",
    initialWorkflows,
    { readOnly: !canMutate },
  );
  const [projects, setProjects] = usePersistentState<Project[]>(
    storageScope,
    "projects",
    seedProjects,
    { readOnly: !canMutate },
  );
  const [library, setLibrary] = usePersistentState<LibraryItem[]>(
    storageScope,
    "library",
    seedLibrary,
    { readOnly: !canMutate },
  );
  const [settings, setSettings] = usePersistentState<WorkspaceSettings>(
    storageScope,
    "settings",
    defaultSettings,
    { readOnly: !canMutate },
  );
  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [running, setRunning] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(() => window.innerWidth > 1120);
  const [commandOpen, setCommandOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [reviewArtifact, setReviewArtifact] = useState<Artifact | null>(null);
  const [workflowRun, setWorkflowRun] = useState<WorkflowRun>();
  const [resumingWorkflowId, setResumingWorkflowId] = useState<string | null>(
    null,
  );
  const [toast, setToast] = useState("");
  const [runtime, setRuntime] = useState<RuntimeMeta>({
    mode: "demo",
    model: "Tandem orchestrator",
  });
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [workspaceSync, setWorkspaceSync] =
    useState<WorkspaceSyncState>("loading");
  const activeChatRunRef = useRef<ActiveChatRun | null>(null);
  const chatGenerationRef = useRef(0);
  const resumingWorkflowIdRef = useRef<string | null>(null);
  const reconciledWorkflowIdsRef = useRef(new Set<string>());
  const workflowControllerRef = useRef<AbortController | null>(null);
  const workflowGenerationRef = useRef(0);
  const workspaceRevisionRef = useRef(0);
  const lastSavedSnapshotRef = useRef("");
  const workspaceSnapshotRef = useRef<WorkspaceSnapshot | null>(null);
  const pendingSnapshotRef = useRef<WorkspaceSnapshot | null>(null);
  const saveInFlightRef = useRef(false);

  useEffect(() => {
    const desktopTeamLayout = window.matchMedia("(min-width: 1121px)");
    const closeCompactTeamPanel = (event: MediaQueryListEvent) => {
      if (!event.matches) setTeamOpen(false);
    };
    desktopTeamLayout.addEventListener("change", closeCompactTeamPanel);
    return () => {
      desktopTeamLayout.removeEventListener("change", closeCompactTeamPanel);
    };
  }, []);

  const activeConversation =
    conversations.find(
      (conversation) => conversation.id === activeConversationId,
    ) || conversations[0];
  const currentProjectId =
    activeConversation?.projectId || projects[0]?.id || "atlas";
  const activeProject = projects.find(
    (project) => project.id === currentProjectId,
  );
  const indexedSources = library.filter((item) => item.indexed).length;
  const workspaceSnapshot = useMemo<WorkspaceSnapshot>(
    () => ({
      schemaVersion: 1,
      conversations,
      activeConversationId: activeConversation?.id || "",
      agents,
      workflows,
      projects,
      library,
      settings,
    }),
    [
      activeConversation?.id,
      agents,
      conversations,
      library,
      projects,
      settings,
      workflows,
    ],
  );
  const initialWorkspaceSnapshotRef = useRef(workspaceSnapshot);

  useEffect(() => {
    workspaceSnapshotRef.current = workspaceSnapshot;
  }, [workspaceSnapshot]);

  const notify = useCallback((message: string) => setToast(message), []);

  const uploadKnowledgeFiles = async (
    files: File[],
  ): Promise<LibraryItem[]> => {
    if (!canMutate) {
      notify("Viewer access is read-only.");
      return [];
    }
    const created: LibraryItem[] = [];
    for (const file of files) {
      const content = await readIndexableFile(file);
      if (!content) continue;

      const id = crypto.randomUUID();
      const lower = file.name.toLowerCase();
      const item: LibraryItem = {
        id,
        name: file.name,
        type:
          lower.endsWith(".csv") || lower.endsWith(".json")
            ? "dataset"
            : "document",
        source: "Uploaded in this workspace",
        updatedAt: "Just now",
        indexed: false,
        size:
          file.size < 1024
            ? `${file.size} B`
            : `${Math.max(1, Math.round(file.size / 1024))} KB`,
      };

      await workspaceClient.ingestKnowledge({
        itemId: id,
        name: file.name,
        content,
      });
      const indexedItem = { ...item, indexed: true };
      setLibrary((current) => [indexedItem, ...current]);
      created.push(indexedItem);
    }
    return created;
  };

  const removeKnowledgeItem = async (itemId: string) => {
    if (!canMutate) {
      notify("Viewer access is read-only.");
      return;
    }
    await workspaceClient.removeKnowledge(itemId);
    setLibrary((current) => current.filter((item) => item.id !== itemId));
  };

  const openSettings = (tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  const updateConversation = (
    conversationId: string,
    update: (conversation: Conversation) => Conversation,
  ) => {
    setConversations((current) => {
      let changed = false;
      const next = current.map((conversation) => {
        if (conversation.id !== conversationId) return conversation;
        const updated = update(conversation);
        if (updated === conversation) return conversation;
        changed = true;
        return { ...updated, updatedAt: "Active now" };
      });
      return changed ? next : current;
    });
  };

  useEffect(() => {
    fetchRuntimeMeta()
      .then((data) => setRuntime(data))
      .catch((error) => {
        reportClientFailure("workspace.runtime_meta_fallback", {}, error);
        setRuntime({ mode: "demo", model: "Tandem orchestrator" });
      });
  }, []);

  useEffect(() => {
    let disposed = false;

    const applySnapshot = (snapshot: WorkspaceSnapshot) => {
      if (disposed) return;
      setConversations(snapshot.conversations);
      setActiveConversationId(
        snapshot.conversations.some(
          (conversation) => conversation.id === snapshot.activeConversationId,
        )
          ? snapshot.activeConversationId
          : snapshot.conversations[0]?.id || "",
      );
      setAgents(snapshot.agents);
      setWorkflows(snapshot.workflows);
      setProjects(snapshot.projects);
      setLibrary(snapshot.library);
      setSettings({ ...defaultSettings, ...snapshot.settings });
    };

    const syncSeedSearchStatus = async (items: LibraryItem[]) => {
      const indexed = await refreshSeedKnowledgeIndex(items, workspaceClient);
      if (disposed || !indexed.size) return;
      setLibrary((current) =>
        current.map((item) => {
          const status = indexed.get(item.id);
          const content = seedKnowledgeById.get(item.id);
          if (status === undefined || !content) return item;
          if (item.indexed === status && item.content === content) return item;
          return { ...item, content, indexed: status };
        }),
      );
    };

    const hydrate = async () => {
      try {
        const initialSnapshot = initialWorkspaceSnapshotRef.current;
        const localLibrary = withSeedKnowledge(initialSnapshot.library);
        const localSnapshot =
          localLibrary === initialSnapshot.library
            ? initialSnapshot
            : { ...initialSnapshot, library: localLibrary };
        const existing = await workspaceClient.loadSnapshot();

        if (!canMutate) {
          if (existing && isWorkspaceSnapshot(existing.state)) {
            applySnapshot(existing.state);
            workspaceRevisionRef.current = existing.revision;
            lastSavedSnapshotRef.current = JSON.stringify(existing.state);
            setWorkspaceSync("synced");
          } else {
            applySnapshot(localSnapshot);
            setWorkspaceSync("offline");
          }
          return;
        }

        const localSync = readWorkspaceSyncMetadata(storageScope);
        if (existing && isWorkspaceSnapshot(existing.state)) {
          if (localSync?.dirty) {
            const recovered = await workspaceClient.saveSnapshot(
              localSnapshot,
              existing.revision,
            );
            if (recovered.ok) {
              workspaceRevisionRef.current = recovered.record.revision;
              lastSavedSnapshotRef.current = JSON.stringify(localSnapshot);
              markWorkspaceSynced(storageScope, recovered.record);
              await syncSeedSearchStatus(localSnapshot.library);
              setWorkspaceSync("synced");
              return;
            }
          }

          applySnapshot(existing.state);
          await syncSeedSearchStatus(existing.state.library);
          workspaceRevisionRef.current = existing.revision;
          lastSavedSnapshotRef.current = JSON.stringify(existing.state);
          markWorkspaceSynced(storageScope, existing);
          setWorkspaceSync(localSync?.dirty ? "conflict" : "synced");
          if (localSync?.dirty) {
          setToast(
              "A newer workspace was found on the server. Local demo data was refreshed.",
            );
          }
          return;
        }

        const created = await workspaceClient.saveSnapshot(localSnapshot, 0);
        if (disposed) return;
        if (created.ok) {
          workspaceRevisionRef.current = created.record.revision;
          lastSavedSnapshotRef.current = JSON.stringify(localSnapshot);
          markWorkspaceSynced(storageScope, created.record);
          await syncSeedSearchStatus(localSnapshot.library);
          setWorkspaceSync("synced");
          return;
        }

        const current = await workspaceClient.loadSnapshot();
        if (current && isWorkspaceSnapshot(current.state)) {
          applySnapshot(current.state);
          await syncSeedSearchStatus(current.state.library);
          workspaceRevisionRef.current = current.revision;
          lastSavedSnapshotRef.current = JSON.stringify(current.state);
          markWorkspaceSynced(storageScope, current);
          setWorkspaceSync("synced");
        }
      } catch (error) {
        reportClientFailure("workspace.hydrate_failed", {}, error);
        if (!disposed) setWorkspaceSync("offline");
      } finally {
        if (!disposed) setWorkspaceReady(true);
      }
    };

    void hydrate();
    return () => {
      disposed = true;
    };
  }, [
    canMutate,
    setActiveConversationId,
    setAgents,
    setConversations,
    setLibrary,
    setProjects,
    setSettings,
    setWorkflows,
    storageScope,
    workspaceClient,
  ]);

  useEffect(() => {
    if (!workspaceReady || !canMutate) return;
    const persistBeforePageHide = () => {
      const snapshot = workspaceSnapshotRef.current;
      if (!snapshot) return;
      persistWorkspaceSnapshot(storageScope, snapshot);
      if (JSON.stringify(snapshot) !== lastSavedSnapshotRef.current) {
        markWorkspaceDirty(storageScope);
      }
    };
    window.addEventListener("pagehide", persistBeforePageHide);
    return () => {
      window.removeEventListener("pagehide", persistBeforePageHide);
    };
  }, [canMutate, storageScope, workspaceReady]);

  const flushWorkspaceSave = useCallback(async () => {
    if (!canMutate) return;
    if (saveInFlightRef.current) return;
    saveInFlightRef.current = true;

    while (pendingSnapshotRef.current) {
      const snapshot = pendingSnapshotRef.current;
      pendingSnapshotRef.current = null;
      const serialized = JSON.stringify(snapshot);
      if (serialized === lastSavedSnapshotRef.current) continue;

      setWorkspaceSync("saving");
      try {
        const result: WorkspaceSaveResult = await workspaceClient.saveSnapshot(
          snapshot,
          workspaceRevisionRef.current,
        );
        if (result.ok) {
          workspaceRevisionRef.current = result.record.revision;
          lastSavedSnapshotRef.current = serialized;
          markWorkspaceSynced(storageScope, result.record);
          setWorkspaceSync("synced");
          continue;
        }

        workspaceRevisionRef.current = result.revision;
        setWorkspaceSync("conflict");
        notify(
          "Workspace changed in another session. Reload before continuing.",
        );
        pendingSnapshotRef.current = null;
        break;
      } catch (error) {
        reportClientFailure("workspace.save_failed", {}, error);
        markWorkspaceDirty(storageScope);
        setWorkspaceSync("offline");
        notify(
          "Server sync is unavailable. Changes remain cached in this browser.",
        );
        pendingSnapshotRef.current = snapshot;
        break;
      }
    }

    saveInFlightRef.current = false;
  }, [canMutate, notify, storageScope, workspaceClient]);

  useEffect(() => {
    if (!workspaceReady || !canMutate) return;
    const serialized = JSON.stringify(workspaceSnapshot);
    if (serialized === lastSavedSnapshotRef.current) return;
    markWorkspaceDirty(storageScope);

    const timeout = window.setTimeout(() => {
      pendingSnapshotRef.current = workspaceSnapshot;
      void flushWorkspaceSave();
    }, 420);

    return () => window.clearTimeout(timeout);
  }, [
    canMutate,
    flushWorkspaceSave,
    storageScope,
    workspaceReady,
    workspaceSnapshot,
  ]);

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(""), 3200);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  useEffect(() => {
    setAgents((current) => mergeRuntimeAgents(current));
  }, [canMutate, setAgents]);

  useEffect(() => {
    if (!canMutate) return;
    setConversations((current) => {
      let changed = false;
      const next = current.map((conversation) => {
        let messagesChanged = false;
        const normalizedMessages = conversation.messages.map((message) => {
          if (!message.pending) return message;
          messagesChanged = true;
          return {
            ...message,
            pending: false,
            content:
              message.content ||
              "This run was interrupted when the workspace reloaded. Send a follow-up to continue.",
          };
        });
        if (!messagesChanged) return conversation;
        changed = true;
        return { ...conversation, messages: normalizedMessages };
      });
      return changed ? next : current;
    });
  }, [canMutate, setConversations]);

  useEffect(() => {
    if (!workspaceReady || !canMutate) return;
    const targets = conversations.flatMap((conversation) =>
      conversation.messages
        .filter(
          (message) =>
            message.workflowId &&
            !reconciledWorkflowIdsRef.current.has(message.workflowId),
        )
        .map((message) => ({
          conversationId: conversation.id,
          messageId: message.id,
          workflowId: message.workflowId as string,
          after: message.workflowEventSequence || 0,
          currentEvents: message.workflowEvents || [],
        })),
    );
    if (!targets.length) return;

    for (const target of targets) {
      reconciledWorkflowIdsRef.current.add(target.workflowId);
      void Promise.all([
        workspaceClient.fetchAgentWorkflow(target.workflowId),
        workspaceClient
          .fetchAgentWorkflowEvents(target.workflowId, target.after, 2_000)
          .catch((error) => {
            reportClientFailure(
              "workspace.workflow_event_replay_failed",
              {
                workflowId: target.workflowId,
                after: target.after,
              },
              error,
            );
            return null;
          }),
      ])
        .then(([workflow, eventPage]) => {
          let workflowEvents = target.currentEvents;
          for (const event of eventPage?.events || []) {
            workflowEvents = appendWorkflowEvent(workflowEvents, event, 2_000);
          }
          const workflowSequence = Math.max(
            target.after,
            latestWorkflowSequence(workflowEvents),
          );
          setConversations((current) =>
            current.map((conversation) => {
              if (conversation.id !== target.conversationId)
                return conversation;
              const taskGraph =
                workflow.graph || conversation.runOptions?.taskGraph;
              return {
                ...conversation,
                updatedAt: "Active now",
                runOptions: conversation.runOptions
                  ? { ...conversation.runOptions, taskGraph }
                  : conversation.runOptions,
                tasks: workflow.tasks.map(taskFromWorkflowTask),
                messages: conversation.messages.map((message) => {
                  if (message.id !== target.messageId) return message;
                  const failureText =
                    workflow.status === "interrupted"
                      ? "The workflow was interrupted. Resume it to continue from the persisted checkpoint."
                      : workflow.status === "failed"
                        ? `The workflow failed.\n\n> ${
                            workflow.error || "No workflow error was recorded."
                          }`
                        : "";
                  const runningText =
                    workflow.status === "running"
                      ? message.content ||
                        "This workflow is still running on the server. Reload to refresh its persisted state."
                      : message.content;
                  return {
                    ...message,
                    workflowId: workflow.id,
                    workflowStatus: workflow.status,
                    workflowEvents,
                    workflowEventSequence: workflowSequence,
                    pending: false,
                    failed:
                      workflow.status === "failed" ||
                      workflow.status === "interrupted",
                    cancelled: workflow.status === "cancelled",
                    content:
                      workflow.status === "failed" ||
                      workflow.status === "interrupted"
                        ? message.content || failureText
                        : runningText,
                  };
                }),
              };
            }),
          );
          setAgents((current) => mergeWorkflowTaskStatuses(current, workflow));
        })
        .catch((error) => {
          // Workflow history is supplemental after reload. A temporary API
          // failure must not make the whole persisted conversation unusable.
          reportClientFailure(
            "workspace.workflow_reconciliation_failed",
            { workflowId: target.workflowId },
            error,
          );
          reconciledWorkflowIdsRef.current.delete(target.workflowId);
        });
    }
  }, [
    canMutate,
    conversations,
    setAgents,
    setConversations,
    workspaceClient,
    workspaceReady,
  ]);

  useEffect(() => {
    if (!canMutate || conversations.length) return;
    const conversation = createConversation(currentProjectId);
    setConversations([conversation]);
    setActiveConversationId(conversation.id);
  }, [
    canMutate,
    conversations.length,
    currentProjectId,
    setActiveConversationId,
    setConversations,
  ]);

  useEffect(() => {
    if (!conversations.length) return;
    if (
      conversations.some(
        (conversation) => conversation.id === activeConversationId,
      )
    ) {
      return;
    }
    setActiveConversationId(conversations[0].id);
  }, [activeConversationId, conversations, setActiveConversationId]);

  useEffect(() => {
    const handleKeydown = (event: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandOpen(true);
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "n") {
        event.preventDefault();
        if (canMutate) startNewTask();
        else notify("Viewer access is read-only.");
      }
    };
    window.addEventListener("keydown", handleKeydown);
    return () => window.removeEventListener("keydown", handleKeydown);
  });

  if (!workspaceReady) {
    return <WorkspaceLoading />;
  }

  const cancelActiveChatRun = (notice = "Agent run cancelled") => {
    const run = activeChatRunRef.current;
    activeChatRunRef.current = null;
    chatGenerationRef.current += 1;
    run?.controller.abort();
    resumingWorkflowIdRef.current = null;
    setResumingWorkflowId(null);
    setRunning(false);
    setAgents((current) =>
      settleAgentStatuses(current, "cancelled").map((agent) =>
        agent.status === "working" || agent.status === "queued"
          ? { ...agent, status: "cancelled" }
          : agent,
      ),
    );

    if (!run) return;

    updateConversation(run.conversationId, (current) => ({
      ...current,
      tasks: current.tasks.map((task) =>
        task.status === "queued" || task.status === "working"
          ? { ...task, status: "cancelled" }
          : task,
      ),
      messages: current.messages.map((message) => {
        if (message.id !== run.assistantMessageId) return message;
        return {
          ...message,
          content:
            message.content ||
            "The run was cancelled before a response was completed.",
          pending: false,
          cancelled: true,
          failed: false,
          runId: run.serverRunId || message.runId,
          workflowStatus: message.workflowId
            ? "cancelled"
            : message.workflowStatus,
          toolActivities: message.toolActivities?.map((activity) =>
            activity.status === "running"
              ? {
                  ...activity,
                  status: "failed",
                  error: "Cancelled before the tool call completed.",
                }
              : activity,
          ),
        };
      }),
    }));

    if (run.workflowId) {
      void workspaceClient
        .cancelAgentWorkflow(run.workflowId, "Cancelled by the user.")
        .catch((error) => {
          reportClientFailure(
            "workspace.workflow_cancel_request_failed",
            { workflowId: run.workflowId },
            error,
          );
        });
    } else if (run.serverRunId) {
      void workspaceClient.cancelAgentRun(run.serverRunId).catch((error) => {
        reportClientFailure(
          "workspace.agent_cancel_request_failed",
          { runId: run.serverRunId },
          error,
        );
      });
    }
    notify(notice);
  };

  const selectConversation = (conversationId: string) => {
    const conversation = conversations.find(
      (item) => item.id === conversationId,
    );
    if (!conversation) return;
    if (canMutate) {
      if (activeChatRunRef.current?.conversationId !== conversation.id) {
        cancelActiveChatRun("Agent run cancelled when switching tasks");
      }
    }
    setActiveConversationId(conversation.id);
    setActiveView("workspace");
    setPrompt("");
    setAttachments([]);
    setSidebarOpen(false);
  };

  const launchChat = async (
    text: string,
    runAttachments: Attachment[],
    conversation: Conversation,
    options: ChatRunOptions = defaultRunOptions,
  ) => {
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
    if (settings.memory || runOptions.contextMode === "knowledge") {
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
        current.title === "New task" ? titleFromPrompt(text) : current.title,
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
                              data.message ||
                                "The run stopped before completion.",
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
  };

  const resumeWorkflow = async (messageId: string, workflowId: string) => {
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
            !liveHandoffs.some(
              (handoff) => handoff.sequence === handoffSequence,
            )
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
              content:
                candidate.content ||
                "The workflow resume ended before a final response was received.",
            };
          });
          return changed ? { ...current, messages: nextMessages } : current;
        });
      }
    }
  };

  const startNewTask = (projectId = currentProjectId, starter = "") => {
    if (!canMutate) {
      notify("Viewer access is read-only.");
      return;
    }
    cancelActiveChatRun("Agent run cancelled when starting a new task");
    const conversation = createConversation(projectId);
    setConversations((current) => [conversation, ...current]);
    setActiveConversationId(conversation.id);
    setActiveView("workspace");
    setPrompt("");
    setAttachments([]);
    setAgents((current) =>
      current.map((agent) => ({ ...agent, status: "idle" })),
    );
    setRunning(false);
    setSidebarOpen(false);

    if (starter.trim()) {
      window.setTimeout(() => {
        void launchChat(starter, [], conversation, defaultRunOptions);
      }, 0);
    }
  };

  const sendMessage = (starter?: string, options = defaultRunOptions) => {
    const text = (starter ?? prompt).trim();
    if (!text || running || !activeConversation) return;
    if (!canMutate) {
      notify("Viewer access is read-only.");
      return;
    }
    const runAttachments = attachments;
    setPrompt("");
    setAttachments([]);
    void launchChat(text, runAttachments, activeConversation, options);
  };

  const stopRun = () => {
    cancelActiveChatRun();
  };

  const openProject = (projectId: string) => {
    const existing = conversations.find(
      (conversation) => conversation.projectId === projectId,
    );
    if (existing) {
      selectConversation(existing.id);
      return;
    }
    startNewTask(projectId);
  };

  const cancelWorkflowRun = (notice = "Workflow run cancelled") => {
    const activeRun = workflowRun;
    workflowGenerationRef.current += 1;
    workflowControllerRef.current?.abort();
    workflowControllerRef.current = null;
    if (!activeRun?.running) return;

    setWorkflowRun((current) =>
      current && current.id === activeRun.id
        ? {
            ...current,
            running: false,
            status: "cancelled",
            error: "Cancelled by the user.",
            steps: current.steps.map((step) =>
              step.status === "running"
                ? { ...step, status: "cancelled" as const }
                : step,
            ),
          }
        : current,
    );
    if (activeRun.agentRunId) {
      void workspaceClient
        .cancelAgentRun(activeRun.agentRunId)
        .catch((error) => {
          reportClientFailure(
            "workspace.active_agent_cancel_failed",
            { runId: activeRun.agentRunId },
            error,
          );
        });
    }
    notify(notice);
  };

  const runWorkflow = async (workflow: Workflow) => {
    if (!canMutate) {
      notify("Viewer access is read-only.");
      return;
    }
    if (workflowRun?.running) return;
    const controller = new AbortController();
    const generation = workflowGenerationRef.current + 1;
    workflowGenerationRef.current = generation;
    workflowControllerRef.current = controller;
    const isCurrentGeneration = () =>
      workflowGenerationRef.current === generation &&
      workflowControllerRef.current === controller;
    setWorkflowRun({
      id: workflow.id,
      running: true,
      status: "running",
      steps: workflow.steps.map((label) => ({ label, status: "queued" })),
    });

    try {
      const response = await workspaceClient.fetchResponse(
        `/api/workflows/${workflow.id}/run`,
        {
          method: "POST",
          body: JSON.stringify({
            trigger: "manual run",
            workflow: {
              name: workflow.name,
              trigger: workflow.trigger,
              cadence: workflow.cadence,
              steps: workflow.steps,
            },
          }),
          signal: controller.signal,
        },
      );
      await streamSse(response, (event, data) => {
        if (!isCurrentGeneration()) return;

        if (event === "meta") {
          const meta = data as Partial<RuntimeMeta>;
          setRuntime((current) => ({
            ...current,
            ...meta,
            mode: meta.mode || current.mode,
            model: meta.model || current.model,
          }));
          setWorkflowRun((current) =>
            current
              ? {
                  ...current,
                  runId:
                    typeof data.runId === "string" ? data.runId : current.runId,
                  agentRunId:
                    typeof data.agentRunId === "string"
                      ? data.agentRunId
                      : current.agentRunId,
                }
              : current,
          );
        }

        if (event === "step" && typeof data.index === "number") {
          const status = normalizeWorkflowStepStatus(data.status);
          if (!status) return;
          setWorkflowRun((current) => {
            if (!current) return current;
            return {
              ...current,
              steps: current.steps.map((step, index) =>
                index === data.index
                  ? {
                      ...step,
                      status,
                    }
                  : step,
              ),
            };
          });
        }
        if (event === "result" && typeof data.summary === "string") {
          setWorkflowRun((current) =>
            current ? { ...current, result: data.summary as string } : current,
          );
        }
        if (event === "error" && typeof data.message === "string") {
          setWorkflowRun((current) =>
            current
              ? {
                  ...current,
                  running: false,
                  status: "failed",
                  error: data.message as string,
                  steps: current.steps.map((step) =>
                    step.status === "running"
                      ? { ...step, status: "failed" as const }
                      : step,
                  ),
                }
              : current,
          );
          notify(`${workflow.name} failed`);
        }
        if (event === "done") {
          const failed = data.status === "failed";
          setWorkflowRun((current) =>
            current
              ? {
                  ...current,
                  running: false,
                  status: failed ? "failed" : "completed",
                  error: failed
                    ? current.error || "The workflow ended with an error."
                    : undefined,
                }
              : current,
          );
          notify(`${workflow.name} ${failed ? "failed" : "completed"}`);
        }
      });
    } catch (error) {
      if (
        isCurrentGeneration() &&
        !(error instanceof DOMException && error.name === "AbortError")
      ) {
        const message =
          error instanceof Error
            ? error.message
            : "The workflow service stopped before returning a response.";
        setWorkflowRun((current) =>
          current
            ? {
                ...current,
                running: false,
                status: "failed",
                error: message,
                steps: current.steps.map((step) =>
                  step.status === "running" || step.status === "queued"
                    ? { ...step, status: "failed" as const }
                    : step,
                ),
              }
            : current,
        );
        notify(`${workflow.name} failed`);
      }
    } finally {
      if (isCurrentGeneration()) {
        workflowControllerRef.current = null;
        setWorkflowRun((current) =>
          current?.running
            ? {
                ...current,
                running: false,
                status: "failed",
                error: "The workflow stream ended before completion.",
                steps: current.steps.map((step) =>
                  step.status === "running"
                    ? { ...step, status: "failed" as const }
                    : step,
                ),
              }
            : current,
        );
      }
    }
  };

  const saveWorkflow = (workflow: Workflow) => {
    if (!canMutate) {
      notify("Viewer access is read-only.");
      return;
    }
    setWorkflows((current) => {
      const exists = current.some((item) => item.id === workflow.id);
      return exists
        ? current.map((item) => (item.id === workflow.id ? workflow : item))
        : [workflow, ...current];
    });
    if (workflowRun?.id === workflow.id) {
      if (workflowRun.running) {
        cancelWorkflowRun(
          "Workflow run cancelled because its definition changed",
        );
      } else {
        setWorkflowRun(undefined);
      }
    }
  };

  const navigate = (view: ViewId) => {
    setActiveView(view);
    setSidebarOpen(false);
  };

  const resetWorkspace = async () => {
    if (!canMutate) {
      notify("Viewer access is read-only.");
      return;
    }
    cancelActiveChatRun("Agent run cancelled during workspace reset");
    cancelWorkflowRun("Workflow run cancelled during workspace reset");
    try {
      await workspaceClient.deleteSnapshot();
    } catch (error) {
      // Local reset still succeeds when the API is unavailable.
      reportClientFailure("workspace.remote_reset_failed", {}, error);
    }
    resetWorkspaceStorage(storageScope);
    window.location.reload();
  };

  return (
    <div className="app-shell">
      <Sidebar
        canMutate={canMutate}
        user={user}
        workspace={workspace}
        workspaces={workspaces}
        activeView={activeView}
        agentCount={agents.length}
        conversations={conversations}
        activeConversationId={activeConversation?.id || ""}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        onNavigate={navigate}
        onSelectConversation={selectConversation}
        onNewTask={() => startNewTask()}
        onCommand={() => setCommandOpen(true)}
        onSettings={() => openSettings()}
        onSelectWorkspace={onSelectWorkspace}
        onCreateWorkspace={onCreateWorkspace}
        onLogout={onLogout}
      />

      <div className="app-main">
        {activeView === "workspace" && (
          <Suspense fallback={<ViewLoading label="Loading workspace" />}>
            <WorkspaceView
              canMutate={canMutate}
              user={user}
              conversation={activeConversation}
              project={activeProject}
              sourceCount={indexedSources}
              settings={settings}
              agents={agents}
              prompt={prompt}
              attachments={attachments}
              running={running}
              resumingWorkflowId={resumingWorkflowId}
              teamOpen={teamOpen}
              runtime={runtime}
              onPromptChange={setPrompt}
              onAttachmentsChange={setAttachments}
              onSend={sendMessage}
              onStop={stopRun}
              onResumeWorkflow={(messageId, workflowId) => {
                void resumeWorkflow(messageId, workflowId);
              }}
              onMenu={() => setSidebarOpen(true)}
              onOpenTeam={() => setTeamOpen(true)}
              onCloseTeam={() => setTeamOpen(false)}
              onOpenAgents={() => navigate("agents")}
              onOpenArtifact={setReviewArtifact}
              onOpenApprovalSettings={() => openSettings("approvals")}
              onCommand={() => setCommandOpen(true)}
              onNotify={notify}
            />
          </Suspense>
        )}
        <Suspense fallback={<ViewLoading label="Loading view" />}>
          {activeView === "workflows" && (
            <WorkflowsView
              canMutate={canMutate}
              workspaceClient={workspaceClient}
              workflows={workflows}
              runtime={runtime}
              run={workflowRun}
              onToggle={(id) =>
                setWorkflows((current) =>
                  current.map((workflow) =>
                    workflow.id === id
                      ? { ...workflow, enabled: !workflow.enabled }
                      : workflow,
                  ),
                )
              }
              onRun={runWorkflow}
              onStopRun={() => cancelWorkflowRun()}
              onSaveWorkflow={saveWorkflow}
              onMenu={() => setSidebarOpen(true)}
              onCommand={() => setCommandOpen(true)}
              onNotify={notify}
            />
          )}
          {activeView === "agents" && (
            <AgentsView
              agents={agents}
              onMenu={() => setSidebarOpen(true)}
              onCommand={() => setCommandOpen(true)}
              onNotify={notify}
            />
          )}
          {activeView === "workers" && (
            <WorkersView
              canMutate={canMutate}
              workspaceClient={workspaceClient}
              onMenu={() => setSidebarOpen(true)}
              onCommand={() => setCommandOpen(true)}
              onNotify={notify}
            />
          )}
          {activeView === "projects" && (
            <ProjectsView
              canMutate={canMutate}
              projects={projects}
              conversations={conversations}
              onAddProject={(project) =>
                setProjects((current) => [...current, project])
              }
              onOpenProject={openProject}
              onMenu={() => setSidebarOpen(true)}
              onCommand={() => setCommandOpen(true)}
              onNotify={notify}
            />
          )}
          {activeView === "library" && (
            <LibraryView
              canMutate={canMutate}
              items={library}
              onUploadFiles={uploadKnowledgeFiles}
              onRemoveItem={removeKnowledgeItem}
              onMenu={() => setSidebarOpen(true)}
              onCommand={() => setCommandOpen(true)}
              onNotify={notify}
            />
          )}
        </Suspense>
      </div>

      <Suspense fallback={null}>
        {reviewArtifact && (
          <CodeDrawer
            open
            canMutate={canMutate}
            workspaceClient={workspaceClient}
            artifact={reviewArtifact}
            requireApproval={settings.requireApproval}
            onClose={() => setReviewArtifact(null)}
            onNotify={notify}
          />
        )}
        {commandOpen && (
          <CommandPalette
            open
            canMutate={canMutate}
            onClose={() => setCommandOpen(false)}
            onNavigate={navigate}
            onNewTask={() => startNewTask()}
            onQuickResearch={() =>
              startNewTask(
                currentProjectId,
                "Create a concise research brief for the current project. Prioritize evidence, open questions, and recommended next steps.",
              )
            }
            onSettings={() => openSettings()}
          />
        )}
        {settingsOpen && (
          <SettingsModal
            open
            canMutate={canMutate}
            user={user}
            workspace={workspace}
            workspaceClient={workspaceClient}
            runtime={runtime}
            settings={settings}
            workspaceSync={workspaceSync}
            initialTab={settingsTab}
            onSettingsChange={setSettings}
            onResetWorkspace={resetWorkspace}
            onClose={() => setSettingsOpen(false)}
            onNotify={notify}
          />
        )}
      </Suspense>
      {toast && <Toast message={toast} onClose={() => setToast("")} />}
    </div>
  );
}

function ViewLoading({ label }: { label: string }) {
  return (
    <div className="view-loading" role="status" aria-live="polite">
      <span />
      <p>{label}</p>
    </div>
  );
}

function WorkspaceLoading() {
  return (
    <main className="app-state-shell">
      <div className="app-state-card" role="status" aria-live="polite">
        <div className="app-state-mark">
          <span />
          <span />
        </div>
        <div>
          <strong>Loading your workspace</strong>
          <p>Recovering conversations and synchronizing your latest changes.</p>
        </div>
      </div>
    </main>
  );
}
