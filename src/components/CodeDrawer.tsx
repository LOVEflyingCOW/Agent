import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  FileCode2,
  FileText,
  FolderClosed,
  GitPullRequest,
  History,
  LoaderCircle,
  PanelRightClose,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useDialogFocus } from "../hooks/useDialogFocus";
import type {
  Artifact,
  AuditEvent,
  RepositoryProposal,
  RepositoryQuota,
} from "../types";
import { ApiClientError } from "../workspace-client";
import type { WorkspaceClient } from "../workspace-client";

type CodeDrawerProps = {
  open: boolean;
  workspaceClient: WorkspaceClient;
  artifact: Artifact;
  requireApproval: boolean;
  canMutate: boolean;
  onClose: () => void;
  onNotify: (message: string) => void;
};

type LoadState = "loading" | "ready" | "missing" | "error";
type HistoryLoadState = "idle" | "loading" | "ready" | "error";
type DrawerTab = "review" | "preview" | "history";

const drawerTabs: Array<{
  id: DrawerTab;
  label: string;
  icon: typeof Code2;
}> = [
  { id: "review", label: "Edit", icon: Code2 },
  { id: "preview", label: "Preview", icon: Play },
  { id: "history", label: "History", icon: History },
];

export function CodeDrawer({
  open,
  workspaceClient,
  artifact,
  requireApproval,
  canMutate,
  onClose,
  onNotify,
}: CodeDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>("review");
  const [checked, setChecked] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [originalContent, setOriginalContent] = useState("");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [proposal, setProposal] = useState<RepositoryProposal | null>(null);
  const [linkedProposalExpired, setLinkedProposalExpired] = useState(false);
  const [busy, setBusy] = useState<"proposal" | "apply" | "">("");
  const [appliedFiles, setAppliedFiles] = useState<string[]>([]);
  const [proposals, setProposals] = useState<RepositoryProposal[]>([]);
  const [quota, setQuota] = useState<RepositoryQuota | null>(null);
  const [historyState, setHistoryState] =
    useState<HistoryLoadState>("idle");
  const [historyError, setHistoryError] = useState("");
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditState, setAuditState] =
    useState<HistoryLoadState>("idle");
  const [auditError, setAuditError] = useState("");
  const [historyReloadKey, setHistoryReloadKey] = useState(0);
  const [confirmRejectId, setConfirmRejectId] = useState("");
  const [rejectingId, setRejectingId] = useState("");
  const tabRefs = useRef<Partial<Record<DrawerTab, HTMLButtonElement | null>>>(
    {},
  );
  const { dialogRef, handleDialogKeyDown } = useDialogFocus({
    open,
    onClose,
    closeEnabled: !busy,
  });

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    setActiveTab("review");
    setChecked(false);
    setLoadState("loading");
    setOriginalContent("");
    setDraft(artifact.content || "");
    setError("");
    setProposal(null);
    setLinkedProposalExpired(false);
    setBusy("");
    setAppliedFiles([]);
    setConfirmRejectId("");
    setRejectingId("");

    const hydrate = async () => {
      let repositoryContent = artifact.content || "";
      let nextLoadState: LoadState = "ready";
      try {
        const file = await workspaceClient.readRepositoryFile(artifact.path);
        if (disposed) return;
        repositoryContent = file.content;
        setOriginalContent(file.content);
        setDraft(
          artifact.content && artifact.content !== file.content
            ? artifact.content
            : file.content,
        );
      } catch (loadError) {
        if (disposed) return;
        const message =
          loadError instanceof Error
            ? loadError.message
            : "The repository file could not be read.";
        if (message.toLowerCase().includes("not found")) {
          setOriginalContent("");
          nextLoadState = "missing";
        } else {
          setError(message);
          setLoadState("error");
          return;
        }
      }

      if (artifact.proposalId) {
        try {
          const storedProposal = await workspaceClient.getRepositoryProposal(
            artifact.proposalId,
          );
          if (disposed) return;
          const storedFile = storedProposal.files.find(
            (file) => file.path === artifact.path,
          );
          if (!storedFile) {
            setError(
              "The saved proposal does not contain the artifact path. Prepare a new proposal from the current draft.",
            );
          } else {
            setProposal(storedProposal);
            setDraft(storedFile.content ?? "");
          }
        } catch (proposalError) {
          if (disposed) return;
          const expired =
            proposalError instanceof ApiClientError &&
            proposalError.status === 410;
          setLinkedProposalExpired(expired);
          const message =
            proposalError instanceof Error
              ? proposalError.message
              : "The saved proposal could not be loaded.";
          setError(
            expired
              ? "This proposal expired before it was applied. Prepare a new proposal from the current draft before applying."
              : message.toLowerCase().includes("not found")
              ? "The saved proposal no longer exists. The current repository content is shown; prepare a new proposal before applying."
              : message,
          );
        }
      }

      if (disposed) return;
      if (!artifact.proposalId && artifact.content) {
        setDraft(artifact.content);
      } else if (!artifact.content && nextLoadState === "ready") {
        setDraft(repositoryContent);
      }
      setLoadState(nextLoadState);
    };

    void hydrate();

    return () => {
      disposed = true;
    };
  }, [artifact, open, workspaceClient]);

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    setHistoryState("loading");
    setHistoryError("");

    void Promise.allSettled([
      workspaceClient.listRepositoryProposals(),
      workspaceClient.getRepositoryQuota(),
    ]).then(([proposalResult, quotaResult]) => {
      if (disposed) return;
      const errors: string[] = [];
      if (proposalResult.status === "fulfilled") {
        setProposals(proposalResult.value);
      } else {
        setProposals([]);
        errors.push(errorText(proposalResult.reason));
      }
      if (quotaResult.status === "fulfilled") {
        setQuota(quotaResult.value);
      } else {
        setQuota(null);
        errors.push(errorText(quotaResult.reason));
      }
      setHistoryError(errors.join(" "));
      setHistoryState(errors.length === 2 ? "error" : "ready");
    });

    return () => {
      disposed = true;
    };
  }, [historyReloadKey, open, workspaceClient]);

  useEffect(() => {
    if (!open || !canMutate) {
      setAuditEvents([]);
      setAuditError("");
      setAuditState("idle");
      return;
    }
    let disposed = false;
    setAuditState("loading");
    setAuditError("");
    void workspaceClient
      .listAuditEvents(100)
      .then((events) => {
        if (disposed) return;
        setAuditEvents(events);
        setAuditState("ready");
      })
      .catch((auditLoadError) => {
        if (disposed) return;
        setAuditEvents([]);
        setAuditError(errorText(auditLoadError));
        setAuditState("error");
      });
    return () => {
      disposed = true;
    };
  }, [canMutate, historyReloadKey, open, workspaceClient]);

  const currentFile = proposal?.files.find(
    (file) => file.path === artifact.path,
  );
  const hasChanges =
    loadState === "missing"
      ? draft.trim().length > 0
      : draft !== originalContent;
  const pathParts = artifact.path.split("/");
  const fileName = pathParts.at(-1) || artifact.path;
  const language =
    fileName.split(".").at(-1)?.toUpperCase() || "TEXT";
  const isMarkdown = /\.(md|mdx)$/i.test(fileName);
  const isHtml = /\.html?$/i.test(fileName);
  const isExpiredProposal =
    linkedProposalExpired || proposal?.status === "expired";
  const proposalStatusBlocked =
    isExpiredProposal || Boolean(proposal && proposal.status !== "pending");

  const proposedSummary = useMemo(() => {
    if (!proposal) return "No proposal prepared";
    const files = proposal.files.length;
    return `${files} file${files === 1 ? "" : "s"} prepared`;
  }, [proposal]);

  const prepareProposal = async () => {
    if (!hasChanges) {
      onNotify("Edit the file before preparing a proposal");
      return null;
    }
    if (!draft.trim()) {
      onNotify("The proposed file cannot be empty");
      return null;
    }

    setBusy("proposal");
    setError("");
    try {
      const next = await workspaceClient.createRepositoryProposal([
        {
          path: artifact.path,
          content: draft,
        },
      ]);
      setProposal(next);
      setLinkedProposalExpired(false);
      setHistoryReloadKey((current) => current + 1);
      onNotify(`${proposedSummaryFor(next)} ready for review`);
      return next;
    } catch (proposalError) {
      const message =
        proposalError instanceof Error
          ? proposalError.message
          : "The proposal could not be created.";
      setError(message);
      onNotify(message);
      return null;
    } finally {
      setBusy("");
    }
  };

  const applyChanges = async () => {
    if (isExpiredProposal) {
      onNotify(
        "This proposal expired. Prepare a new proposal before applying changes.",
      );
      return;
    }
    if (proposal && proposal.status !== "pending") {
      onNotify(
        `This proposal is ${proposal.status} and can no longer be applied.`,
      );
      return;
    }
    if (requireApproval && !checked) {
      onNotify("Approve the proposal before applying it");
      return;
    }
    let activeProposal = proposal;
    if (
      !activeProposal ||
      activeProposal.files.find((file) => file.path === artifact.path)?.content !==
        draft
    ) {
      activeProposal = await prepareProposal();
    }
    if (!activeProposal) return;

    setBusy("apply");
    setError("");
    try {
      const result = await workspaceClient.applyRepositoryProposal(
        activeProposal.id,
      );
      setAppliedFiles(result.files.map((file) => file.path));
      setOriginalContent(draft);
      setProposal(null);
      setLinkedProposalExpired(false);
      setChecked(false);
      setHistoryReloadKey((current) => current + 1);
      onNotify(
        `Applied ${result.files.length} file${result.files.length === 1 ? "" : "s"} to the repository`,
      );
    } catch (applyError) {
      const message =
        applyError instanceof Error
          ? applyError.message
          : "The proposal could not be applied.";
      const stale = message.toLowerCase().includes("changed before approval");
      const nextError = stale
        ? "This proposal is stale. The repository file changed after review, so nothing was applied. Prepare a fresh proposal from the current draft and review the new baseline."
        : message;
      setError(nextError);
      onNotify(nextError);
    } finally {
      setBusy("");
    }
  };

  const rejectProposal = async (candidate: RepositoryProposal) => {
    if (!canMutate || candidate.status !== "pending") return;
    if (confirmRejectId !== candidate.id) {
      setConfirmRejectId(candidate.id);
      onNotify("Click Reject again to confirm");
      return;
    }
    setRejectingId(candidate.id);
    setError("");
    try {
      const rejected = await workspaceClient.rejectRepositoryProposal(
        candidate.id,
      );
      setProposals((current) =>
        current.map((item) => (item.id === rejected.id ? rejected : item)),
      );
      if (proposal?.id === rejected.id) {
        setProposal(rejected);
        setChecked(false);
      }
      setConfirmRejectId("");
      setHistoryReloadKey((current) => current + 1);
      onNotify("Proposal rejected");
    } catch (rejectError) {
      const message = errorText(rejectError);
      setError(message);
      onNotify(message);
    } finally {
      setRejectingId("");
    }
  };

  const lifecycleEventsByProposal = useMemo(() => {
    const grouped = new Map<string, AuditEvent[]>();
    for (const event of auditEvents) {
      if (
        event.resourceType !== "repository_proposal" ||
        !event.resourceId
      ) {
        continue;
      }
      const linked = grouped.get(event.resourceId) || [];
      linked.push(event);
      grouped.set(event.resourceId, linked);
    }
    for (const events of grouped.values()) {
      events.sort(
        (left, right) =>
          Date.parse(left.createdAt) - Date.parse(right.createdAt),
      );
    }
    return grouped;
  }, [auditEvents]);

  const exportDraft = () => {
    const blob = new Blob([draft], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    URL.revokeObjectURL(url);
    onNotify("Current draft exported");
  };

  const handleTabKeydown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentTab: DrawerTab,
  ) => {
    const currentIndex = drawerTabs.findIndex((tab) => tab.id === currentTab);
    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % drawerTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + drawerTabs.length) % drawerTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = drawerTabs.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const nextTab = drawerTabs[nextIndex].id;
    setActiveTab(nextTab);
    window.requestAnimationFrame(() => tabRefs.current[nextTab]?.focus());
  };

  if (!open) return null;

  return (
    <div className="code-drawer-shell">
      <div
        ref={dialogRef}
        className="code-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="code-drawer-title"
        aria-busy={Boolean(busy)}
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
      >
        <header className="code-drawer__header">
          <div className="code-drawer__title">
            <div className="code-icon">
              <GitPullRequest size={17} />
            </div>
            <div>
              <span>Repository proposal</span>
              <strong id="code-drawer-title">{artifact.title}</strong>
            </div>
            <span className="diff-stat diff-stat--add">
              +{currentFile?.additions ?? artifact.additions}
            </span>
            <span className="diff-stat diff-stat--remove">
              -{currentFile?.deletions ?? artifact.deletions}
            </span>
          </div>
          <div
            className="code-tabs"
            role="tablist"
            aria-label="Repository proposal views"
            aria-orientation="horizontal"
          >
            {drawerTabs.map((tab) => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  ref={(element) => {
                    tabRefs.current[tab.id] = element;
                  }}
                  id={`code-drawer-tab-${tab.id}`}
                  className={activeTab === tab.id ? "active" : ""}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  aria-controls={`code-drawer-panel-${tab.id}`}
                  tabIndex={activeTab === tab.id ? 0 : -1}
                  data-autofocus={activeTab === tab.id ? true : undefined}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={(event) => handleTabKeydown(event, tab.id)}
                >
                  <Icon size={14} />
                  {tab.label}
                </button>
              );
            })}
          </div>
          <div className="code-drawer__actions">
            <button
              className="quiet-button"
              onClick={() => {
                void navigator.clipboard?.writeText(artifact.path);
                onNotify("Path copied");
              }}
            >
              <Copy size={15} />
              <span>Copy path</span>
            </button>
            <button className="quiet-button" onClick={exportDraft}>
              <Download size={15} />
              <span>Export</span>
            </button>
            <button
              className="icon-button code-close"
              onClick={onClose}
              disabled={Boolean(busy)}
              aria-label="Close review"
            >
              <X size={19} />
            </button>
          </div>
        </header>

        <div
          className={`code-drawer__body${
            activeTab === "history" ? " code-drawer__body--history" : ""
          }`}
        >
          {activeTab !== "history" && (
            <aside className="file-tree">
            <div className="file-tree__head">
              <span>Proposal</span>
              <span>{proposal?.files.length || (hasChanges ? 1 : 0)}</span>
            </div>
            <div className="tree-root">
              <FolderClosed size={14} />
              <span>{pathParts[0] || "project"}</span>
            </div>
            <div className="tree-files">
              <button className="active" type="button">
                {isMarkdown ? <FileText size={14} /> : <FileCode2 size={14} />}
                <span>{fileName}</span>
                {hasChanges && <span className="changed-dot" />}
              </button>
            </div>
            <div className="file-tree__run">
              <span className="run-status">
                <ShieldCheck size={12} />
                Path contained
              </span>
              <small>
                Existing files use a baseline hash. Changes outside the project
                root and protected paths are rejected.
              </small>
              <small>{proposedSummary}</small>
            </div>
            </aside>
          )}

          <main
            id={`code-drawer-panel-${activeTab}`}
            className="code-surface"
            role="tabpanel"
            aria-labelledby={`code-drawer-tab-${activeTab}`}
            tabIndex={0}
          >
            {activeTab !== "history" && (
              <div className="code-breadcrumb">
                {pathParts.slice(0, -1).map((part) => (
                  <span key={part}>{part} /</span>
                ))}
                <strong>{fileName}</strong>
                <span className="code-language">{language}</span>
              </div>
            )}
            {activeTab === "review" ? (
              <div className="diff-view">
                <div className="diff-toolbar">
                  <span>
                    <Sparkles size={14} />
                    {loadState === "missing"
                      ? "New file draft"
                      : hasChanges
                        ? "Editable draft differs from the repository"
                        : "Draft matches the repository"}
                  </span>
                  <small>{artifact.path}</small>
                </div>
                {loadState === "loading" ? (
                  <div className="code-state">
                    <LoaderCircle className="spin" size={20} />
                    <span>Reading repository file...</span>
                  </div>
                ) : loadState === "error" ? (
                  <div className="code-state code-state--error">
                    <AlertTriangle size={20} />
                    <span>{error}</span>
                  </div>
                ) : (
                  <textarea
                    className="code-editor"
                    aria-label={`Edit ${artifact.path}`}
                    value={draft}
                    readOnly={!canMutate}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setProposal(null);
                      setAppliedFiles([]);
                    }}
                    placeholder={
                      loadState === "missing"
                        ? "Enter the new file content, then prepare a proposal."
                        : ""
                    }
                    spellCheck={false}
                  />
                )}
              </div>
            ) : activeTab === "preview" ? (
              <div className="preview-panel code-preview-panel">
                {isMarkdown ? (
                  <article className="code-preview-markdown">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {draft || "_No draft content._"}
                    </ReactMarkdown>
                  </article>
                ) : isHtml ? (
                  <iframe
                    className="code-preview-frame"
                    title={`${fileName} preview`}
                    sandbox=""
                    srcDoc={draft}
                  />
                ) : (
                  <div className="code-state">
                    <FileCode2 size={22} />
                    <strong>No safe preview for {language}</strong>
                    <span>
                      Markdown and HTML drafts can be previewed. Code files remain
                      review-only in this MVP.
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="proposal-history">
                <header className="proposal-history__header">
                  <div>
                    <span>Lifecycle ledger</span>
                    <h2>Proposal history</h2>
                    <p>
                      Persisted decisions, quota usage, and linked audit events.
                    </p>
                  </div>
                  <button
                    className="quiet-button"
                    type="button"
                    disabled={historyState === "loading"}
                    onClick={() =>
                      setHistoryReloadKey((current) => current + 1)
                    }
                  >
                    <RefreshCw
                      className={
                        historyState === "loading" ? "spin" : undefined
                      }
                      size={14}
                    />
                    Refresh
                  </button>
                </header>

                {historyError && (
                  <div className="proposal-history__error" role="alert">
                    <AlertTriangle size={15} />
                    <span>{historyError}</span>
                  </div>
                )}

                <section
                  className="proposal-quota"
                  aria-label="Repository quota"
                >
                  <div className="proposal-quota__heading">
                    <span>Repository capacity</span>
                    {quota?.exceeded && <strong>Quota exceeded</strong>}
                  </div>
                  {quota ? (
                    <div className="proposal-quota__grid">
                      <QuotaMetric
                        label="Files"
                        value={`${quota.fileCount} / ${quota.maxFiles}`}
                        detail={`${quota.remainingFiles} remaining`}
                      />
                      <QuotaMetric
                        label="Text storage"
                        value={`${formatBytes(quota.totalBytes)} / ${formatBytes(
                          quota.maxBytes,
                        )}`}
                        detail={`${formatBytes(quota.remainingBytes)} remaining`}
                      />
                      <div className="proposal-quota__usage">
                        <span
                          style={{
                            width: `${quotaUsagePercent(
                              quota.totalBytes,
                              quota.maxBytes,
                            )}%`,
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="proposal-history__state">
                      {historyState === "loading" ? (
                        <>
                          <LoaderCircle className="spin" size={16} />
                          Loading quota
                        </>
                      ) : (
                        "Quota is unavailable."
                      )}
                    </div>
                  )}
                </section>

                {historyState === "loading" && proposals.length === 0 ? (
                  <div className="proposal-history__state">
                    <LoaderCircle className="spin" size={18} />
                    Loading proposal history
                  </div>
                ) : proposals.length === 0 ? (
                  <div className="proposal-history__state">
                    <GitPullRequest size={19} />
                    <strong>No proposals yet</strong>
                    <span>
                      Preparing a draft creates the first reviewable proposal.
                    </span>
                  </div>
                ) : (
                  <div className="proposal-history__list">
                    {proposals.map((item) => {
                      const events =
                        lifecycleEventsByProposal.get(item.id) || [];
                      const itemStatus = item.status || "pending";
                      const isArtifactProposal =
                        item.id === artifact.proposalId ||
                        item.id === proposal?.id;
                      return (
                        <article
                          className={`proposal-history-card${
                            isArtifactProposal
                              ? " proposal-history-card--linked"
                              : ""
                          }`}
                          key={item.id}
                        >
                          <header>
                            <div>
                              <span className="proposal-history-card__eyebrow">
                                {isArtifactProposal
                                  ? "Current artifact"
                                  : "Repository proposal"}
                              </span>
                              <strong>{shortProposalId(item.id)}</strong>
                            </div>
                            <span
                              className={`proposal-status proposal-status--${itemStatus}`}
                            >
                              {proposalStatusLabel(itemStatus)}
                            </span>
                          </header>

                          <dl className="proposal-history-card__meta">
                            <div>
                              <dt>Created</dt>
                              <dd>{formatProposalTime(item.createdAt)}</dd>
                            </div>
                            <div>
                              <dt>Expires</dt>
                              <dd>
                                {item.expiresAt
                                  ? formatProposalTime(item.expiresAt)
                                  : "No expiry"}
                              </dd>
                            </div>
                            <div>
                              <dt>Files</dt>
                              <dd>{item.fileCount ?? item.files.length}</dd>
                            </div>
                          </dl>

                          <div className="proposal-history-card__files">
                            {item.files.map((file) => (
                              <div key={file.path}>
                                <FileCode2 size={13} />
                                <span>{file.path}</span>
                                <small>
                                  +{file.additions ?? 0} / -
                                  {file.deletions ?? 0}
                                </small>
                              </div>
                            ))}
                          </div>

                          {itemStatus === "expired" && (
                            <div className="proposal-history-card__notice">
                              <AlertTriangle size={14} />
                              <span>
                                This proposal expired and cannot be applied.
                                Prepare a new proposal from the current draft.
                              </span>
                            </div>
                          )}

                          {canMutate && itemStatus === "pending" && (
                            <button
                              className="danger-quiet-button proposal-reject-button"
                              type="button"
                              disabled={rejectingId === item.id}
                              onClick={() => void rejectProposal(item)}
                            >
                              {rejectingId === item.id ? (
                                <LoaderCircle className="spin" size={14} />
                              ) : (
                                <X size={14} />
                              )}
                              {confirmRejectId === item.id
                                ? "Confirm reject"
                                : "Reject proposal"}
                            </button>
                          )}

                          <div className="proposal-history-card__audit">
                            <div>
                              <History size={13} />
                              <strong>Lifecycle audit</strong>
                            </div>
                            {!canMutate ? (
                              <p>
                                Lifecycle events are visible to workspace
                                owners.
                              </p>
                            ) : auditState === "loading" && events.length === 0 ? (
                              <p>Loading linked events...</p>
                            ) : auditError ? (
                              <p>{auditError}</p>
                            ) : events.length === 0 ? (
                              <p>No linked events in the loaded history.</p>
                            ) : (
                              <ol>
                                {events.map((event) => (
                                  <li key={event.id}>
                                    <span
                                      className={`audit-dot audit-dot--${auditTone(
                                        event.action,
                                      )}`}
                                    />
                                    <div>
                                      <strong>
                                        {auditActionLabel(event.action)}
                                      </strong>
                                      <time>
                                        {formatProposalTime(event.createdAt)}
                                      </time>
                                    </div>
                                  </li>
                                ))}
                              </ol>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </main>

          {activeTab !== "history" && (
            <aside className="review-sidebar">
            <div className="review-sidebar__title">
              <ShieldCheck size={16} />
              <strong>Proposal review</strong>
              <span>{currentFile ? "Ready" : "Draft"}</span>
            </div>
            <div className="review-checks">
              <span>
                <Check size={12} />
                {loadState === "missing" ? "New text file" : "Existing file loaded"}
              </span>
              <span>
                <Check size={12} />
                Workspace-scoped proposal
              </span>
              <span>
                <Check size={12} />
                Baseline hash checked at apply
              </span>
              <span>
                <Check size={12} />
                Explicit apply endpoint
              </span>
            </div>
            {proposal && currentFile && (
              <div className="review-summary">
                <GitPullRequest size={15} />
                <p>
                  {proposal.files.length} file prepared with{" "}
                  <strong>+{currentFile.additions}</strong> and{" "}
                  <strong>-{currentFile.deletions}</strong> lines against the
                  current baseline.
                </p>
              </div>
            )}
            {appliedFiles.length > 0 && (
              <div className="review-summary review-summary--policy">
                <Check size={15} />
                <p>Applied: {appliedFiles.join(", ")}</p>
              </div>
            )}
            {proposalStatusBlocked && (
              <div className="review-summary proposal-error">
                <AlertTriangle size={15} />
                <p>
                  {isExpiredProposal
                    ? "This proposal expired. Prepare a new proposal from the current draft before applying changes."
                    : `This proposal is ${proposalStatusLabel(
                        proposal?.status || "unavailable",
                      )} and can no longer be applied.`}
                </p>
              </div>
            )}
            {error && (
              <div className="review-summary proposal-error">
                <AlertTriangle size={15} />
                <p>{error}</p>
              </div>
            )}
            {canMutate && (
              <button
                className="ask-team-button"
                disabled={!hasChanges || Boolean(busy)}
                onClick={() => void prepareProposal()}
              >
                {busy === "proposal" ? (
                  <LoaderCircle className="spin" size={15} />
                ) : (
                  <GitPullRequest size={15} />
                )}
                {proposal ? "Refresh proposal" : "Prepare proposal"}
              </button>
            )}
            {canMutate && requireApproval && (
              <label className="approval-check">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => setChecked(event.target.checked)}
                />
                <span>
                  <strong>Approve changes</strong>
                  <small>Required by the current workspace policy.</small>
                </span>
              </label>
            )}
            {canMutate && !requireApproval && (
              <div className="review-summary review-summary--policy">
                <ShieldCheck size={15} />
                <p>
                  Approval is optional in this workspace, but Apply remains an
                  explicit action.
                </p>
              </div>
            )}
            {canMutate ? (
              <button
                className="apply-button"
                disabled={
                  proposalStatusBlocked ||
                  !hasChanges ||
                  Boolean(busy) ||
                  (requireApproval && !checked)
                }
                onClick={() => void applyChanges()}
              >
                {busy === "apply" ? (
                  <LoaderCircle className="spin" size={15} />
                ) : (
                  <Check size={15} />
                )}
                {busy === "apply"
                  ? "Applying"
                  : isExpiredProposal
                    ? "Proposal expired"
                    : proposalStatusBlocked
                      ? "Proposal unavailable"
                      : "Apply to repository"}
              </button>
            ) : (
              <div className="review-summary review-summary--policy">
                <ShieldCheck size={15} />
                <p>
                  Viewer access can inspect this proposal but cannot edit,
                  approve, or apply it.
                </p>
              </div>
            )}
            </aside>
          )}
        </div>

        <footer className="code-drawer__footer">
          <span>
            <ShieldCheck size={13} />
            Path-contained repository tool
          </span>
          <span className="footer-path">{artifact.path}</span>
          <button onClick={onClose} disabled={Boolean(busy)}>
            <PanelRightClose size={14} />
            Close review
          </button>
        </footer>
      </div>
    </div>
  );
}

function proposedSummaryFor(proposal: RepositoryProposal) {
  const count = proposal.files.length;
  return `${count} file${count === 1 ? "" : "s"} prepared`;
}

function QuotaMetric({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="proposal-quota__metric">
      <small>{label}</small>
      <strong>{value}</strong>
      <span>{detail}</span>
    </div>
  );
}

function errorText(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  return "The repository lifecycle data could not be loaded.";
}

function formatProposalTime(value: string | null | undefined) {
  if (!value) return "Not recorded";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatBytes(bytes: number) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function quotaUsagePercent(used: number, maximum: number) {
  if (!Number.isFinite(used) || !Number.isFinite(maximum) || maximum <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, (used / maximum) * 100));
}

function shortProposalId(id: string) {
  return id.length > 20 ? `Proposal ${id.slice(-10)}` : id;
}

function proposalStatusLabel(status: string) {
  switch (status) {
    case "pending":
      return "Pending";
    case "approved":
      return "Approved";
    case "applying":
      return "Applying";
    case "applied":
      return "Applied";
    case "rejected":
      return "Rejected";
    case "expired":
      return "Expired";
    case "failed":
      return "Failed";
    default:
      return status;
  }
}

function auditActionLabel(action: string) {
  switch (action) {
    case "repository.proposal_created":
      return "Proposal created";
    case "repository.proposal_applied":
      return "Applied to repository";
    case "repository.proposal_failed":
      return "Apply failed";
    case "repository.proposal_rejected":
      return "Rejected";
    case "repository.proposal_expired":
      return "Expired";
    default:
      return action.replaceAll("_", " ").replaceAll(".", " / ");
  }
}

function auditTone(action: string) {
  if (action.endsWith("_applied")) return "success";
  if (action.endsWith("_failed") || action.endsWith("_rejected")) {
    return "danger";
  }
  if (action.endsWith("_expired")) return "warning";
  return "neutral";
}
