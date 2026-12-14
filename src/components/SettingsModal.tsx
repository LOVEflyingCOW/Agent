import {
  Activity,
  AlertCircle,
  Check,
  ChevronRight,
  CircleHelp,
  Database,
  Eye,
  Gauge,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  Plus,
  PlugZap,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserRound,
  Users,
  Wifi,
  WifiOff,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import type {
  AuditEvent,
  AuthUser,
  RuntimeMeta,
  UsageEvent,
  UsageSummary,
  WorkspaceMember,
  WorkspaceSettings,
  WorkspaceSummary,
  WorkspaceSyncState,
} from "../types";
import type { WorkspaceClient } from "../workspace-client";
import { ApiClientError } from "../workspace-client";

export type SettingsTab =
  | "general"
  | "models"
  | "approvals"
  | "members"
  | "activity"
  | "usage";

type SettingsModalProps = {
  open: boolean;
  canMutate: boolean;
  user: AuthUser;
  workspace: WorkspaceSummary;
  workspaceClient: WorkspaceClient;
  runtime: RuntimeMeta;
  settings: WorkspaceSettings;
  workspaceSync: WorkspaceSyncState;
  initialTab?: SettingsTab;
  onSettingsChange: (settings: WorkspaceSettings) => void;
  onResetWorkspace: () => void;
  onClose: () => void;
  onNotify: (message: string) => void;
};

type LoadState = "idle" | "loading" | "loaded" | "error";

const tabs: Array<{
  id: SettingsTab;
  label: string;
  icon: typeof UserRound;
  ownerOnly?: boolean;
}> = [
  { id: "general", label: "General", icon: UserRound },
  { id: "models", label: "Models & runtime", icon: Sparkles },
  { id: "approvals", label: "Approvals", icon: ShieldCheck },
  { id: "members", label: "Members", icon: Users },
  { id: "activity", label: "Activity", icon: Activity, ownerOnly: true },
  { id: "usage", label: "Usage", icon: Gauge, ownerOnly: true },
];

const tokenFormatter = new Intl.NumberFormat("en-US");

function errorMessage(error: unknown) {
  if (error instanceof ApiClientError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "The request could not be completed.";
}

function formatTimestamp(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function formatAction(value: string) {
  return value
    .split(".")
    .map((part) => part.replaceAll("_", " "))
    .join(" / ");
}

function formatCost(micros: number) {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

export function SettingsModal({
  open,
  canMutate,
  user,
  workspace,
  workspaceClient,
  runtime,
  settings,
  workspaceSync,
  initialTab = "general",
  onSettingsChange,
  onResetWorkspace,
  onClose,
  onNotify,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [confirmReset, setConfirmReset] = useState(false);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [membersState, setMembersState] = useState<LoadState>("idle");
  const [membersError, setMembersError] = useState("");
  const [memberEmail, setMemberEmail] = useState("");
  const [memberRole, setMemberRole] = useState<"owner" | "viewer">("viewer");
  const [memberAction, setMemberAction] = useState(false);
  const [memberActionError, setMemberActionError] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState("");
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditState, setAuditState] = useState<LoadState>("idle");
  const [auditError, setAuditError] = useState("");
  const [usageSummary, setUsageSummary] = useState<UsageSummary | null>(null);
  const [usageEvents, setUsageEvents] = useState<UsageEvent[]>([]);
  const [usageState, setUsageState] = useState<LoadState>("idle");
  const [usageError, setUsageError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const tabRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>(
    {},
  );
  const { dialogRef, handleDialogKeyDown } = useDialogFocus({
    open,
    onClose,
  });

  const visibleTabs = tabs.filter((item) => canMutate || !item.ownerOnly);

  useEffect(() => {
    if (!open) return;
    const nextTab =
      canMutate || !tabs.find((item) => item.id === initialTab)?.ownerOnly
        ? initialTab
        : "general";
    setTab(nextTab);
    setConfirmReset(false);
    setConfirmRemoveId("");
    setMemberActionError("");
  }, [canMutate, initialTab, open]);

  useEffect(() => {
    if (!open || tab !== "members") return;
    let cancelled = false;
    setMembersState("loading");
    setMembersError("");
    void workspaceClient
      .listMembers()
      .then((nextMembers) => {
        if (cancelled) return;
        setMembers(nextMembers);
        setMembersState("loaded");
      })
      .catch((error) => {
        if (cancelled) return;
        setMembers([]);
        setMembersError(errorMessage(error));
        setMembersState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [open, reloadKey, tab, workspaceClient]);

  useEffect(() => {
    if (!open || !canMutate || tab !== "activity") return;
    let cancelled = false;
    setAuditState("loading");
    setAuditError("");
    void workspaceClient
      .listAuditEvents()
      .then((events) => {
        if (cancelled) return;
        setAuditEvents(events);
        setAuditState("loaded");
      })
      .catch((error) => {
        if (cancelled) return;
        setAuditEvents([]);
        setAuditError(errorMessage(error));
        setAuditState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [canMutate, open, reloadKey, tab, workspaceClient]);

  useEffect(() => {
    if (!open || !canMutate || tab !== "usage") return;
    let cancelled = false;
    setUsageState("loading");
    setUsageError("");
    void workspaceClient
      .getUsage()
      .then((payload) => {
        if (cancelled) return;
        setUsageSummary(payload.summary);
        setUsageEvents(payload.events);
        setUsageState("loaded");
      })
      .catch((error) => {
        if (cancelled) return;
        setUsageSummary(null);
        setUsageEvents([]);
        setUsageError(errorMessage(error));
        setUsageState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [canMutate, open, reloadKey, tab, workspaceClient]);

  if (!open) return null;

  const runtimeConnected =
    runtime.mode === "live" &&
    runtime.configured === true &&
    runtime.health === "reachable";
  const runtimeStatus =
    runtime.mode === "live"
      ? runtimeConnected
        ? "Connected"
        : runtime.health === "unreachable"
          ? "Unreachable"
          : "Configured"
      : "Demo mode";

  const setSetting = <Key extends keyof WorkspaceSettings>(
    key: Key,
    value: WorkspaceSettings[Key],
  ) => {
    if (!canMutate) {
      onNotify("Viewer access is read-only.");
      return;
    }
    onSettingsChange({ ...settings, [key]: value });
  };

  const close = () => {
    setConfirmReset(false);
    onClose();
  };

  const focusTab = (nextTab: SettingsTab) => {
    setTab(nextTab);
    window.requestAnimationFrame(() => tabRefs.current[nextTab]?.focus());
  };

  const handleTabKeydown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentTab: SettingsTab,
  ) => {
    const currentIndex = visibleTabs.findIndex((item) => item.id === currentTab);
    let nextIndex = currentIndex;
    if (event.key === "ArrowDown") nextIndex = (currentIndex + 1) % visibleTabs.length;
    else if (event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + visibleTabs.length) % visibleTabs.length;
    } else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = visibleTabs.length - 1;
    else return;
    event.preventDefault();
    focusTab(visibleTabs[nextIndex].id);
  };

  const addMember = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canMutate || memberAction) return;
    const email = memberEmail.trim();
    if (!email) return;
    setMemberAction(true);
    setMemberActionError("");
    try {
      const result = await workspaceClient.addMember(email, memberRole);
      setMembers((current) => {
        const exists = current.some(
          (member) => member.userId === result.member.userId,
        );
        return exists
          ? current.map((member) =>
              member.userId === result.member.userId ? result.member : member,
            )
          : [...current, result.member];
      });
      setMemberEmail("");
      setMemberRole("viewer");
      onNotify("Workspace member added");
    } catch (error) {
      setMemberActionError(errorMessage(error));
    } finally {
      setMemberAction(false);
    }
  };

  const removeMember = async (member: WorkspaceMember) => {
    if (!canMutate || memberAction || member.userId === user.id) return;
    if (confirmRemoveId !== member.userId) {
      setConfirmRemoveId(member.userId);
      return;
    }
    setMemberAction(true);
    setMemberActionError("");
    try {
      await workspaceClient.removeMember(member.userId);
      setMembers((current) =>
        current.filter((item) => item.userId !== member.userId),
      );
      setConfirmRemoveId("");
      onNotify("Workspace member removed");
    } catch (error) {
      setMemberActionError(errorMessage(error));
    } finally {
      setMemberAction(false);
    }
  };

  const renderLoadError = (
    state: LoadState,
    message: string,
    retry: () => void,
  ) => {
    if (state !== "error") return null;
    return (
      <div className="settings-state settings-state--error" role="alert">
        <AlertCircle size={16} />
        <span>{message}</span>
        <button className="quiet-button" onClick={retry}>
          <RefreshCw size={13} /> Retry
        </button>
      </div>
    );
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        className="modal settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <span className="eyebrow">Workspace controls</span>
            <h2 id="settings-title">Settings</h2>
          </div>
          <button
            className="icon-button"
            onClick={close}
            aria-label="Close settings"
          >
            <X size={19} />
          </button>
        </header>
        <div className="settings-shell">
          <aside
            className="settings-nav"
            role="tablist"
            aria-label="Settings sections"
            aria-orientation="vertical"
          >
            {visibleTabs.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  ref={(element) => {
                    tabRefs.current[item.id] = element;
                  }}
                  id={`settings-tab-${item.id}`}
                  className={tab === item.id ? "active" : ""}
                  role="tab"
                  aria-selected={tab === item.id}
                  aria-controls={`settings-panel-${item.id}`}
                  tabIndex={tab === item.id ? 0 : -1}
                  data-autofocus={tab === item.id ? true : undefined}
                  onClick={() => setTab(item.id)}
                  onKeyDown={(event) => handleTabKeydown(event, item.id)}
                >
                  <Icon size={16} /> {item.label}
                </button>
              );
            })}
            <button
              className="settings-help-link"
              onClick={() => onNotify("Help center opened")}
            >
              <CircleHelp size={16} /> Help
            </button>
          </aside>
          <main
            id={`settings-panel-${tab}`}
            className="settings-content"
            role="tabpanel"
            aria-labelledby={`settings-tab-${tab}`}
            tabIndex={0}
          >
            {tab === "general" && (
              <>
                <div className="settings-section">
                  <div>
                    <strong>Workspace preferences</strong>
                    <p>Defaults applied to new tasks and agent runs.</p>
                  </div>
                  <label className="setting-row">
                    <span>
                      <strong>Project memory</strong>
                      <small>Carry relevant workspace decisions into future tasks.</small>
                    </span>
                    <button
                      className={`toggle-switch ${settings.memory ? "toggle-switch--on" : ""}`}
                      onClick={() => setSetting("memory", !settings.memory)}
                      disabled={!canMutate}
                      aria-label={`Turn project memory ${settings.memory ? "off" : "on"}`}
                    >
                      <span />
                    </button>
                  </label>
                  <label className="setting-row">
                    <span>
                      <strong>Require citations</strong>
                      <small>Ask research agents to cite source passages.</small>
                    </span>
                    <button
                      className={`toggle-switch ${settings.citations ? "toggle-switch--on" : ""}`}
                      onClick={() => setSetting("citations", !settings.citations)}
                      disabled={!canMutate}
                      aria-label={`Turn citations ${settings.citations ? "off" : "on"}`}
                    >
                      <span />
                    </button>
                  </label>
                </div>
                <div className="settings-section settings-section--last">
                  <div>
                    <strong>Workspace data</strong>
                    <p>
                      Tasks, projects, workflows, and preferences are stored in
                      SQLite with a browser cache for offline recovery.
                    </p>
                  </div>
                  <div className="env-row">
                    <Database size={15} />
                    <code>Workspace sync</code>
                    <span>{workspaceSync}</span>
                  </div>
                  {!canMutate ? (
                    <div className="security-note">
                      <LockKeyhole size={15} />
                      Workspace data can only be reset by an owner.
                    </div>
                  ) : confirmReset ? (
                    <div className="settings-confirm">
                      <span>
                        <strong>Reset local workspace?</strong>
                        <small>
                          This removes the server snapshot and browser cache,
                          then returns the seeded demo state.
                        </small>
                      </span>
                      <button
                        className="quiet-button"
                        onClick={() => setConfirmReset(false)}
                      >
                        Cancel
                      </button>
                      <button className="danger-button" onClick={onResetWorkspace}>
                        Reset workspace
                      </button>
                    </div>
                  ) : (
                    <button
                      className="settings-link settings-link--danger"
                      onClick={() => setConfirmReset(true)}
                    >
                      <span>
                        <RotateCcw size={15} />
                        Reset local workspace
                      </span>
                      <ChevronRight size={14} />
                    </button>
                  )}
                </div>
              </>
            )}

            {tab === "models" && (
              <>
                <div className="runtime-card">
                  <span
                    className={`runtime-card__icon runtime-card__icon--${runtime.mode}`}
                  >
                    <PlugZap size={20} />
                  </span>
                  <div>
                    <span className="eyebrow">Current runtime</span>
                    <strong>
                      {runtime.mode === "live"
                        ? runtime.model
                        : "Local demo mode"}
                    </strong>
                    <p>
                      {runtime.mode === "live"
                        ? `${runtime.providerLabel || runtime.provider || "The configured provider"} is selected by the server environment. ${runtimeConnected ? "Its model endpoint answered the readiness probe." : "Connection depends on the provider health check."}`
                        : "The workspace runs locally with deterministic streamed responses."}
                    </p>
                  </div>
                  <span
                    className={`connected-pill ${
                      runtimeConnected ? "" : "connected-pill--attention"
                    }`}
                  >
                    {runtimeConnected ? <Wifi size={11} /> : <WifiOff size={11} />}
                    {runtimeStatus}
                  </span>
                </div>
                <div className="settings-section settings-section--last">
                  <div>
                    <strong>Provider setup</strong>
                    <p>
                      The API owns provider selection and credentials. Browser
                      settings never contain a model key.
                    </p>
                  </div>
                  <div className="env-row">
                    <KeyRound size={15} />
                    <code>TANDEM_MODEL_PROVIDER</code>
                    <span>{runtime.provider || "demo"}</span>
                  </div>
                  <div className="env-row">
                    <Sparkles size={15} />
                    <code>TANDEM_MODEL</code>
                    <span>{runtime.model}</span>
                  </div>
                  <div className="env-row">
                    <PlugZap size={15} />
                    <code>TANDEM_MODEL_BASE_URL</code>
                    <span>{runtime.baseUrl || "Provider default"}</span>
                  </div>
                  <div className="env-row">
                    <Wifi size={15} />
                    <code>Readiness</code>
                    <span>
                      {runtime.configured
                        ? runtime.health === "reachable"
                          ? "Configured and reachable"
                          : runtime.health === "unreachable"
                            ? "Configured but unreachable"
                            : "Configured; live probe pending"
                        : "Not configured"}
                    </span>
                  </div>
                  <div className="env-row">
                    <Wrench size={15} />
                    <code>Tool calling</code>
                    <span>{runtime.supportsTools ? "Supported" : "Unavailable"}</span>
                  </div>
                  <div className="env-row">
                    <Eye size={15} />
                    <code>Vision input</code>
                    <span>{runtime.supportsVision ? "Supported" : "Unsupported"}</span>
                  </div>
                  {runtime.configurationError && (
                    <div className="security-note security-note--error">
                      <LockKeyhole size={15} />
                      {runtime.configurationError}
                    </div>
                  )}
                  <div className="security-note">
                    <LockKeyhole size={15} /> Provider keys, when needed, stay in
                    the server environment.
                  </div>
                </div>
              </>
            )}

            {tab === "approvals" && (
              <div className="settings-section settings-section--last">
                <div>
                  <strong>Execution policy</strong>
                  <p>Control where agents can act without review.</p>
                </div>
                <label className="setting-row">
                  <span>
                    <strong>Approve file changes</strong>
                    <small>Review generated code before it is applied.</small>
                  </span>
                  <button
                    className={`toggle-switch ${
                      settings.requireApproval ? "toggle-switch--on" : ""
                    }`}
                    onClick={() =>
                      setSetting("requireApproval", !settings.requireApproval)
                    }
                    disabled={!canMutate}
                    aria-label={`Turn file approval ${
                      settings.requireApproval ? "off" : "on"
                    }`}
                  >
                    <span />
                  </button>
                </label>
                <label className="setting-row">
                  <span>
                    <strong>Allow network tools</strong>
                    <small>Research agents can retrieve public sources.</small>
                  </span>
                  <button
                    className={`toggle-switch ${
                      settings.allowNetwork ? "toggle-switch--on" : ""
                    }`}
                    onClick={() =>
                      setSetting("allowNetwork", !settings.allowNetwork)
                    }
                    disabled={!canMutate}
                    aria-label={`Turn network tools ${
                      settings.allowNetwork ? "off" : "on"
                    }`}
                  >
                    <span />
                  </button>
                </label>
                <label className="setting-row">
                  <span>
                    <strong>Production database</strong>
                    <small>Requires a human owner approval.</small>
                  </span>
                  <span className="policy-badge policy-badge--restricted">
                    <LockKeyhole size={12} /> Restricted
                  </span>
                </label>
                {!canMutate && (
                  <div className="security-note">
                    <LockKeyhole size={15} />
                    Policy changes require owner access.
                  </div>
                )}
              </div>
            )}

            {tab === "members" && (
              <div className="settings-section settings-section--last">
                <div>
                  <strong>{workspace.name} members</strong>
                  <p>
                    Owners can mutate workspace data. Viewers can inspect it but
                    cannot run or change it.
                  </p>
                </div>
                {canMutate && (
                  <form className="member-add-form" onSubmit={addMember}>
                    <label>
                      <span>Account email</span>
                      <input
                        type="email"
                        value={memberEmail}
                        onChange={(event) => setMemberEmail(event.target.value)}
                        placeholder="member@example.com"
                        autoComplete="email"
                        required
                      />
                    </label>
                    <label>
                      <span>Role</span>
                      <select
                        value={memberRole}
                        onChange={(event) =>
                          setMemberRole(event.target.value as "owner" | "viewer")
                        }
                      >
                        <option value="viewer">Viewer</option>
                        <option value="owner">Owner</option>
                      </select>
                    </label>
                    <button
                      className="quiet-button"
                      type="submit"
                      disabled={memberAction || !memberEmail.trim()}
                    >
                      {memberAction ? (
                        <LoaderCircle className="spin" size={14} />
                      ) : (
                        <Plus size={14} />
                      )}
                      Add
                    </button>
                  </form>
                )}
                {memberActionError && (
                  <div className="settings-inline-error" role="alert">
                    <AlertCircle size={14} /> {memberActionError}
                  </div>
                )}
                {membersState === "loading" && (
                  <div className="settings-state" aria-live="polite">
                    <LoaderCircle className="spin" size={16} /> Loading members
                  </div>
                )}
                {renderLoadError(membersState, membersError, () =>
                  setReloadKey((current) => current + 1),
                )}
                {membersState === "loaded" && members.length === 0 && (
                  <div className="settings-state">No members were returned.</div>
                )}
                {membersState === "loaded" && members.length > 0 && (
                  <div className="settings-list">
                    {members.map((member) => (
                      <div className="member-row" key={member.userId}>
                        <span className="member-avatar" aria-hidden="true">
                          {member.displayName.slice(0, 1).toUpperCase()}
                        </span>
                        <span className="member-identity">
                          <strong>
                            {member.displayName}
                            {member.userId === user.id ? " (you)" : ""}
                          </strong>
                          <small>{member.email}</small>
                        </span>
                        <span className={`role-pill role-pill--${member.role}`}>
                          {member.role}
                        </span>
                        {canMutate && member.userId !== user.id && (
                          <button
                            className={`icon-button member-remove ${
                              confirmRemoveId === member.userId ? "is-confirming" : ""
                            }`}
                            onClick={() => void removeMember(member)}
                            disabled={memberAction}
                            aria-label={
                              confirmRemoveId === member.userId
                                ? `Confirm removal of ${member.displayName}`
                                : `Remove ${member.displayName}`
                            }
                            title={
                              confirmRemoveId === member.userId
                                ? "Click again to confirm"
                                : "Remove member"
                            }
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {tab === "activity" && canMutate && (
              <div className="settings-section settings-section--last">
                <div className="settings-panel-heading">
                  <div>
                    <strong>Workspace activity</strong>
                    <p>Owner-visible audit events for durable mutations.</p>
                  </div>
                  <button
                    className="icon-button"
                    onClick={() => setReloadKey((current) => current + 1)}
                    aria-label="Refresh activity"
                    title="Refresh activity"
                  >
                    <RefreshCw size={15} />
                  </button>
                </div>
                {auditState === "loading" && (
                  <div className="settings-state" aria-live="polite">
                    <LoaderCircle className="spin" size={16} /> Loading activity
                  </div>
                )}
                {renderLoadError(auditState, auditError, () =>
                  setReloadKey((current) => current + 1),
                )}
                {auditState === "loaded" && auditEvents.length === 0 && (
                  <div className="settings-state">
                    No audit events have been recorded yet.
                  </div>
                )}
                {auditState === "loaded" && auditEvents.length > 0 && (
                  <div className="activity-list">
                    {auditEvents.map((event) => (
                      <div className="activity-row" key={event.id}>
                        <span className="activity-marker" aria-hidden="true" />
                        <span>
                          <strong>{formatAction(event.action)}</strong>
                          <small>
                            {event.resourceType}
                            {event.resourceId ? ` / ${event.resourceId}` : ""}
                          </small>
                        </span>
                        <time dateTime={event.createdAt}>
                          {formatTimestamp(event.createdAt)}
                        </time>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {tab === "usage" && canMutate && (
              <div className="settings-section settings-section--last">
                <div className="settings-panel-heading">
                  <div>
                    <strong>Model usage</strong>
                    <p>Owner-visible token estimates from completed runtime events.</p>
                  </div>
                  <button
                    className="icon-button"
                    onClick={() => setReloadKey((current) => current + 1)}
                    aria-label="Refresh usage"
                    title="Refresh usage"
                  >
                    <RefreshCw size={15} />
                  </button>
                </div>
                {usageState === "loading" && (
                  <div className="settings-state" aria-live="polite">
                    <LoaderCircle className="spin" size={16} /> Loading usage
                  </div>
                )}
                {renderLoadError(usageState, usageError, () =>
                  setReloadKey((current) => current + 1),
                )}
                {usageState === "loaded" && usageSummary && (
                  <>
                    <div className="usage-summary-grid">
                      <div>
                        <span>Events</span>
                        <strong>{tokenFormatter.format(usageSummary.eventCount)}</strong>
                      </div>
                      <div>
                        <span>Input tokens</span>
                        <strong>{tokenFormatter.format(usageSummary.inputTokens)}</strong>
                      </div>
                      <div>
                        <span>Output tokens</span>
                        <strong>{tokenFormatter.format(usageSummary.outputTokens)}</strong>
                      </div>
                      <div>
                        <span>Estimated cost</span>
                        <strong>{formatCost(usageSummary.estimatedCostMicros)}</strong>
                      </div>
                    </div>
                    {usageEvents.length === 0 ? (
                      <div className="settings-state">
                        No model usage has been recorded yet.
                      </div>
                    ) : (
                      <div className="usage-event-list">
                        {usageEvents.map((event) => (
                          <div className="usage-event-row" key={event.id}>
                            <span>
                              <strong>{event.model}</strong>
                              <small>
                                {event.provider} / {formatTimestamp(event.createdAt)}
                              </small>
                            </span>
                            <span>
                              {tokenFormatter.format(event.totalTokens)} tokens
                            </span>
                            <span>{formatCost(event.estimatedCostMicros)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </main>
        </div>
        <footer className="settings-footer">
          <span>
            {canMutate ? (
              <>
                <Check size={13} /> Changes save automatically
              </>
            ) : (
              <>
                <LockKeyhole size={13} /> Read-only viewer
              </>
            )}
          </span>
          <button
            className="primary-button"
            onClick={() => {
              if (canMutate) onNotify("Settings saved");
              close();
            }}
          >
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
