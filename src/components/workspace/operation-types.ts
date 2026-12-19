import type { Dispatch, SetStateAction } from "react";
import type {
  Agent,
  Attachment,
  Conversation,
  LibraryItem,
  RuntimeMeta,
  ViewId,
  Workflow,
  WorkspaceSettings,
} from "../../types";
import type { WorkspaceClient } from "../../workspace-client";
import type { WorkflowRun } from "../workflows/model";
import type { ActiveChatRun } from "./model";

export type StateSetter<T> = Dispatch<SetStateAction<T>>;

export type MutableRef<T> = { current: T };

export type UpdateConversation = (
  conversationId: string,
  update: (conversation: Conversation) => Conversation,
) => void;

export type WorkspaceOperationContext = {
  canMutate: boolean;
  notify: (message: string) => void;
  settings: WorkspaceSettings;
  runtime: RuntimeMeta;
  workspaceClient: WorkspaceClient;
  conversations: Conversation[];
  workflowRun: WorkflowRun | undefined;
  activeChatRunRef: MutableRef<ActiveChatRun | null>;
  chatGenerationRef: MutableRef<number>;
  resumingWorkflowIdRef: MutableRef<string | null>;
  workflowControllerRef: MutableRef<AbortController | null>;
  workflowGenerationRef: MutableRef<number>;
  setRunning: StateSetter<boolean>;
  setResumingWorkflowId: StateSetter<string | null>;
  setRuntime: StateSetter<RuntimeMeta>;
  setAgents: StateSetter<Agent[]>;
  setWorkflows: StateSetter<Workflow[]>;
  setWorkflowRun: StateSetter<WorkflowRun | undefined>;
  updateConversation: UpdateConversation;
};

export type WorkspaceUiContext = WorkspaceOperationContext & {
  storageScope: { userId: string; workspaceId: string };
  currentProjectId: string;
  activeConversation: Conversation | undefined;
  prompt: string;
  attachments: Attachment[];
  running: boolean;
  setConversations: StateSetter<Conversation[]>;
  setActiveConversationId: StateSetter<string>;
  setActiveView: StateSetter<ViewId>;
  setPrompt: StateSetter<string>;
  setAttachments: StateSetter<Attachment[]>;
  setSidebarOpen: StateSetter<boolean>;
  setLibrary: StateSetter<LibraryItem[]>;
};
