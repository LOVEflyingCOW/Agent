import { readIndexableFile, reportClientFailure } from "../../lib";
import { resetWorkspaceStorage } from "../../storage";
import type { ChatRunOptions, LibraryItem, ViewId } from "../../types";
import { cancelActiveChatRun } from "./chat-cancel";
import { launchChat } from "./chat-run";
import { createConversation, defaultRunOptions } from "./model";
import type { WorkspaceUiContext } from "./operation-types";
import { cancelWorkflowRun } from "./workflow-actions";

export async function uploadKnowledgeFiles(
  context: WorkspaceUiContext,
  files: File[],
): Promise<LibraryItem[]> {
  const { canMutate, notify, workspaceClient, setLibrary } = context;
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
}

export async function removeKnowledgeItem(
  context: WorkspaceUiContext,
  itemId: string,
) {
  const { canMutate, notify, workspaceClient, setLibrary } = context;
  if (!canMutate) {
    notify("Viewer access is read-only.");
    return;
  }
  await workspaceClient.removeKnowledge(itemId);
  setLibrary((current) => current.filter((item) => item.id !== itemId));
}

export function selectConversation(
  context: WorkspaceUiContext,
  conversationId: string,
) {
  const conversation = context.conversations.find(
    (item) => item.id === conversationId,
  );
  if (!conversation) return;
  if (context.canMutate) {
    if (context.activeChatRunRef.current?.conversationId !== conversation.id) {
      cancelActiveChatRun(
        context,
        "Agent run cancelled when switching tasks",
      );
    }
  }
  context.setActiveConversationId(conversation.id);
  context.setActiveView("workspace");
  context.setPrompt("");
  context.setAttachments([]);
  context.setSidebarOpen(false);
}

export function startNewTask(
  context: WorkspaceUiContext,
  projectId = context.currentProjectId,
  starter = "",
) {
  if (!context.canMutate) {
    context.notify("Viewer access is read-only.");
    return;
  }
  cancelActiveChatRun(
    context,
    "Agent run cancelled when starting a new task",
  );
  const conversation = createConversation(projectId);
  context.setConversations((current) => [conversation, ...current]);
  context.setActiveConversationId(conversation.id);
  context.setActiveView("workspace");
  context.setPrompt("");
  context.setAttachments([]);
  context.setAgents((current) =>
    current.map((agent) => ({ ...agent, status: "idle" })),
  );
  context.setRunning(false);
  context.setSidebarOpen(false);

  if (starter.trim()) {
    window.setTimeout(() => {
      void launchChat(
        context,
        starter,
        [],
        conversation,
        defaultRunOptions,
      );
    }, 0);
  }
}

export function sendMessage(
  context: WorkspaceUiContext,
  starter?: string,
  options?: ChatRunOptions,
) {
  const text = (starter ?? context.prompt).trim();
  if (
    (!text && !context.attachments.length) ||
    context.running ||
    !context.activeConversation
  ) {
    return;
  }
  if (!context.canMutate) {
    context.notify("Viewer access is read-only.");
    return;
  }
  const runAttachments = context.attachments;
  context.setPrompt("");
  context.setAttachments([]);
  void launchChat(
    context,
    text,
    runAttachments,
    context.activeConversation,
    options || defaultRunOptions,
  );
}

export function stopRun(context: WorkspaceUiContext) {
  cancelActiveChatRun(context);
}

export function openProject(context: WorkspaceUiContext, projectId: string) {
  const existing = context.conversations.find(
    (conversation) => conversation.projectId === projectId,
  );
  if (existing) {
    selectConversation(context, existing.id);
    return;
  }
  startNewTask(context, projectId);
}

export function navigate(context: WorkspaceUiContext, view: ViewId) {
  context.setActiveView(view);
  context.setSidebarOpen(false);
}

export async function resetWorkspace(context: WorkspaceUiContext) {
  if (!context.canMutate) {
    context.notify("Viewer access is read-only.");
    return;
  }
  cancelActiveChatRun(
    context,
    "Agent run cancelled during workspace reset",
  );
  cancelWorkflowRun(
    context,
    "Workflow run cancelled during workspace reset",
  );
  try {
    await context.workspaceClient.deleteSnapshot();
  } catch (error) {
    // Local reset still succeeds when the API is unavailable.
    reportClientFailure("workspace.remote_reset_failed", {}, error);
  }
  resetWorkspaceStorage(context.storageScope);
  window.location.reload();
}
