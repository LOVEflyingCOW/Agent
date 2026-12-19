import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Cpu,
  LoaderCircle,
  ShieldAlert,
  X,
} from "lucide-react";
import type { AgentRunRecord } from "../../types";
import type { DialogFocusControl } from "./dialog";
import {
  executionLabel,
  formatRole,
  formatRunTime,
  formatTraceValue,
  shortId,
} from "./model";

type AgentTraceDialogProps = {
  trace: AgentRunRecord | null;
  loading: boolean;
  error: string;
  dialog: DialogFocusControl;
  onClose: () => void;
};

export function AgentTraceDialog({
  trace,
  loading,
  error,
  dialog,
  onClose,
}: AgentTraceDialogProps) {
  const specialists = trace?.specialistExecutions || [];
  const handoffs = trace?.handoffs || [];
  const deniedTools =
    trace?.traces.filter((toolTrace) => toolTrace.status === "denied").length ||
    0;

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={dialog.dialogRef}
        className="modal agent-trace-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-trace-title"
        tabIndex={-1}
        onKeyDown={dialog.handleDialogKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <span className="eyebrow">Persisted execution evidence</span>
            <h2 id="agent-trace-title">Process agent trace</h2>
          </div>
          <button
            className="icon-button"
            onClick={onClose}
            aria-label="Close agent trace"
          >
            <X size={18} />
          </button>
        </header>
        <div className="agent-trace-body">
          {loading && (
            <div className="history-state">
              <LoaderCircle className="spin" size={18} />
              <span>Loading persisted run...</span>
            </div>
          )}
          {!loading && error && (
            <div className="history-state history-state--error">
              <AlertTriangle size={18} />
              <span>{error}</span>
            </div>
          )}
          {!loading && !error && trace && (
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
                  {specialists.length} specialists · {handoffs.length}{" "}
                  handoffs · {deniedTools} denied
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
                    {specialists.length} recorded execution
                    {specialists.length === 1 ? "" : "s"}
                  </span>
                </div>
                {!specialists.length && (
                  <div className="history-state">
                    <Cpu size={18} />
                    <span>No specialist process records were persisted.</span>
                  </div>
                )}
                {specialists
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
                    {handoffs.length} persisted handoff
                    {handoffs.length === 1 ? "" : "s"}
                  </span>
                </div>
                {!handoffs.length && (
                  <div className="history-state">
                    <ArrowRight size={18} />
                    <span>No specialist handoffs were persisted.</span>
                  </div>
                )}
                {handoffs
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
                              specialists,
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
                      <span>Started {formatRunTime(toolTrace.startedAt)}</span>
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
  );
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
