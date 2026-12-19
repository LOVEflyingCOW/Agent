import {
  AlertTriangle,
  FileCode2,
  GitPullRequest,
  History,
  LoaderCircle,
  RefreshCw,
  X,
} from "lucide-react";
import type { AuditEvent, RepositoryProposal } from "../../types";
import {
  auditActionLabel,
  auditTone,
  formatBytes,
  formatProposalTime,
  proposalStatusLabel,
  quotaUsagePercent,
  shortProposalId,
  type HistoryLoadState,
  type QuotaMetricProps,
  type RepositoryQuotaSnapshot,
} from "./model";

type ProposalHistoryProps = {
  canMutate: boolean;
  artifactProposalId: string | undefined;
  activeProposalId: string | undefined;
  proposals: RepositoryProposal[];
  quota: RepositoryQuotaSnapshot;
  historyState: HistoryLoadState;
  historyError: string;
  auditState: HistoryLoadState;
  auditError: string;
  lifecycleEventsByProposal: Map<string, AuditEvent[]>;
  confirmRejectId: string;
  rejectingId: string;
  onRefresh: () => void;
  onReject: (proposal: RepositoryProposal) => void;
};

function QuotaMetric({ label, value, detail }: QuotaMetricProps) {
  return (
    <div className="proposal-quota__metric">
      <small>{label}</small>
      <strong>{value}</strong>
      <span>{detail}</span>
    </div>
  );
}

export function ProposalHistory({
  canMutate,
  artifactProposalId,
  activeProposalId,
  proposals,
  quota,
  historyState,
  historyError,
  auditState,
  auditError,
  lifecycleEventsByProposal,
  confirmRejectId,
  rejectingId,
  onRefresh,
  onReject,
}: ProposalHistoryProps) {
  return (
    <div className="proposal-history">
      <header className="proposal-history__header">
        <div>
          <span>Lifecycle ledger</span>
          <h2>Proposal history</h2>
          <p>Persisted decisions, quota usage, and linked audit events.</p>
        </div>
        <button
          className="quiet-button"
          type="button"
          disabled={historyState === "loading"}
          onClick={onRefresh}
        >
          <RefreshCw
            className={historyState === "loading" ? "spin" : undefined}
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

      <section className="proposal-quota" aria-label="Repository quota">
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
          <span>Preparing a draft creates the first reviewable proposal.</span>
        </div>
      ) : (
        <div className="proposal-history__list">
          {proposals.map((item) => {
            const events = lifecycleEventsByProposal.get(item.id) || [];
            const itemStatus = item.status || "pending";
            const isArtifactProposal =
              item.id === artifactProposalId || item.id === activeProposalId;
            return (
              <article
                className={`proposal-history-card${
                  isArtifactProposal ? " proposal-history-card--linked" : ""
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
                        +{file.additions ?? 0} / -{file.deletions ?? 0}
                      </small>
                    </div>
                  ))}
                </div>

                {itemStatus === "expired" && (
                  <div className="proposal-history-card__notice">
                    <AlertTriangle size={14} />
                    <span>
                      This proposal expired and cannot be applied. Prepare a new
                      proposal from the current draft.
                    </span>
                  </div>
                )}

                {canMutate && itemStatus === "pending" && (
                  <button
                    className="danger-quiet-button proposal-reject-button"
                    type="button"
                    disabled={rejectingId === item.id}
                    onClick={() => onReject(item)}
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
                    <p>Lifecycle events are visible to workspace owners.</p>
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
                            <strong>{auditActionLabel(event.action)}</strong>
                            <time>{formatProposalTime(event.createdAt)}</time>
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
  );
}
