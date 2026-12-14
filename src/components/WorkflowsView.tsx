import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  CalendarClock,
  Check,
  ChevronDown,
  CirclePlay,
  Clock3,
  Cpu,
  Filter,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  TimerReset,
  Workflow as WorkflowIcon,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import type {
  AgentRunRecord,
  RuntimeMeta,
  Workflow,
  WorkflowRunRecord,
  WorkflowStepStatus,
} from "../types";
import type { WorkspaceClient } from "../workspace-client";
import { PageHeader } from "./PageHeader";

type WorkflowRun = {
  id: string;
  runId?: string;
  agentRunId?: string;
  running: boolean;
  status: "running" | "completed" | "failed" | "cancelled";
  steps: Array<{ label: string; status: WorkflowStepStatus }>;
  result?: string;
  error?: string;
};

type WorkflowsViewProps = {
  workspaceClient: WorkspaceClient;
  workflows: Workflow[];
  runtime: RuntimeMeta;
  run?: WorkflowRun;
  canMutate: boolean;
  onToggle: (id: string) => void;
  onRun: (workflow: Workflow) => void;
  onStopRun: () => void;
  onSaveWorkflow: (workflow: Workflow) => void;
  onMenu: () => void;
  onCommand: () => void;
  onNotify: (message: string) => void;
};

type WorkflowDraft = {
  id?: string;
  name: string;
  description: string;
  trigger: string;
  cadence: string;
  steps: string;
  enabled: boolean;
  accent: string;
};

const emptyDraft: WorkflowDraft = {
  name: "",
  description: "",
  trigger: "Manual start",
  cadence: "Runs on demand",
  steps: "",
  enabled: true,
  accent: "#f97316",
};

export function WorkflowsView({
  workspaceClient,
  workflows,
  runtime,
  run,
  canMutate,
  onToggle,
  onRun,
  onStopRun,
  onSaveWorkflow,
  onMenu,
  onCommand,
  onNotify,
}: WorkflowsViewProps) {
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState<"all" | "enabled" | "paused">(
    "all",
  );
  const [selectedId, setSelectedId] = useState(workflows[0]?.id);
  const [draft, setDraft] = useState<WorkflowDraft | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<WorkflowRunRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [aggregateRuns, setAggregateRuns] = useState<WorkflowRunRecord[]>([]);
  const [aggregateLoading, setAggregateLoading] = useState(true);
  const [aggregateError, setAggregateError] = useState("");
  const [traceOpen, setTraceOpen] = useState(false);
  const [trace, setTrace] = useState<AgentRunRecord | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceError, setTraceError] = useState("");
  const selected =
    workflows.find((workflow) => workflow.id === selectedId) || workflows[0];
  const workflowDialog = useDialogFocus({
    open: Boolean(draft) && canMutate,
    onClose: () => setDraft(null),
  });
  const historyDialog = useDialogFocus({
    open: historyOpen && Boolean(selected),
    onClose: () => setHistoryOpen(false),
  });
  const traceDialog = useDialogFocus({
    open: traceOpen,
    onClose: () => setTraceOpen(false),
  });

  useEffect(() => {
    let disposed = false;
    setAggregateLoading(true);
    setAggregateError("");
    void workspaceClient.fetchAllWorkflowRuns(100)
      .then((runs) => {
        if (!disposed) {
          setAggregateRuns((current) => mergeWorkflowRuns(current, runs));
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setAggregateError(
            error instanceof Error
              ? error.message
              : "Workflow run metrics could not be loaded.",
          );
        }
      })
      .finally(() => {
        if (!disposed) setAggregateLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [run?.running, workspaceClient]);

  useEffect(() => {
    if (!historyOpen || !selected) return;
    let disposed = false;
    setHistoryLoading(true);
    setHistoryError("");

    void workspaceClient.fetchWorkflowRuns(selected.id)
      .then((runs) => {
        if (!disposed) {
          setHistory((current) => mergeWorkflowRuns(current, runs));
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setHistoryError(
            error instanceof Error ? error.message : "Run history could not be loaded.",
          );
        }
      })
      .finally(() => {
        if (!disposed) setHistoryLoading(false);
      });

    return () => {
      disposed = true;
    };
  }, [historyOpen, run?.running, selected, workspaceClient]);

  const filtered = useMemo(
    () =>
      workflows.filter((workflow) => {
        const matchesQuery = `${workflow.name} ${workflow.description} ${workflow.trigger}`
          .toLowerCase()
          .includes(query.toLowerCase());
        const matchesState =
          stateFilter === "all" ||
          (stateFilter === "enabled" ? workflow.enabled : !workflow.enabled);
        return matchesQuery && matchesState;
      }),
    [query, stateFilter, workflows],
  );

  const openCreate = (preset?: Partial<WorkflowDraft>) => {
    setDraft({ ...emptyDraft, ...preset });
  };

  const openEdit = (workflow: Workflow) => {
    setDraft({
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      trigger: workflow.trigger,
      cadence: workflow.cadence,
      steps: workflow.steps.join("\n"),
      enabled: workflow.enabled,
      accent: workflow.accent,
    });
  };

  const saveDraft = () => {
    if (!draft || !draft.name.trim()) return;
    const steps = draft.steps
      .split("\n")
      .map((step) => step.trim())
      .filter(Boolean);
    if (!steps.length) return;
    const workflow: Workflow = {
      id: draft.id || crypto.randomUUID(),
      name: draft.name.trim(),
      description:
        draft.description.trim() || "A reusable agent workflow for this workspace.",
      trigger: draft.trigger.trim() || "Manual start",
      cadence: draft.cadence.trim() || "Runs on demand",
      enabled: draft.enabled,
      steps,
      accent: draft.accent,
    };
    onSaveWorkflow(workflow);
    setSelectedId(workflow.id);
    setDraft(null);
    onNotify(draft.id ? "Workflow updated" : "Workflow created");
  };

  const cycleStateFilter = () => {
    setStateFilter((current) =>
      current === "all" ? "enabled" : current === "enabled" ? "paused" : "all",
    );
  };

  const terminalRuns = aggregateRuns.filter(
    (workflowRun) => workflowRun.status !== "running",
  );
  const completedRuns = terminalRuns.filter(
    (workflowRun) => workflowRun.status === "completed",
  );
  const aggregateSuccessRate = terminalRuns.length
    ? Math.round((completedRuns.length / terminalRuns.length) * 100)
    : null;
  const traceSpecialists = trace?.specialistExecutions || [];
  const traceHandoffs = trace?.handoffs || [];
  const traceDeniedTools =
    trace?.traces.filter((toolTrace) => toolTrace.status === "denied").length ||
    0;

  const openTrace = async (agentRunId: string) => {
    setTraceOpen(true);
    setTrace(null);
    setTraceError("");
    setTraceLoading(true);
    try {
      setTrace(await workspaceClient.fetchAgentRun(agentRunId));
    } catch (error) {
      setTraceError(
        error instanceof Error ? error.message : "The agent trace could not be loaded.",
      );
    } finally {
      setTraceLoading(false);
    }
  };

  return (
    <section className="page-view workflows-view">
      <PageHeader
        section="Automations"
        title="Workflows"
        readOnly={!canMutate}
        onMenu={onMenu}
        onCommand={onCommand}
        onSearch={() => document.getElementById("workflow-search")?.focus()}
        actions={canMutate ? (
          <button className="primary-button" onClick={() => openCreate()}>
            <Plus size={16} />
            New workflow
          </button>
        ) : undefined}
      />

      <div className="page-scroll">
        <div className="page-container">
          <div className="page-title-row">
            <div>
              <span className="eyebrow">Autonomous operations</span>
              <h1>Workflows</h1>
              <p>Turn recurring work into reliable, reviewable agent runs.</p>
            </div>
            <div className="health-summary">
              <span
                className={`health-dot ${
                  runtime.mode === "live" && runtime.health === "reachable"
                    ? ""
                    : "health-dot--attention"
                }`}
              />
              <div>
                <strong>
                  {runtime.mode === "live"
                    ? `${runtime.providerLabel || "Model"} runtime`
                    : "Demo runtime"}
                </strong>
                <small>
                  {workflows.filter((workflow) => workflow.enabled).length} enabled ·{" "}
                  {aggregateRuns.length} recorded run
                  {aggregateRuns.length === 1 ? "" : "s"}
                </small>
              </div>
            </div>
          </div>

          <div className="workflow-stats">
            <div className="stat-block">
              <span className="stat-icon stat-icon--orange">
                <Zap size={18} />
              </span>
              <div>
                <small>Configured workflows</small>
                <strong>{workflows.length}</strong>
                <span>{filtered.length} in the current view</span>
              </div>
            </div>
            <div className="stat-block">
              <span className="stat-icon stat-icon--teal">
                <Check size={18} />
              </span>
              <div>
                <small>Average success</small>
                <strong>
                  {aggregateLoading
                    ? "Loading"
                    : aggregateError
                      ? "Unavailable"
                      : aggregateSuccessRate === null
                        ? "No data"
                        : `${aggregateSuccessRate}%`}
                </strong>
                <span>
                  {terminalRuns.length
                    ? `${completedRuns.length}/${terminalRuns.length} terminal runs completed`
                    : "No terminal workflow runs recorded"}
                </span>
              </div>
            </div>
            <div className="stat-block">
              <span className="stat-icon stat-icon--blue">
                <Clock3 size={18} />
              </span>
              <div>
                <small>Automated steps</small>
                <strong>
                  {workflows.reduce(
                    (total, workflow) => total + workflow.steps.length,
                    0,
                  )}
                </strong>
                <span>Across enabled and paused workflows</span>
              </div>
            </div>
          </div>

          <div className="workflow-toolbar">
            <div className="page-search">
              <Search size={15} />
              <input
                id="workflow-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search workflows"
              />
            </div>
            <button className="quiet-button" onClick={cycleStateFilter}>
              <Filter size={15} />
              {stateFilter === "all"
                ? "All states"
                : stateFilter === "enabled"
                  ? "Enabled"
                  : "Paused"}
              <ChevronDown size={13} />
            </button>
          </div>

          <div className="workflow-layout">
            <div className="workflow-list">
              <div className="list-heading">
                <span>Workflow</span>
                <span>Trigger</span>
                <span>Last run</span>
                <span>Status</span>
              </div>
              {filtered.map((workflow) => {
                const metrics = workflowMetrics(workflow.id, aggregateRuns);
                return (
                  <div
                    className={`workflow-row ${
                      selected?.id === workflow.id ? "workflow-row--selected" : ""
                    }`}
                    key={workflow.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedId(workflow.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        setSelectedId(workflow.id);
                      }
                    }}
                  >
                    <span className="workflow-name">
                      <span className="workflow-icon" style={{ color: workflow.accent }}>
                        <WorkflowIcon size={17} />
                      </span>
                      <span>
                        <strong>{workflow.name}</strong>
                        <small>{workflow.description}</small>
                      </span>
                    </span>
                    <span className="workflow-trigger">
                      <strong>{workflow.trigger}</strong>
                      <small>{workflow.cadence}</small>
                    </span>
                    <span className="workflow-last-run">
                      {metrics.lastRun
                        ? formatRunTime(metrics.lastRun.startedAt)
                        : "No runs recorded"}
                      <small>
                        {metrics.successRate === null
                          ? "No completed history"
                          : `${metrics.successRate}% success from ${metrics.terminalRuns} run${
                              metrics.terminalRuns === 1 ? "" : "s"
                            }`}
                      </small>
                    </span>
                    <span className="workflow-state">
                      <button
                        className={`toggle-switch ${
                          workflow.enabled ? "toggle-switch--on" : ""
                        }`}
                        onClick={(event) => {
                          event.stopPropagation();
                          onToggle(workflow.id);
                        }}
                        aria-label={`${workflow.enabled ? "Disable" : "Enable"} ${
                          workflow.name
                        }`}
                        disabled={!canMutate}
                      >
                        <span />
                      </button>
                      <button
                        className="workflow-more"
                        onClick={(event) => {
                          event.stopPropagation();
                          openEdit(workflow);
                        }}
                        aria-label={`Edit ${workflow.name}`}
                        disabled={!canMutate}
                      >
                        <MoreHorizontal size={16} />
                      </button>
                    </span>
                  </div>
                );
              })}
              {!filtered.length && (
                <div className="empty-list">
                  <Search size={20} />
                  <strong>No workflows found</strong>
                  <span>Try a different name, trigger, or state.</span>
                </div>
              )}
            </div>

            {selected && (
              <aside className="workflow-inspector">
                <div className="inspector-head">
                  <span className="inspector-icon" style={{ color: selected.accent }}>
                    <WorkflowIcon size={19} />
                  </span>
                  <div>
                    <span>Selected workflow</span>
                    <h2>{selected.name}</h2>
                  </div>
                  <button
                    className="icon-button"
                    aria-label="Edit workflow"
                    onClick={() => openEdit(selected)}
                    disabled={!canMutate}
                  >
                    <Pencil size={16} />
                  </button>
                </div>
                <p className="inspector-description">{selected.description}</p>

                <div className="inspector-meta">
                  <div>
                    <CalendarClock size={15} />
                    <span>
                      <small>Trigger</small>
                      <strong>{selected.trigger}</strong>
                    </span>
                  </div>
                  <div>
                    <TimerReset size={15} />
                    <span>
                      <small>Schedule</small>
                      <strong>{selected.cadence}</strong>
                    </span>
                  </div>
                </div>

                <div className="workflow-steps">
                  <div>
                    <strong>Run sequence</strong>
                    <small>{selected.steps.length} automated steps</small>
                  </div>
                  {selected.steps.map((step, index) => {
                    const liveStep =
                      run?.id === selected.id ? run.steps[index] : undefined;
                    const status = liveStep?.status || "queued";
                    return (
                      <div
                        className={`workflow-step workflow-step--${status}`}
                        key={step}
                      >
                        <span className="step-index">
                          {status === "completed" ? (
                            <Check size={12} />
                          ) : status === "failed" || status === "cancelled" ? (
                            <X size={11} />
                          ) : status === "running" ? (
                            <LoaderCircle className="spin" size={11} />
                          ) : (
                            index + 1
                          )}
                        </span>
                        <span>
                          <strong>{step}</strong>
                          <small>
                            {run?.id === selected.id && status === "running"
                              ? "Running now"
                              : run?.id === selected.id && status === "completed"
                                ? "Complete"
                                : run?.id === selected.id && status === "failed"
                                  ? "Failed"
                                  : run?.id === selected.id &&
                                      status === "cancelled"
                                    ? "Cancelled"
                                    : "Ready"}
                          </small>
                        </span>
                      </div>
                    );
                  })}
                </div>

                {run?.id === selected.id &&
                  (run.result || run.error || run.status !== "running") && (
                  <div
                    className={`workflow-result workflow-result--${run.status}`}
                  >
                    {run.status === "completed" ? (
                      <Sparkles size={15} />
                    ) : (
                      <AlertTriangle size={15} />
                    )}
                    <div>
                      <strong>
                        {run.status === "completed"
                          ? "Run complete"
                          : run.status === "cancelled"
                            ? "Run cancelled"
                            : "Run failed"}
                      </strong>
                      <span>
                        {run.error ||
                          run.result ||
                          (run.status === "cancelled"
                            ? "The workflow was stopped before all steps finished."
                            : "No result was recorded.")}
                      </span>
                    </div>
                  </div>
                )}

                <div className="inspector-actions">
                  <button
                    className="primary-button"
                    disabled={!canMutate || Boolean(run?.running)}
                    onClick={() => onRun(selected)}
                    title={canMutate ? undefined : "Viewer access is read-only"}
                  >
                    {run?.running && run.id === selected.id ? (
                      <>
                        <span className="button-spinner" />
                        Running
                      </>
                    ) : (
                      <>
                        <Play size={15} fill="currentColor" />
                        Run now
                      </>
                    )}
                  </button>
                  {run?.running && run.id === selected.id && (
                    <button
                      className="quiet-button"
                      onClick={onStopRun}
                      title="Stop this workflow"
                    >
                      <Square size={13} fill="currentColor" />
                      Stop
                    </button>
                  )}
                  <button
                    className="quiet-button"
                    onClick={() => openEdit(selected)}
                    disabled={!canMutate}
                  >
                    <Pencil size={14} />
                    Edit
                  </button>
                </div>

                <button
                  className="activity-link"
                  onClick={() => setHistoryOpen(true)}
                >
                  <Activity size={15} />
                  View run history
                  <ArrowRight size={14} />
                </button>
              </aside>
            )}
          </div>

          <div className="automation-banner">
            <div className="automation-orbit">
              <CirclePlay size={22} />
            </div>
            <div>
              <span className="eyebrow">Suggested automation</span>
              <strong>Turn your weekly analytics review into a workflow</strong>
              <p>
                Pull metrics, compare anomalies, and prepare a review brief every Friday.
              </p>
            </div>
            <button
              className="quiet-button"
              disabled={!canMutate}
              onClick={() =>
                openCreate({
                  name: "Weekly analytics review",
                  description:
                    "Pulls current metrics, compares anomalies, and prepares a review brief.",
                  trigger: "Every Friday",
                  cadence: "16:00 Asia/Shanghai",
                  steps:
                    "Pull the current analytics snapshot\nCompare the week against expected ranges\nSummarize anomalies and likely causes\nDraft a review brief for approval",
                  accent: "#0d9488",
                })
              }
            >
              Create draft
              <ArrowRight size={14} />
            </button>
          </div>
        </div>
      </div>

      {draft && canMutate && (
        <div className="modal-backdrop" onMouseDown={() => setDraft(null)}>
          <div
            ref={workflowDialog.dialogRef}
            className="modal create-agent-modal workflow-editor-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="workflow-editor-title"
            tabIndex={-1}
            onKeyDown={workflowDialog.handleDialogKeyDown}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <span className="eyebrow">
                  {draft.id ? "Update automation" : "New automation"}
                </span>
                <h2 id="workflow-editor-title">
                  {draft.id ? "Edit workflow" : "Create a workflow"}
                </h2>
              </div>
              <button
                className="icon-button"
                onClick={() => setDraft(null)}
                aria-label="Close workflow editor"
              >
                <X size={18} />
              </button>
            </header>
            <label>
              <span>Workflow name</span>
              <input
                data-autofocus
                value={draft.name}
                onChange={(event) =>
                  setDraft({ ...draft, name: event.target.value })
                }
                placeholder="e.g. Release readiness"
              />
            </label>
            <label>
              <span>What should this workflow accomplish?</span>
              <textarea
                rows={2}
                value={draft.description}
                onChange={(event) =>
                  setDraft({ ...draft, description: event.target.value })
                }
                placeholder="Describe the recurring outcome and guardrails."
              />
            </label>
            <div className="workflow-editor-grid">
              <label>
                <span>Trigger</span>
                <input
                  value={draft.trigger}
                  onChange={(event) =>
                    setDraft({ ...draft, trigger: event.target.value })
                  }
                  placeholder="Manual start"
                />
              </label>
              <label>
                <span>Schedule or cadence</span>
                <input
                  value={draft.cadence}
                  onChange={(event) =>
                    setDraft({ ...draft, cadence: event.target.value })
                  }
                  placeholder="Runs on demand"
                />
              </label>
            </div>
            <label>
              <span>Run sequence (one step per line)</span>
              <textarea
                rows={5}
                value={draft.steps}
                onChange={(event) =>
                  setDraft({ ...draft, steps: event.target.value })
                }
                placeholder={
                  "Inspect the current project\nImplement the requested change\nRun focused verification\nPrepare a review summary"
                }
              />
            </label>
            <label className="workflow-enabled-row">
              <span>
                <strong>Enabled</strong>
                <small>Allow this workflow to run from triggers or manual start.</small>
              </span>
              <button
                className={`toggle-switch ${
                  draft.enabled ? "toggle-switch--on" : ""
                }`}
                onClick={() =>
                  setDraft({ ...draft, enabled: !draft.enabled })
                }
                type="button"
              >
                <span />
              </button>
            </label>
            <div className="modal-actions">
              <button className="quiet-button" onClick={() => setDraft(null)}>
                Cancel
              </button>
              <button
                className="primary-button"
                disabled={!draft.name.trim() || !draft.steps.trim()}
                onClick={saveDraft}
              >
                {draft.id ? "Save workflow" : "Create workflow"}
              </button>
            </div>
          </div>
        </div>
      )}

      {historyOpen && selected && (
        <div className="modal-backdrop" onMouseDown={() => setHistoryOpen(false)}>
          <div
            ref={historyDialog.dialogRef}
            className="modal workflow-history-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="workflow-history-title"
            tabIndex={-1}
            onKeyDown={historyDialog.handleDialogKeyDown}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <span className="eyebrow">Durable run records</span>
                <h2 id="workflow-history-title">{selected.name} history</h2>
              </div>
              <button
                className="icon-button"
                onClick={() => setHistoryOpen(false)}
                aria-label="Close run history"
              >
                <X size={18} />
              </button>
            </header>
            <div className="workflow-history-list">
              {historyLoading && (
                <div className="history-state">
                  <LoaderCircle className="spin" size={18} />
                  <span>Loading run records...</span>
                </div>
              )}
              {!historyLoading && historyError && (
                <div className="history-state history-state--error">
                  <AlertTriangle size={18} />
                  <span>{historyError}</span>
                </div>
              )}
              {!historyLoading && !historyError && history.length === 0 && (
                <div className="history-state">
                  <Activity size={18} />
                  <strong>No runs recorded yet</strong>
                  <span>Run this workflow to create the first durable record.</span>
                </div>
              )}
              {!historyLoading &&
                !historyError &&
                history.map((historyRun) => (
                  <article className="workflow-history-card" key={historyRun.id}>
                    <header>
                      <span
                        className={`history-status history-status--${historyRun.status}`}
                      >
                        {historyRun.status}
                      </span>
                      <time>{formatRunTime(historyRun.startedAt)}</time>
                    </header>
                    <div className="workflow-history-meta">
                      <span>Trigger: {historyRun.trigger}</span>
                      <span>
                        {
                          historyRun.steps.filter(
                            (step) => step.status === "completed",
                          ).length
                        }
                        /{historyRun.steps.length} steps complete
                      </span>
                    </div>
                    {historyRun.result && <p>{historyRun.result}</p>}
                    <footer>
                      <span>Started {formatRunTime(historyRun.startedAt)}</span>
                      <span>
                        {historyRun.completedAt
                          ? `Ended ${formatRunTime(historyRun.completedAt)}`
                          : "In progress"}
                      </span>
                      {historyRun.agentRunId && (
                        <button
                          className="history-trace-button"
                          onClick={() => void openTrace(historyRun.agentRunId!)}
                        >
                          <Bot size={13} />
                          Open agent trace
                        </button>
                      )}
                    </footer>
                  </article>
                ))}
            </div>
          </div>
        </div>
      )}

      {traceOpen && (
        <div className="modal-backdrop" onMouseDown={() => setTraceOpen(false)}>
          <div
            ref={traceDialog.dialogRef}
            className="modal agent-trace-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="agent-trace-title"
            tabIndex={-1}
            onKeyDown={traceDialog.handleDialogKeyDown}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <span className="eyebrow">Persisted execution evidence</span>
                <h2 id="agent-trace-title">Process agent trace</h2>
              </div>
              <button
                className="icon-button"
                onClick={() => setTraceOpen(false)}
                aria-label="Close agent trace"
              >
                <X size={18} />
              </button>
            </header>
            <div className="agent-trace-body">
              {traceLoading && (
                <div className="history-state">
                  <LoaderCircle className="spin" size={18} />
                  <span>Loading persisted run...</span>
                </div>
              )}
              {!traceLoading && traceError && (
                <div className="history-state history-state--error">
                  <AlertTriangle size={18} />
                  <span>{traceError}</span>
                </div>
              )}
              {!traceLoading && !traceError && trace && (
                <>
                  <div className="agent-trace-summary">
                    <div>
                      <small>Provider</small>
                      <strong>{trace.provider}</strong>
                    </div>
                    <div>
                      <small>Model</small>
                      <strong>{trace.model}</strong>
                    </div>
                    <div>
                      <small>Status</small>
                      <span
                        className={`history-status history-status--${trace.status}`}
                      >
                        {trace.status}
                      </span>
                    </div>
                    <div>
                      <small>Tool calls</small>
                      <strong>{trace.toolCallCount}</strong>
                    </div>
                  </div>
                  <div className="agent-trace-times">
                    <span>Started {formatRunTime(trace.startedAt)}</span>
                    <span>
                      {trace.completedAt
                        ? `Completed ${formatRunTime(trace.completedAt)}`
                        : "Not completed"}
                    </span>
                  </div>
                  <div className="agent-trace-runtime-bar">
                    <span>
                      <Cpu size={13} />
                      Process-isolated DAG
                    </span>
                    <strong>
                      {traceSpecialists.length} specialists · {traceHandoffs.length}{" "}
                      handoffs · {traceDeniedTools} denied
                    </strong>
                  </div>
                  <TraceTextBlock label="Input" value={trace.input} />
                  <TraceTextBlock label="Result" value={trace.result} />
                  {trace.error && (
                    <TraceTextBlock label="Error" value={trace.error} error />
                  )}
                  <div className="agent-trace-section">
                    <div className="agent-trace-section__head">
                      <strong>Specialist process timeline</strong>
                      <span>
                        {traceSpecialists.length} recorded execution
                        {traceSpecialists.length === 1 ? "" : "s"}
                      </span>
                    </div>
                    {!traceSpecialists.length && (
                      <div className="history-state">
                        <Cpu size={18} />
                        <span>No specialist process records were persisted.</span>
                      </div>
                    )}
                    {traceSpecialists
                      .slice()
                      .sort((left, right) => left.sequence - right.sequence)
                      .map((execution) => (
                        <article
                          className={`agent-trace-execution agent-trace-execution--${execution.status}`}
                          key={execution.id}
                        >
                          <header>
                            <span>
                              <span className="agent-trace-sequence">
                                {execution.sequence}
                              </span>
                              <span>
                                <strong>{formatRole(execution.role)}</strong>
                                <small>
                                  <span className="runtime-id">
                                    {shortId(execution.id)}
                                  </span>
                                  {execution.pid
                                    ? ` · PID ${execution.pid}`
                                    : " · PID not recorded"}
                                </small>
                              </span>
                            </span>
                            <span
                              className={`history-status history-status--${execution.status}`}
                            >
                              {execution.status}
                            </span>
                          </header>
                          <div className="agent-trace-execution__facts">
                            <span>
                              <small>Provider</small>
                              <strong>{execution.provider || trace.provider}</strong>
                            </span>
                            <span>
                              <small>Model</small>
                              <strong>{execution.model || trace.model}</strong>
                            </span>
                            <span>
                              <small>Tool calls</small>
                              <strong>{execution.toolCallCount}</strong>
                            </span>
                            <span>
                              <small>Started</small>
                              <strong>{formatRunTime(execution.startedAt)}</strong>
                            </span>
                          </div>
                          {execution.error && (
                            <div className="agent-trace-execution__error">
                              <AlertTriangle size={12} />
                              <span>{execution.error}</span>
                            </div>
                          )}
                          <details className="agent-trace-disclosure">
                            <summary>Specialist output</summary>
                            <pre>{execution.output || "No output was recorded."}</pre>
                          </details>
                        </article>
                      ))}
                  </div>
                  <div className="agent-trace-section">
                    <div className="agent-trace-section__head">
                      <strong>Sequential handoffs</strong>
                      <span>
                        {traceHandoffs.length} persisted handoff
                        {traceHandoffs.length === 1 ? "" : "s"}
                      </span>
                    </div>
                    {!traceHandoffs.length && (
                      <div className="history-state">
                        <ArrowRight size={18} />
                        <span>No specialist handoffs were persisted.</span>
                      </div>
                    )}
                    {traceHandoffs
                      .slice()
                      .sort((left, right) => left.sequence - right.sequence)
                      .map((handoff) => (
                        <article className="agent-trace-handoff" key={handoff.id}>
                          <header>
                            <span className="agent-trace-sequence">
                              {handoff.sequence}
                            </span>
                            <strong>{formatRole(handoff.producerRole)}</strong>
                            <ArrowRight size={12} />
                            <strong>{formatRole(handoff.consumerRole)}</strong>
                            <small>
                              {handoff.toolCallCount ?? 0} upstream tool
                              {(handoff.toolCallCount ?? 0) === 1 ? "" : "s"}
                            </small>
                          </header>
                          <pre>
                            {handoff.preview ||
                              handoff.payload?.output ||
                              "No handoff preview was recorded."}
                          </pre>
                        </article>
                      ))}
                  </div>
                  <div className="agent-trace-tools">
                    <div className="agent-trace-tools__head">
                      <strong>Tool timeline</strong>
                      <span>
                        {trace.traces.length} call
                        {trace.traces.length === 1 ? "" : "s"} persisted
                      </span>
                    </div>
                    {!trace.traces.length && (
                      <div className="history-state">
                        <Activity size={18} />
                        <span>No tool calls were recorded for this run.</span>
                      </div>
                    )}
                    {trace.traces.map((toolTrace) => (
                      <article
                        className={`agent-trace-entry agent-trace-entry--${toolTrace.status}`}
                        key={toolTrace.callId}
                      >
                        <header>
                          <span>
                            <strong>{toolTrace.name}</strong>
                            <small>Step {toolTrace.sequence}</small>
                            {toolTrace.executionId && (
                              <small className="runtime-id">
                                {executionLabel(
                                  toolTrace.executionId,
                                  traceSpecialists,
                                )}
                              </small>
                            )}
                          </span>
                          <span
                            className={`history-status history-status--${toolTrace.status}`}
                          >
                            {toolTrace.status === "denied" && (
                              <ShieldAlert size={9} />
                            )}
                            {toolTrace.status}
                          </span>
                        </header>
                        <div className="agent-trace-grid">
                          <TraceValue
                            label="Arguments"
                            value={toolTrace.arguments}
                          />
                          <TraceValue label="Result" value={toolTrace.result} />
                        </div>
                        {toolTrace.error && (
                          <TraceTextBlock
                            label="Tool error"
                            value={toolTrace.error}
                            error
                          />
                        )}
                        <footer>
                          <span>
                            Started {formatRunTime(toolTrace.startedAt)}
                          </span>
                          <span>
                            {toolTrace.completedAt
                              ? `Finished ${formatRunTime(toolTrace.completedAt)}`
                              : "Incomplete"}
                          </span>
                        </footer>
                      </article>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export type { WorkflowRun };

function mergeWorkflowRuns(
  current: WorkflowRunRecord[],
  incoming: WorkflowRunRecord[],
) {
  const byId = new Map(current.map((run) => [run.id, run]));
  for (const run of incoming) {
    const existing = byId.get(run.id);
    if (
      !existing ||
      existing.status === "running" ||
      run.status !== "running"
    ) {
      byId.set(run.id, run);
    }
  }
  return [...byId.values()].sort(
    (left, right) =>
      new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime(),
  );
}

function formatRunTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function workflowMetrics(workflowId: string, runs: WorkflowRunRecord[]) {
  const matching = runs
    .filter((run) => run.workflowId === workflowId)
    .sort(
      (left, right) =>
        new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime(),
    );
  const terminalRuns = matching.filter((run) => run.status !== "running");
  const completedRuns = terminalRuns.filter(
    (run) => run.status === "completed",
  );
  return {
    lastRun: matching[0] || null,
    terminalRuns: terminalRuns.length,
    successRate:
      terminalRuns.length > 0
        ? Math.round((completedRuns.length / terminalRuns.length) * 100)
        : null,
  };
}

function TraceTextBlock({
  label,
  value,
  error = false,
}: {
  label: string;
  value: string | null;
  error?: boolean;
}) {
  return (
    <div className={`agent-trace-text ${error ? "agent-trace-text--error" : ""}`}>
      <strong>{label}</strong>
      <pre>{value || "Not recorded"}</pre>
    </div>
  );
}

function TraceValue({ label, value }: { label: string; value: unknown }) {
  return (
    <div>
      <small>{label}</small>
      <pre>{formatTraceValue(value)}</pre>
    </div>
  );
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
  executions: AgentRunRecord["specialistExecutions"],
) {
  const execution = executions.find((item) => item.id === executionId);
  return execution
    ? `${formatRole(execution.role)} · ${shortId(executionId)}`
    : shortId(executionId);
}

function formatTraceValue(value: unknown) {
  if (value === null || value === undefined) return "Not recorded";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "Value could not be displayed";
  }
}
