import {
  Activity,
  AlertTriangle,
  Bot,
  LoaderCircle,
  X,
} from "lucide-react";
import type { Workflow, WorkflowRunRecord } from "../../types";
import type { DialogFocusControl } from "./dialog";
import { formatRunTime } from "./model";

type WorkflowHistoryDialogProps = {
  workflow: Workflow;
  history: WorkflowRunRecord[];
  loading: boolean;
  error: string;
  dialog: DialogFocusControl;
  onClose: () => void;
  onOpenTrace: (agentRunId: string) => void;
};

export function WorkflowHistoryDialog({
  workflow,
  history,
  loading,
  error,
  dialog,
  onClose,
  onOpenTrace,
}: WorkflowHistoryDialogProps) {
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={dialog.dialogRef}
        className="modal workflow-history-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workflow-history-title"
        tabIndex={-1}
        onKeyDown={dialog.handleDialogKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <span className="eyebrow">Durable run records</span>
            <h2 id="workflow-history-title">{workflow.name} history</h2>
          </div>
          <button
            className="icon-button"
            onClick={onClose}
            aria-label="Close run history"
          >
            <X size={18} />
          </button>
        </header>
        <div className="workflow-history-list">
          {loading && (
            <div className="history-state">
              <LoaderCircle className="spin" size={18} />
              <span>Loading run records...</span>
            </div>
          )}
          {!loading && error && (
            <div className="history-state history-state--error">
              <AlertTriangle size={18} />
              <span>{error}</span>
            </div>
          )}
          {!loading && !error && history.length === 0 && (
            <div className="history-state">
              <Activity size={18} />
              <strong>No runs recorded yet</strong>
              <span>Run this workflow to create the first durable record.</span>
            </div>
          )}
          {!loading &&
            !error &&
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
                      onClick={() => onOpenTrace(historyRun.agentRunId!)}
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
  );
}
