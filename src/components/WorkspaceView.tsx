import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Cpu,
  FileCode2,
  FolderKanban,
  GitBranch,
  History,
  Menu,
  MoreHorizontal,
  PanelRight,
  RotateCcw,
  Search,
  Share2,
  ShieldAlert,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  Workflow,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  isUnavailableRasterAttachment,
  verifiedRasterDataUrl,
} from "../attachment-verification";
import {
  latestProposalArtifact,
  proposalArtifactsForMessage,
} from "../execution-receipt";
import { formatBytes, initialsFor } from "../lib";
import { rolesInTaskGraph, runOptionsForMode } from "../task-graph";
import type {
  Agent,
  Artifact,
  Attachment,
  AuthUser,
  ChatRunMode,
  ChatRunOptions,
  Conversation,
  Message,
  Project,
  RuntimeMeta,
  TaskRole,
  WorkspaceSettings,
} from "../types";
import { AgentPanel } from "./AgentPanel";
import { Composer } from "./Composer";

type WorkspaceViewProps = {
  user: AuthUser;
  conversation?: Conversation;
  project?: Project;
  sourceCount: number;
  settings: WorkspaceSettings;
  agents: Agent[];
  prompt: string;
  attachments: Attachment[];
  running: boolean;
  resumingWorkflowId: string | null;
  teamOpen: boolean;
  runtime: RuntimeMeta;
  canMutate: boolean;
  onPromptChange: (value: string) => void;
  onAttachmentsChange: (attachments: Attachment[]) => void;
  onSend: (starter?: string, options?: ChatRunOptions) => void;
  onStop: () => void;
  onResumeWorkflow: (messageId: string, workflowId: string) => void;
  onMenu: () => void;
  onOpenTeam: () => void;
  onCloseTeam: () => void;
  onOpenAgents: () => void;
  onOpenArtifact: (artifact: Artifact) => void;
  onOpenApprovalSettings: () => void;
  onCommand: () => void;
  onNotify: (message: string) => void;
};

export function WorkspaceView({
  user,
  conversation,
  project,
  sourceCount,
  settings,
  agents,
  prompt,
  attachments,
  running,
  resumingWorkflowId,
  teamOpen,
  runtime,
  canMutate,
  onPromptChange,
  onAttachmentsChange,
  onSend,
  onStop,
  onResumeWorkflow,
  onMenu,
  onOpenTeam,
  onCloseTeam,
  onOpenAgents,
  onOpenArtifact,
  onOpenApprovalSettings,
  onCommand,
  onNotify,
}: WorkspaceViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const userInitials = initialsFor(user.displayName, user.email);
  const messages = useMemo(
    () => conversation?.messages || [],
    [conversation?.messages],
  );
  const tasks = conversation?.tasks || [];
  const latestArtifact = useMemo(
    () => latestProposalArtifact(messages),
    [messages],
  );
  const runMode = conversation?.runOptions?.agentMode ?? "team";
  const taskGraph = runMode === "dag" ? conversation?.runOptions?.taskGraph : undefined;
  const graphRoles = rolesInTaskGraph(taskGraph);
  const visibleAgents =
    runMode === "solo"
      ? agents.filter(
          (agent) => agent.id === "coordinator" || agent.id === "coder",
        )
      : runMode === "dag"
        ? agents.filter((agent) => graphRoles.has(agent.id as TaskRole))
        : agents;
  const runModeLabel =
    runMode === "solo"
      ? "Solo"
      : runMode === "dag"
        ? "DAG"
        : "Team";

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, [messages]);

  return (
    <section className="workspace-view">
      <header className="topbar">
        <div className="topbar__left">
          <button className="icon-button mobile-menu" onClick={onMenu} aria-label="Open menu">
            <Menu size={19} />
          </button>
          <div className="breadcrumbs">
            <button>
              {project?.name || "Workspace"}
              <ChevronDown size={13} />
            </button>
            <ChevronRight size={14} />
            <span>{conversation?.title || "New task"}</span>
          </div>
          <span className={`runtime-pill runtime-pill--${runtime.mode}`}>
            <span />
            {runtime.mode === "live" ? runtime.model : "Demo runtime"}
          </span>
          {!canMutate && (
            <span className="viewer-authority-pill" role="status">
              Read-only viewer
            </span>
          )}
        </div>
        <div className="topbar__actions">
          <button className="icon-button topbar-search" onClick={onCommand} aria-label="Search">
            <Search size={17} />
          </button>
          <button className="quiet-button share-button" onClick={() => onNotify("Share link copied")}>
            <Share2 size={15} />
            <span>Share</span>
          </button>
          <button className="team-toggle" onClick={onOpenTeam}>
            <div className="avatar-stack">
              {visibleAgents.slice(0, 3).map((agent) => (
                <span key={agent.id} style={{ background: agent.color }}>
                  {agent.name.slice(0, 1)}
                </span>
        ))}
            </div>
            <span>{runModeLabel}</span>
            <PanelRight size={15} />
          </button>
          <button
            className="user-avatar"
            aria-label={`Account for ${user.displayName}`}
            title={`${user.displayName} (${user.email})`}
          >
            {userInitials}
          </button>
        </div>
      </header>

      <div className="workspace-body">
        <main className="chat-pane">
          <div className="chat-scroll" ref={scrollRef}>
            <div className="conversation">
              <div className="conversation-heading">
                <div className="conversation-icon">
                  <FileCode2 size={19} />
                </div>
                <div>
                  <span className="eyebrow">
                    Agent task · {project?.name || "Workspace"}
                  </span>
                  <h1>{conversation?.title || "New task"}</h1>
                </div>
                <button className="icon-button" aria-label="Conversation options">
                  <MoreHorizontal size={19} />
                </button>
              </div>

              <div className="context-row">
                <button>
                  <FolderKanban size={13} />
                  {project?.name || "Workspace"}
                  <ChevronDown size={12} />
                </button>
                <button>
                  <Bot size={13} />
                  {runMode === "solo"
                    ? "Solo agent"
                    : runMode === "dag"
                      ? "DAG workflow"
                      : "Team orchestration"}
                  <ChevronDown size={12} />
                </button>
                <button>
                  <BookOpen size={13} />
                  {sourceCount} indexed source{sourceCount === 1 ? "" : "s"}
                </button>
                <span className="context-divider" />
                <button
                  className={`memory-chip ${settings.memory ? "" : "memory-chip--off"}`}
                >
                  <Sparkles size={13} />
                  Project memory {settings.memory ? "on" : "off"}
                </button>
              </div>

              <div className="message-list">
                {!messages.length && (
                  <WorkspaceEmpty
                    projectName={project?.name || "this workspace"}
                    memory={settings.memory}
                    citations={settings.citations}
                    canMutate={canMutate}
                    onStarter={(starter) =>
                      onSend(
                        starter,
                        runOptionsForMode(
                          "team",
                          settings.memory ? "workspace" : "knowledge",
                        ),
                      )
                    }
                  />
                )}
                {messages.map((message) =>
                  message.role === "user" ? (
                    <UserMessage
                      key={message.id}
                      message={message}
                      userInitials={userInitials}
                      onNotify={onNotify}
                    />
                  ) : (
                    <AssistantMessage
                      key={message.id}
                      message={message}
                      runMode={runMode}
                      canMutate={canMutate}
                      resumingWorkflowId={resumingWorkflowId}
                      onResumeWorkflow={onResumeWorkflow}
                      onOpenArtifact={onOpenArtifact}
                      onNotify={onNotify}
                    />
                  ),
                )}
                {running &&
                  !messages.some((message) => message.role === "assistant" && message.pending && message.content) && (
                    <div className="thinking-row">
                      <div className="assistant-avatar">
                        <span />
                        <span />
                      </div>
                      <div className="thinking-bubble">
                        <span />
                        <span />
                        <span />
                      </div>
                      <small>
                        {runMode === "solo"
                          ? "Working on this task..."
                          : runMode === "dag"
                            ? "Scheduling dependency-ready workers..."
                            : "Starting isolated specialists..."}
                      </small>
                    </div>
                  )}
              </div>
            </div>
          </div>

          <Composer
            prompt={prompt}
            attachments={attachments}
            running={running}
            readOnly={!canMutate}
            onPromptChange={onPromptChange}
            onAttachmentsChange={onAttachmentsChange}
            onSend={(options) => onSend(undefined, options)}
            onStop={onStop}
          />
        </main>

        <AgentPanel
          agents={agents}
          tasks={tasks}
          runOptions={conversation?.runOptions}
          running={running}
          open={teamOpen}
          canMutate={canMutate}
          onClose={onCloseTeam}
          onOpenAgents={onOpenAgents}
          onOpenArtifact={() => {
            if (latestArtifact) onOpenArtifact(latestArtifact);
            else onNotify("No generated output yet");
          }}
          onOpenApprovalSettings={onOpenApprovalSettings}
          requireApproval={settings.requireApproval}
        />
      </div>
    </section>
  );
}

function WorkspaceEmpty({
  projectName,
  memory,
  citations,
  canMutate,
  onStarter,
}: {
  projectName: string;
  memory: boolean;
  citations: boolean;
  canMutate: boolean;
  onStarter: (starter: string) => void;
}) {
  const starters = [
    {
      icon: Code2,
      title: "Build a working feature",
      prompt:
        "Plan and implement the next useful feature in the current project. Inspect existing patterns, keep the change focused, and verify the result.",
    },
    {
      icon: Search,
      title: "Research a decision",
      prompt:
        "Research the highest-impact open question in this project. Separate evidence from assumptions and return a concise recommendation with next steps.",
    },
    {
      icon: Workflow,
      title: "Automate a repeated task",
      prompt:
        "Design an automated workflow for a repeated task in this project. Define the trigger, agent steps, approval gates, and success criteria.",
    },
  ];

  return (
    <div className="workspace-empty">
      <div className="workspace-empty__mark">
        <Sparkles size={20} />
      </div>
      <span className="eyebrow">Ready in {projectName}</span>
      <h2>What should the team take on?</h2>
      <p>
        Give Tandem a concrete outcome. It will plan the work, coordinate specialists,
        and return reviewable output.
      </p>
      <div className="workspace-starters">
        {starters.map((starter) => {
          const Icon = starter.icon;
          return (
            <button
              key={starter.title}
              disabled={!canMutate}
              onClick={() => onStarter(starter.prompt)}
              title={canMutate ? undefined : "Viewer access is read-only"}
            >
              <span>
                <Icon size={16} />
              </span>
              <strong>{starter.title}</strong>
              <ArrowUpRight size={14} />
            </button>
          );
        })}
      </div>
      <div className="workspace-empty__context">
        <span>
          <Sparkles size={13} />
          Memory {memory ? "available" : "off"}
        </span>
        <span>
          <Check size={13} />
          Citations {citations ? "required" : "optional"}
        </span>
      </div>
    </div>
  );
}

function UserMessage({
  message,
  userInitials,
  onNotify,
}: {
  message: Message;
  userInitials: string;
  onNotify: (message: string) => void;
}) {
  return (
    <article className="message message--user">
      <div className="message-meta">
        <span>{message.createdAt}</span>
        <span className="user-avatar user-avatar--small">{userInitials}</span>
      </div>
      <div className="user-bubble">
        <p>{message.content}</p>
        {message.attachments && message.attachments.length > 0 && (
          <div className="user-attachments">
            {message.attachments.map((attachment) => {
              const previewUrl = verifiedRasterDataUrl(attachment);
              if (previewUrl) {
                return (
                  <div className="message-image" key={attachment.id}>
                    <img src={previewUrl} alt={attachment.name} />
                    <span>{attachment.name}</span>
                  </div>
                );
              }
              if (isUnavailableRasterAttachment(attachment)) {
                return (
                  <div
                    className="message-file message-file--unavailable"
                    key={attachment.id}
                  >
                    <AlertTriangle size={16} />
                    <span>
                      <strong>{attachment.name}</strong>
                      <small>Image unavailable after resume</small>
                    </span>
                  </div>
                );
              }
              return (
                <div className="message-file" key={attachment.id}>
                  <FileCode2 size={16} />
                  <span>
                    <strong>{attachment.name}</strong>
                    <small>{formatBytes(attachment.size)}</small>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div className="message-actions message-actions--user">
        <button
          aria-label="Copy message"
          onClick={() => {
            void navigator.clipboard?.writeText(message.content);
            onNotify("Message copied");
          }}
        >
          <Copy size={13} />
        </button>
      </div>
    </article>
  );
}

function AssistantMessage({
  message,
  runMode,
  canMutate,
  resumingWorkflowId,
  onResumeWorkflow,
  onOpenArtifact,
  onNotify,
}: {
  message: Message;
  runMode: ChatRunMode;
  canMutate: boolean;
  resumingWorkflowId: string | null;
  onResumeWorkflow: (messageId: string, workflowId: string) => void;
  onOpenArtifact: (artifact: Artifact) => void;
  onNotify: (message: string) => void;
}) {
  const [activityOpen, setActivityOpen] = useState(false);
  const toolActivities = message.toolActivities || [];
  const specialistExecutions = message.specialistExecutions || [];
  const handoffs = message.handoffs || [];
  const processTeam = specialistExecutions.length > 0;
  const soloRun = runMode === "solo";
  const dagRun = runMode === "dag";
  const attribution = soloRun
    ? "Solo agent"
    : dagRun
      ? "DAG synthesizer"
    : processTeam
      ? "Synthesizer"
      : "Tandem team";
  const executionSummary = processTeam
    ? dagRun
      ? `${specialistExecutions.length} DAG workers · ${handoffs.length} dependencies`
      : `${specialistExecutions.length} process specialists · ${handoffs.length} handoffs`
    : null;
  const executionReceipt = message.executionReceipt ?? null;
  const proposalArtifacts =
    executionReceipt?.status === "proposal_ready"
      ? proposalArtifactsForMessage(message)
      : [];
  const status = message.failed
    ? "failed"
    : message.cancelled
      ? "cancelled"
      : message.workflowStatus === "running"
        ? "running"
      : message.pending
        ? "running"
        : "completed";
  const canResumeWorkflow =
    canMutate &&
    dagRun &&
    Boolean(message.workflowId) &&
    (message.workflowStatus === "failed" ||
      message.workflowStatus === "interrupted" ||
      message.failed);
  const workflowIsResuming =
    Boolean(message.workflowId) &&
    resumingWorkflowId === message.workflowId;
  const statusLabel =
    status === "failed"
      ? "failed"
      : status === "cancelled"
        ? "cancelled"
        : status === "running"
          ? "working"
          : "";
  const StatusIcon =
    status === "failed"
      ? AlertTriangle
      : status === "cancelled"
        ? Square
        : Check;

  return (
    <article
      className={`message message--assistant message--assistant-${status}`}
    >
      <div className="assistant-avatar" aria-label="Tandem process team">
        <span />
        <span />
      </div>
      <div className="assistant-message-content">
        <div className="message-meta">
          <strong>Tandem</strong>
          <span>· {attribution}</span>
          {executionSummary && (
            <span className="message-process-badge">
              <Cpu size={9} />
              {executionSummary}
            </span>
          )}
          <span>{message.createdAt}</span>
          {statusLabel && (
            <span className={`streaming-label streaming-label--${status}`}>
              {statusLabel}
            </span>
          )}
        </div>
        <div className={`markdown-body ${message.pending ? "markdown-body--streaming" : ""}`}>
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
          {message.pending && <span className="stream-cursor" />}
        </div>
        {executionReceipt && (
          <div
            className={`execution-outcome execution-outcome--${executionReceipt.status}`}
            role="status"
          >
            {executionReceipt.status === "proposal_ready" ? (
              <GitBranch size={13} />
            ) : (
              <Check size={13} />
            )}
            <span>
              {executionReceipt.status === "proposal_ready"
                ? "Proposal ready for approval"
                : "Answer only - no files changed"}
            </span>
          </div>
        )}
        {proposalArtifacts.map((artifact) => (
          <button
            className="artifact-card"
            key={artifact.proposalId || artifact.path}
            onClick={() => onOpenArtifact(artifact)}
          >
            <span className="artifact-icon">
              <GitBranch size={18} />
            </span>
            <span className="artifact-copy">
              <span>{artifact.title}</span>
              <small>{artifact.path}</small>
            </span>
            <span className="artifact-stats">
              <span className="diff-stat diff-stat--add">
                +{artifact.additions}
              </span>
              <span className="diff-stat diff-stat--remove">
                −{artifact.deletions}
              </span>
            </span>
            <span className="artifact-review">
              Review
              <ArrowUpRight size={14} />
            </span>
          </button>
        ))}
        <div className="message-footer">
          <div className="message-sources">
            <span className={`message-run-status message-run-status--${status}`}>
              <StatusIcon size={12} />
              {status === "failed"
                ? message.durationMs === undefined
                  ? "Run failed"
                  : `Failed after ${formatDuration(message.durationMs)}`
                : status === "cancelled"
                  ? "Run cancelled"
                  : status === "running"
                    ? "Working"
                    : message.durationMs === undefined
                      ? "Timing not recorded"
                      : `Completed in ${formatDuration(message.durationMs)}`}
            </span>
            {(message.runId || message.workflowId || processTeam) && (
              <button onClick={() => setActivityOpen((current) => !current)}>
                <History size={12} />
                {activityOpen
                  ? "Hide process activity"
                  : "View process activity"}
                {message.toolCallCount !== undefined
                  ? ` (${message.toolCallCount})`
                  : ""}
              </button>
            )}
            {canResumeWorkflow && message.workflowId && (
              <button
                className="resume-workflow-button"
                aria-label="Resume workflow"
                disabled={workflowIsResuming}
                onClick={() =>
                  onResumeWorkflow(message.id, message.workflowId as string)
                }
              >
                <RotateCcw size={12} />
                {workflowIsResuming ? "Resuming workflow" : "Resume workflow"}
              </button>
            )}
          </div>
          <div className="message-actions">
            <button
              aria-label="Copy response"
              onClick={() => {
                void navigator.clipboard?.writeText(message.content);
                onNotify("Response copied");
              }}
            >
              <Copy size={14} />
            </button>
            <button aria-label="Helpful response">
              <ThumbsUp size={14} />
            </button>
            <button aria-label="Unhelpful response">
              <ThumbsDown size={14} />
            </button>
          </div>
        </div>
        {activityOpen && (
          <div className="message-tool-timeline">
            <div className="message-tool-timeline__head">
              <span>
                <History size={13} />
                {dagRun
                  ? "Workflow and tool activity"
                  : processTeam
                    ? "Process and tool activity"
                    : "Persisted tool activity"}
              </span>
              <small>{message.runId || message.workflowId}</small>
            </div>
            {message.workflowId && (
              <div className="message-workflow-panel">
                <div className="message-workflow-panel__head">
                  <span>
                    <Workflow size={12} />
                    Durable workflow
                  </span>
                  <small>{shortId(message.workflowId)}</small>
                </div>
                <div className="message-workflow-facts">
                  <span>
                    Cursor{" "}
                    <strong>{message.workflowEventSequence || 0}</strong>
                  </span>
                  <span>
                    <strong>{message.workflowEvents?.length || 0}</strong>{" "}
                    retained events
                  </span>
                </div>
                {message.workflowEvents && message.workflowEvents.length > 0 && (
                  <div className="message-workflow-events">
                    {message.workflowEvents.slice(-8).map((event) => (
                      <div key={event.sequence}>
                        <span>#{event.sequence}</span>
                        <strong>{event.type}</strong>
                        <small>{formatWorkflowEventTime(event.createdAt)}</small>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {processTeam && (
              <div className="message-runtime-panel">
                <div className="message-runtime-panel__head">
                  <span>
                    <Cpu size={12} />
                    {dagRun
                      ? "Process-isolated DAG"
                      : "Process-isolated specialists"}
                  </span>
                  <span>
                    {specialistExecutions.length} specialists · {handoffs.length} handoffs
                  </span>
                </div>
                <div className="message-runtime-executions">
                  {specialistExecutions
                    .slice()
                    .sort((left, right) => left.sequence - right.sequence)
                    .map((execution) => (
                      <div
                        className={`message-runtime-execution message-runtime-execution--${execution.status}`}
                        key={execution.id}
                      >
                        <span className="message-runtime-execution__index">
                          {execution.sequence}
                        </span>
                        <span className="message-runtime-execution__copy">
                          <strong>{formatRole(execution.role)}</strong>
                          <small>
                            <span className="runtime-id">{shortId(execution.id)}</span>
                            {execution.pid ? ` · PID ${execution.pid}` : " · PID pending"}
                            {execution.model && (
                              <>
                                {" · "}
                                <span className="runtime-model">{execution.model}</span>
                              </>
                            )}
                            {` · ${execution.toolCallCount} tool${
                              execution.toolCallCount === 1 ? "" : "s"
                            }`}
                          </small>
                          {execution.error && <small className="runtime-error">{execution.error}</small>}
                        </span>
                        <span className={`runtime-status runtime-status--${execution.status}`}>
                          {execution.status}
                        </span>
                      </div>
                    ))}
                </div>
                {handoffs.length > 0 && (
                  <div className="message-handoff-list">
                    <strong>
                      {dagRun ? "Dependency handoffs" : "Sequential handoffs"}
                    </strong>
                    {handoffs
                      .slice()
                      .sort((left, right) => left.sequence - right.sequence)
                      .map((handoff) => (
                        <div className="message-handoff-row" key={handoff.id}>
                          <span>{handoff.sequence}</span>
                          <strong>{formatRole(handoff.producerRole)}</strong>
                          <ArrowRight size={11} />
                          <strong>{formatRole(handoff.consumerRole)}</strong>
                          <small>
                            {handoff.toolCallCount ?? 0} upstream tool
                            {(handoff.toolCallCount ?? 0) === 1 ? "" : "s"}
                          </small>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            )}
            {!toolActivities.length && (
              <p>No tool calls were recorded for this run.</p>
            )}
            {toolActivities
              .slice()
              .sort((left, right) => left.sequence - right.sequence)
              .map((activity) => (
                <article
                  className={`message-tool-entry message-tool-entry--${activity.status}`}
                  key={activity.callId}
                >
                  <header>
                    <span>
                      <strong>{activity.name}</strong>
                      <small>Step {activity.sequence}</small>
                      {activity.executionId && (
                        <small className="runtime-id">
                          {executionLabel(activity.executionId, specialistExecutions)}
                        </small>
                      )}
                    </span>
                    <span className={`tool-status tool-status--${activity.status}`}>
                      {activity.status === "denied" && <ShieldAlert size={9} />}
                      {activity.status}
                    </span>
                  </header>
                  <div className="message-tool-values">
                    <ToolValue label="Arguments" value={activity.arguments} />
                    <ToolValue label="Result" value={activity.result} />
                  </div>
                  {activity.error && (
                    <p
                      className={`tool-error ${
                        activity.status === "denied" ? "tool-error--denied" : ""
                      }`}
                    >
                      {activity.error}
                    </p>
                  )}
                  <footer>
                    {activity.status === "running"
                      ? "In progress"
                      : activity.status === "denied"
                        ? "Blocked by the parent tool policy"
                      : activity.status === "failed"
                        ? activity.durationMs === undefined
                          ? "Stopped before completion"
                          : `Stopped after ${formatDuration(activity.durationMs)}`
                        : activity.durationMs === undefined
                          ? "Duration not recorded"
                          : `${formatDuration(activity.durationMs)} elapsed`}
                  </footer>
                </article>
              ))}
          </div>
        )}
      </div>
    </article>
  );
}

function ToolValue({ label, value }: { label: string; value: unknown }) {
  return (
    <div>
      <small>{label}</small>
      <pre>{formatToolValue(value)}</pre>
    </div>
  );
}

function formatToolValue(value: unknown) {
  if (value === null || value === undefined) return "Not recorded";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "Value could not be displayed";
  }
}

function formatDuration(durationMs: number) {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return "unknown duration";
  }
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.round((durationMs % 60_000) / 1_000);
  return `${minutes}m ${seconds}s`;
}

function formatWorkflowEventTime(createdAt?: string) {
  if (!createdAt) return "time unavailable";
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "time unavailable";
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function formatRole(role: string) {
  if (!role) return "Unknown";
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function shortId(id: string) {
  return id.slice(0, 8);
}

function executionLabel(
  executionId: string,
  executions: Message["specialistExecutions"],
) {
  const execution = executions?.find((item) => item.id === executionId);
  return execution
    ? `${formatRole(execution.role)} · ${shortId(executionId)}`
    : shortId(executionId);
}
