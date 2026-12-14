import {
  Bot,
  BookOpen,
  Check,
  ChevronsUpDown,
  CircleHelp,
  FolderKanban,
  LogOut,
  MessageSquareText,
  Plus,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Workflow,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { initialsFor } from "../lib";
import type {
  AuthUser,
  Conversation,
  ViewId,
  WorkspaceSummary,
} from "../types";

type SidebarProps = {
  user: AuthUser;
  workspace: WorkspaceSummary;
  workspaces: WorkspaceSummary[];
  activeView: ViewId;
  agentCount: number;
  conversations: Conversation[];
  activeConversationId: string;
  open: boolean;
  canMutate: boolean;
  onClose: () => void;
  onNavigate: (view: ViewId) => void;
  onSelectConversation: (conversationId: string) => void;
  onNewTask: () => void;
  onCommand: () => void;
  onSettings: () => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onCreateWorkspace: () => void;
  onLogout: () => void;
};

const navigation: Array<{
  id: ViewId;
  label: string;
  icon: typeof MessageSquareText;
}> = [
  { id: "workspace", label: "Tasks", icon: MessageSquareText },
  { id: "projects", label: "Projects", icon: FolderKanban },
  { id: "agents", label: "Agent team", icon: Bot },
  { id: "workers", label: "Workers", icon: Server },
  { id: "workflows", label: "Workflows", icon: Workflow },
  { id: "library", label: "Knowledge", icon: BookOpen },
];

export function Sidebar({
  user,
  workspace,
  workspaces,
  activeView,
  agentCount,
  conversations,
  activeConversationId,
  open,
  canMutate,
  onClose,
  onNavigate,
  onSelectConversation,
  onNewTask,
  onCommand,
  onSettings,
  onSelectWorkspace,
  onCreateWorkspace,
  onLogout,
}: SidebarProps) {
  const [openMenu, setOpenMenu] = useState<"workspace" | "account" | null>(
    null,
  );
  const menuRegionRef = useRef<HTMLDivElement>(null);
  const userInitials = initialsFor(user.displayName, user.email);
  const workspaceInitials = initialsFor(workspace.name, "WS");

  useEffect(() => {
    if (!openMenu) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (menuRegionRef.current?.contains(event.target as Node)) return;
      setOpenMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(null);
    };

    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenu]);

  return (
    <>
      <aside className={`sidebar ${open ? "sidebar--open" : ""}`}>
        <div className="sidebar__brand">
          <div className="brand-mark" aria-hidden="true">
            <span />
            <span />
          </div>
          <div>
            <strong>Tandem</strong>
            <small>Agent workspace</small>
          </div>
          <button className="icon-button sidebar__close" onClick={onClose} aria-label="Close menu">
            <X size={18} />
          </button>
        </div>

        <button
          className="new-task-button"
          onClick={onNewTask}
          disabled={!canMutate}
          title={canMutate ? undefined : "Viewer access is read-only"}
        >
          <Plus size={17} />
          <span>New task</span>
          <kbd>Ctrl N</kbd>
        </button>

        <button className="sidebar-search" onClick={onCommand}>
          <Search size={16} />
          <span>Search or ask</span>
          <kbd>Ctrl K</kbd>
        </button>

        <nav className="sidebar-nav" aria-label="Primary navigation">
          <div className="sidebar-label">Workspace</div>
          {navigation.map((item) => {
            const Icon = item.icon;
            return (
              <button
                className={`nav-item ${activeView === item.id ? "nav-item--active" : ""}`}
                key={item.id}
                onClick={() => {
                  onNavigate(item.id);
                  onClose();
                }}
              >
                <Icon size={17} />
                <span>{item.label}</span>
                {item.id === "agents" && <span className="nav-badge">{agentCount}</span>}
                {item.id === "workflows" && <span className="nav-pulse" />}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-recent">
          <div className="sidebar-label">
            <span>Recent</span>
            <button aria-label="More recent conversations">
              <ChevronsUpDown size={13} />
            </button>
          </div>
          {conversations.slice(0, 6).map((conversation) => (
            <button
              className={`recent-item ${
                activeView === "workspace" && conversation.id === activeConversationId
                  ? "recent-item--active"
                  : ""
              }`}
              key={conversation.id}
              onClick={() => {
                onSelectConversation(conversation.id);
                onClose();
              }}
            >
              <span className="recent-dot" />
              <span>{conversation.title}</span>
            </button>
          ))}
        </div>

        <div className="sidebar-footer" ref={menuRegionRef}>
          <div className="sidebar-menu-anchor">
            <button
              className={`workspace-switcher ${
                openMenu === "workspace" ? "workspace-switcher--open" : ""
              }`}
              type="button"
              aria-haspopup="menu"
              aria-expanded={openMenu === "workspace"}
              onClick={() =>
                setOpenMenu((current) =>
                  current === "workspace" ? null : "workspace",
                )
              }
            >
              <span className="workspace-avatar">{workspaceInitials}</span>
              <span className="workspace-switcher__copy">
                <span title={workspace.name}>{workspace.name}</span>
                <small>
                  {workspace.role === "owner" ? "Owner" : "Viewer"} ·{" "}
                  {workspaces.length} workspace
                  {workspaces.length === 1 ? "" : "s"}
                </small>
              </span>
              <ChevronsUpDown size={14} />
            </button>

            {openMenu === "workspace" && (
              <div
                className="sidebar-popover sidebar-popover--workspace"
                role="menu"
                aria-label="Switch workspace"
              >
                <div className="sidebar-popover__head">
                  <strong>Workspaces</strong>
                  <small>Switch the data boundary for this session.</small>
                </div>
                <div className="sidebar-workspace-list">
                  {workspaces.map((item) => (
                    <button
                      className={`sidebar-workspace-option ${
                        item.id === workspace.id
                          ? "sidebar-workspace-option--active"
                          : ""
                      }`}
                      key={item.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={item.id === workspace.id}
                      onClick={() => {
                        onSelectWorkspace(item.id);
                        setOpenMenu(null);
                        onClose();
                      }}
                    >
                      <span className="sidebar-workspace-option__avatar">
                        {initialsFor(item.name, "WS")}
                      </span>
                      <span>
                        <strong>{item.name}</strong>
                        <small>{item.role === "owner" ? "Owner" : "Viewer"}</small>
                      </span>
                      {item.id === workspace.id && <Check size={14} />}
                    </button>
                  ))}
                </div>
                <button
                  className="sidebar-popover__action"
                  type="button"
                  disabled={!canMutate}
                  onClick={() => {
                    setOpenMenu(null);
                    onClose();
                    onCreateWorkspace();
                  }}
                >
                  <Plus size={15} />
                  Create workspace
                </button>
              </div>
            )}
          </div>

          <div className="sidebar-footer-actions">
            <button
              onClick={() => {
                setOpenMenu(null);
                onSettings();
              }}
            >
              <Settings2 size={16} />
              <span>Settings</span>
            </button>
            <button aria-label="Help">
              <CircleHelp size={16} />
            </button>
          </div>
          <div className="sidebar-access-row">
            <ShieldCheck size={14} />
            <span>{workspace.role === "owner" ? "Owner access" : "Read-only access"}</span>
            <span className={`role-pill role-pill--${workspace.role}`}>
              {workspace.role}
            </span>
          </div>

          <div className="sidebar-menu-anchor">
            <button
              className={`sidebar-account ${
                openMenu === "account" ? "sidebar-account--open" : ""
              }`}
              type="button"
              aria-haspopup="menu"
              aria-expanded={openMenu === "account"}
              onClick={() =>
                setOpenMenu((current) =>
                  current === "account" ? null : "account",
                )
              }
            >
              <span className="sidebar-account__avatar">{userInitials}</span>
              <span className="sidebar-account__copy">
                <span>{user.displayName}</span>
                <small title={user.email}>{user.email}</small>
              </span>
              <ChevronsUpDown size={14} />
            </button>

            {openMenu === "account" && (
              <div
                className="sidebar-popover sidebar-popover--account"
                role="menu"
                aria-label="Account menu"
              >
                <div className="sidebar-account-summary">
                  <span className="sidebar-account__avatar sidebar-account__avatar--large">
                    {userInitials}
                  </span>
                  <span>
                    <strong>{user.displayName}</strong>
                    <small title={user.email}>{user.email}</small>
                  </span>
                </div>
                <div className="sidebar-account-meta">
                  <span>Current workspace</span>
                  <strong>{workspace.name}</strong>
                  <small>{workspace.role === "owner" ? "Owner access" : "Viewer access"}</small>
                </div>
                <button
                  className="sidebar-popover__action sidebar-popover__action--danger"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpenMenu(null);
                    onClose();
                    onLogout();
                  }}
                >
                  <LogOut size={15} />
                  Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </aside>
      {open && <button className="sidebar-backdrop" onClick={onClose} aria-label="Close menu" />}
    </>
  );
}
