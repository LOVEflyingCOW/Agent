import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronRight,
  Circle,
  Clock3,
  Cpu,
  GitBranch,
  MoreHorizontal,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import type { Agent, ChatRunOptions, Task } from "../types";

type AgentPanelProps = {
  agents: Agent[];
  tasks: Task[];
  runOptions?: ChatRunOptions;
  running: boolean;
  open: boolean;
  canMutate: boolean;
  onClose: () => void;
  onOpenAgents: () => void;
  onOpenArtifact: () => void;
  onOpenApprovalSettings: () => void;
  requireApproval: boolean;
};

export function AgentPanel({
  agents,
  tasks,
  runOptions,
  running,
  open,
  canMutate,
  onClose,
  onOpenAgents,
  onOpenArtifact,
  onOpenApprovalSettings,
  requireApproval,
}: AgentPanelProps) {
  const done = tasks.filter((task) => task.status === "done").length;
  const failed = tasks.some((task) => task.status === "failed");
  const cancelled =
    !failed && tasks.some((task) => task.status === "cancelled");
  const progress = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
  const soloRun = runOptions?.agentMode === "solo";
  const dagRun = runOptions?.agentMode === "dag";
  const graph = dagRun ? runOptions?.taskGraph : undefined;
  const visibleAgents = soloRun
    ? agents.filter((agent) => agent.id === "coordinator" || agent.id === "coder")
    : dagRun
      ? agents.filter((agent) =>
          graph?.nodes.some((node) => node.role === agent.id),
        )
      : agents.filter((agent) =>
          ["researcher", "coder", "reviewer", "synthesizer"].includes(agent.id),
        );
  const runStatus = failed
    ? "Run failed"
    : cancelled
      ? "Run cancelled"
      : progress === 100
      ? "Run complete"
      : running
        ? soloRun
          ? "Solo agent working"
            : dagRun
              ? "DAG workflow executing"
              : "Team executing"
        : "Ready for next run";

  return (
    <>
      <aside className={`agent-panel ${open ? "agent-panel--open" : ""}`}>
        <div className="agent-panel__header">
          <div>
            <span className="eyebrow">
              {soloRun
                ? "Focused run"
                : dagRun
                  ? "Dependency workflow"
                  : "Live orchestration"}
            </span>
            <h2>{soloRun ? "Solo agent" : dagRun ? "DAG workflow" : "Agent team"}</h2>
          </div>
          <button className="icon-button" aria-label="Agent panel options">
            <MoreHorizontal size={18} />
          </button>
          <button className="icon-button agent-panel__close" onClick={onClose} aria-label="Close team">
            <ChevronRight size={18} />
          </button>
        </div>

        <div className="team-health">
          <div className="health-ring" style={{ "--progress": `${progress * 3.6}deg` } as React.CSSProperties}>
            <span>{progress}%</span>
          </div>
          <div>
            <strong>{runStatus}</strong>
            <small>
              {done} of {tasks.length} tasks · {visibleAgents.length}{" "}
              {soloRun ? "agents" : "specialists"}
            </small>
          </div>
          <div
            className={`live-pill ${
              failed
                ? "live-pill--failed"
                : cancelled
                  ? "live-pill--cancelled"
                  : ""
            }`}
          >
            <span />
            {failed ? "Failed" : cancelled ? "Stopped" : "Live"}
          </div>
        </div>

        <div className="agent-panel__scroll">
          <div className="panel-section-heading">
            <span>
              {soloRun
                ? "Agents"
                : dagRun
                  ? "Workflow workers"
                  : "Process specialists"}
            </span>
            <button onClick={onOpenAgents}>
              <Users size={13} />
              Manage
            </button>
          </div>
          <div className="agent-list">
            {visibleAgents.map((agent) => {
              const activity =
                agent.status === "working"
                  ? dagRun
                    ? "Running one or more DAG nodes"
                    : "Running in isolated process"
                  : agent.status === "queued"
                    ? "Waiting for handoff"
                    : agent.status === "idle"
                      ? "Available"
                      : agent.status === "failed"
                        ? "Process failed"
                        : agent.status === "cancelled"
                          ? "Run cancelled"
                          : "Execution complete";
              return (
                <button
                  className={`agent-row agent-row--${agent.status}`}
                  key={agent.id}
                  onClick={onOpenAgents}
                  title={agent.error || undefined}
                >
                  <span className="agent-avatar" style={{ background: agent.color }}>
                    {agent.name.slice(0, 1)}
                    <span className={`agent-state agent-state--${agent.status}`} />
                  </span>
                  <span className="agent-copy">
                    <span>
                      <strong>{agent.name}</strong>
                      <small>{agent.role}</small>
                    </span>
                    <small className="agent-activity">{activity}</small>
                    {(agent.executionId || agent.pid || agent.model) && (
                      <small className="agent-runtime-meta">
                        <Cpu size={9} />
                        {agent.pid ? `PID ${agent.pid}` : "PID pending"}
                        {agent.executionId
                          ? ` · ${agent.executionId.slice(0, 8)}`
                          : ""}
                        {typeof agent.toolCallCount === "number"
                          ? ` · ${agent.toolCallCount} tool${
                              agent.toolCallCount === 1 ? "" : "s"
                            }`
                          : ""}
                        {` · ${agent.model}`}
                      </small>
                    )}
                    {agent.error && (
                      <small className="agent-runtime-error">{agent.error}</small>
                    )}
                  </span>
                  <ChevronRight size={14} />
                </button>
              );
            })}
          </div>

          {dagRun && graph && (
            <div className="dag-summary">
              <GitBranch size={15} />
              <span>
                <strong>{graph.name}</strong>
                <small>
                  {graph.nodes.length} nodes · up to {graph.maxConcurrency}{" "}
                  concurrent ·{" "}
                  {graph.depth ||
                    Math.max(0, ...graph.nodes.map((node) => node.depth || 0))}{" "}
                  levels
                </small>
              </span>
            </div>
          )}

          {!soloRun && (
            <div className="agent-process-note">
              <ShieldCheck size={14} />
              <span>
                <strong>Parent-owned tools</strong>
                <small>
                  {dagRun
                    ? "Each node runs in an isolated worker while the parent owns credentials and persistence."
                    : "Credentials and repository access stay outside the workers."}
                </small>
              </span>
            </div>
          )}

          <div className="panel-section-heading task-heading">
            <span>{dagRun ? "Task graph" : "Task plan"}</span>
            <span className="task-count">
              {done}/{tasks.length}
            </span>
          </div>
          <div className="task-list">
            {tasks.map((task, index) => {
              const owner = agents.find((agent) => agent.id === task.owner);
              return (
                <div className={`task-row task-row--${task.status}`} key={task.id}>
                  <div className="task-rail">
                    <span className="task-node">
                      {task.status === "done" ? (
                        <Check size={11} strokeWidth={3} />
                      ) : task.status === "failed" ? (
                        <AlertTriangle size={9} />
                      ) : task.status === "cancelled" ? (
                        <X size={9} strokeWidth={3} />
                      ) : task.status === "working" ? (
                        <span className="task-spinner" />
                      ) : (
                        <Circle size={8} />
                      )}
                    </span>
                    {index < tasks.length - 1 && <span className="task-line" />}
                  </div>
                  <div className="task-copy">
                    <span>{task.title}</span>
                    <small>
                      {task.status === "working" ? (
                        <>
                          <Activity size={11} />
                          {owner?.name || "Agent"} is working
                        </>
                      ) : (
                        <>
                          {owner?.name || "Agent"} ·{" "}
                          {task.status === "done"
                            ? "Complete"
                            : task.status === "failed"
                              ? "Failed"
                              : task.status === "cancelled"
                                ? "Cancelled"
                                : "Queued"}
                        </>
                      )}
                    </small>
                    {dagRun && (
                      <small className="task-graph-meta">
                        <GitBranch size={10} />
                        {task.depth ? `Level ${task.depth}` : "Root"}
                        {task.dependsOn?.length
                          ? ` · after ${task.dependsOn.join(", ")}`
                          : " · no dependencies"}
                        {task.attempt
                          ? ` · attempt ${task.attempt}`
                          : ""}
                      </small>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <button className="plan-graph-button" onClick={onOpenArtifact}>
            <GitBranch size={15} />
            <span>
              <strong>Review output</strong>
              <small>Inspect the latest diff</small>
            </span>
            <ArrowUpRight size={15} />
          </button>
        </div>

        <div className="agent-panel__footer">
          <div>
            <ShieldCheck size={15} />
            <span>
              <strong>Approval gate {requireApproval ? "on" : "off"}</strong>
              <small>
                {requireApproval
                  ? "Code changes require review"
                  : "Reviewed changes apply directly"}
              </small>
            </span>
          </div>
          <button
            onClick={onOpenApprovalSettings}
            aria-label="Approval settings"
            disabled={!canMutate}
            title={canMutate ? undefined : "Viewer access is read-only"}
          >
            <ChevronRight size={15} />
          </button>
        </div>
      </aside>
      {open && <button className="panel-backdrop" onClick={onClose} aria-label="Close team" />}
    </>
  );
}
