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
import { reportClientFailure } from "../lib";
import {
  appendWorkflowEvent,
  latestWorkflowSequence,
} from "../task-graph";
import {
  markWorkspaceDirty,
  markWorkspaceSynced,
  persistWorkspaceSnapshot,
  readWorkspaceSyncMetadata,
  usePersistentState,
} from "../storage";
import {
  createWorkspaceClient,
  fetchRuntimeMeta,
  isWorkspaceSnapshot,
  type WorkspaceSaveResult,
} from "../workspace-client";
import type {
  Agent,
  Artifact,
  Attachment,
  AuthUser,
  Conversation,
  LibraryItem,
  Project,
  RuntimeMeta,
  ViewId,
  Workflow,
  WorkspaceSummary,
  WorkspaceSnapshot,
  WorkspaceSettings,
  WorkspaceSyncState,
} from "../types";
import { ViewLoading, WorkspaceLoading } from "./workspace/LoadingStates";
import {
  createConversation,
  mergeSeedKnowledgeIndex,
  mergeRuntimeAgents,
  mergeWorkflowTaskStatuses,
  refreshSeedKnowledgeIndex,
  taskFromWorkflowTask,
  withSeedKnowledge,
  type ActiveChatRun,
} from "./workspace/model";
import type {
  WorkspaceOperationContext,
  WorkspaceUiContext,
} from "./workspace/operation-types";
import {
  navigate,
  openProject,
  removeKnowledgeItem,
  resetWorkspace,
  selectConversation,
  sendMessage,
  startNewTask,
  stopRun,
  uploadKnowledgeFiles,
} from "./workspace/ui-actions";
import {
  cancelWorkflowRun,
  runWorkflow,
  saveWorkflow,
} from "./workspace/workflow-actions";
import { resumeWorkflow } from "./workspace/workflow-resume";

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

  const operationContext: WorkspaceOperationContext = {
    canMutate,
    notify,
    settings,
    runtime,
    workspaceClient,
    conversations,
    workflowRun,
    activeChatRunRef,
    chatGenerationRef,
    resumingWorkflowIdRef,
    workflowControllerRef,
    workflowGenerationRef,
    setRunning,
    setResumingWorkflowId,
    setRuntime,
    setAgents,
    setWorkflows,
    setWorkflowRun,
    updateConversation,
  };

  const uiContext: WorkspaceUiContext = {
    ...operationContext,
    storageScope,
    currentProjectId,
    activeConversation,
    prompt,
    attachments,
    running,
    setConversations,
    setActiveConversationId,
    setActiveView,
    setPrompt,
    setAttachments,
    setSidebarOpen,
    setLibrary,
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
      setLibrary((current) => mergeSeedKnowledgeIndex(current, indexed));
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
        if (canMutate) startNewTask(uiContext);
        else notify("Viewer access is read-only.");
      }
    };
    window.addEventListener("keydown", handleKeydown);
    return () => window.removeEventListener("keydown", handleKeydown);
  });

  if (!workspaceReady) {
    return <WorkspaceLoading />;
  }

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
        onNavigate={(view) => navigate(uiContext, view)}
        onSelectConversation={(id) => selectConversation(uiContext, id)}
        onNewTask={() => startNewTask(uiContext)}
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
              onSend={(starter, options) =>
                sendMessage(uiContext, starter, options)
              }
              onStop={() => stopRun(uiContext)}
              onResumeWorkflow={(messageId, workflowId) => {
                void resumeWorkflow(operationContext, messageId, workflowId);
              }}
              onMenu={() => setSidebarOpen(true)}
              onOpenTeam={() => setTeamOpen(true)}
              onCloseTeam={() => setTeamOpen(false)}
              onOpenAgents={() => navigate(uiContext, "agents")}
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
              onRun={(workflow) => {
                void runWorkflow(operationContext, workflow);
              }}
              onStopRun={() => cancelWorkflowRun(operationContext)}
              onSaveWorkflow={(workflow) =>
                saveWorkflow(operationContext, workflow)
              }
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
              onOpenProject={(id) => openProject(uiContext, id)}
              onMenu={() => setSidebarOpen(true)}
              onCommand={() => setCommandOpen(true)}
              onNotify={notify}
            />
          )}
          {activeView === "library" && (
            <LibraryView
              canMutate={canMutate}
              items={library}
              onUploadFiles={(files) => uploadKnowledgeFiles(uiContext, files)}
              onRemoveItem={(itemId) => removeKnowledgeItem(uiContext, itemId)}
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
            onNavigate={(view) => navigate(uiContext, view)}
            onNewTask={() => startNewTask(uiContext)}
            onQuickResearch={() =>
              startNewTask(
                uiContext,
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
            onResetWorkspace={() => resetWorkspace(uiContext)}
            onClose={() => setSettingsOpen(false)}
            onNotify={notify}
          />
        )}
      </Suspense>
      {toast && <Toast message={toast} onClose={() => setToast("")} />}
    </div>
  );
}
