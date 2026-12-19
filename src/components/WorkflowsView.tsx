import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Check,
  ChevronDown,
  CirclePlay,
  Clock3,
  Filter,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  Search,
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
  Workflow,
  WorkflowRunRecord,
} from "../types";
import { PageHeader } from "./PageHeader";
import { AgentTraceDialog } from "./workflows/AgentTraceDialog";
import { WorkflowEditorDialog } from "./workflows/WorkflowEditorDialog";
import { WorkflowHistoryDialog } from "./workflows/WorkflowHistoryDialog";
import {
  draftFromWorkflow,
  emptyDraft,
  formatRunTime,
  mergeWorkflowRuns,
  workflowMetrics,
  type WorkflowDraft,
  type WorkflowsViewProps,
} from "./workflows/model";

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
    setDraft(draftFromWorkflow(workflow));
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
        <WorkflowEditorDialog
          draft={draft}
          dialog={workflowDialog}
          onClose={() => setDraft(null)}
          onChange={setDraft}
          onSave={saveDraft}
        />
      )}

      {historyOpen && selected && (
        <WorkflowHistoryDialog
          workflow={selected}
          history={history}
          loading={historyLoading}
          error={historyError}
          dialog={historyDialog}
          onClose={() => setHistoryOpen(false)}
          onOpenTrace={(agentRunId) => void openTrace(agentRunId)}
        />
      )}

      {traceOpen && (
        <AgentTraceDialog
          trace={trace}
          loading={traceLoading}
          error={traceError}
          dialog={traceDialog}
          onClose={() => setTraceOpen(false)}
        />
      )}
    </section>
  );
}

export type { WorkflowRun } from "./workflows/model";
