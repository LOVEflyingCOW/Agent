import {
  Activity,
  Box,
  Clock3,
  Fingerprint,
  KeyRound,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import type {
  TaskRole,
  Worker,
  WorkerAttestation,
  WorkerSigningKey,
} from "../types";
import type { WorkspaceClient } from "../workspace-client";
import { PageHeader } from "./PageHeader";

type WorkersViewProps = {
  canMutate: boolean;
  workspaceClient: WorkspaceClient;
  onMenu: () => void;
  onCommand: () => void;
  onNotify: (message: string) => void;
};

type WorkerDetail = {
  worker: Worker;
  signingKeys: WorkerSigningKey[];
  attestation: WorkerAttestation | null;
  detailError: string | null;
};

type PendingAction =
  | { kind: "disable"; worker: Worker }
  | { kind: "revoke"; worker: Worker; signingKey: WorkerSigningKey };

const roleLabels: Record<TaskRole, string> = {
  researcher: "Researcher",
  coder: "Coder",
  reviewer: "Reviewer",
  synthesizer: "Synthesizer",
};

function workerHealth(worker: Worker, now: number) {
  if (worker.status === "disabled") {
    return { tone: "offline", label: "Disabled" } as const;
  }
  const heartbeat = worker.lastHeartbeatAt
    ? Date.parse(worker.lastHeartbeatAt)
    : Number.NaN;
  const leaseMs = Math.max(1, worker.leaseSeconds) * 1_000;
  if (Number.isFinite(heartbeat) && now - heartbeat <= leaseMs) {
    return { tone: "online", label: "Online" } as const;
  }
  return { tone: "stale", label: "Stale lease" } as const;
}

function relativeTime(value: string | null, now: number) {
  if (!value) return "No heartbeat";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "Unknown";
  const elapsed = Math.max(0, now - timestamp);
  if (elapsed < 5_000) return "Just now";
  if (elapsed < 60_000) return `${Math.floor(elapsed / 1_000)}s ago`;
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m ago`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h ago`;
  return `${Math.floor(elapsed / 86_400_000)}d ago`;
}

function formatTimestamp(value: string | null) {
  if (!value) return "Never";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

function shorten(value: string, length = 18) {
  if (value.length <= length) return value;
  return `${value.slice(0, length)}...`;
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function WorkersView({
  canMutate,
  workspaceClient,
  onMenu,
  onCommand,
  onNotify,
}: WorkersViewProps) {
  const [details, setDetails] = useState<WorkerDetail[]>([]);
  const [loading, setLoading] = useState(canMutate);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [actionPending, setActionPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const loadSequence = useRef(0);

  const closeAction = useCallback(() => {
    if (actionPending) return;
    setPendingAction(null);
    setActionError("");
  }, [actionPending]);

  const { dialogRef, handleDialogKeyDown } = useDialogFocus({
    open: Boolean(pendingAction),
    onClose: closeAction,
    closeEnabled: !actionPending,
  });

  const loadWorkers = useCallback(async () => {
    if (!canMutate) {
      setDetails([]);
      setLoading(false);
      setError("");
      return;
    }

    const sequence = loadSequence.current + 1;
    loadSequence.current = sequence;
    setLoading(true);
    setError("");

    try {
      const workers = await workspaceClient.listWorkers();
      const loadedDetails = await Promise.all(
        workers.map(async (worker): Promise<WorkerDetail> => {
          const [signingKeysResult, attestationResult] =
            await Promise.allSettled([
              workspaceClient.listWorkerSigningKeys(worker.id),
              workspaceClient.getWorkerAttestation(worker.id),
            ]);
          const failures = [signingKeysResult, attestationResult].filter(
            (result): result is PromiseRejectedResult =>
              result.status === "rejected",
          );
          return {
            worker,
            signingKeys:
              signingKeysResult.status === "fulfilled"
                ? signingKeysResult.value
                : [],
            attestation:
              attestationResult.status === "fulfilled"
                ? attestationResult.value
                : null,
            detailError: failures.length
              ? errorMessage(
                  failures[0].reason,
                  "Security details could not be loaded.",
                )
              : null,
          };
        }),
      );

      if (loadSequence.current !== sequence) return;
      setDetails(loadedDetails);
      setNow(Date.now());
    } catch (loadFailure) {
      if (loadSequence.current !== sequence) return;
      setError(
        errorMessage(loadFailure, "Remote workers could not be loaded."),
      );
    } finally {
      if (loadSequence.current === sequence) setLoading(false);
    }
  }, [canMutate, workspaceClient]);

  useEffect(() => {
    void loadWorkers();
    return () => {
      loadSequence.current += 1;
    };
  }, [loadWorkers]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const filteredDetails = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) return details;
    return details.filter(({ worker }) =>
      [
        worker.name,
        worker.id,
        worker.capabilities.sandbox,
        ...worker.capabilities.roles,
        ...worker.capabilities.labels,
      ]
        .join(" ")
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [details, query]);

  const onlineCount = details.filter(
    ({ worker }) => workerHealth(worker, now).tone === "online",
  ).length;
  const staleCount = details.filter(
    ({ worker }) => workerHealth(worker, now).tone === "stale",
  ).length;
  const attestedCount = details.filter(
    ({ attestation }) => Boolean(attestation),
  ).length;
  const totalCapacity = details.reduce(
    (total, { worker }) => total + worker.capabilities.maxConcurrency,
    0,
  );
  const detailFailureCount = details.filter(
    ({ detailError }) => Boolean(detailError),
  ).length;

  const confirmAction = async () => {
    if (!pendingAction || actionPending) return;
    setActionPending(true);
    setActionError("");

    try {
      if (pendingAction.kind === "disable") {
        await workspaceClient.disableWorker(pendingAction.worker.id);
        setDetails((current) =>
          current.filter(
            ({ worker }) => worker.id !== pendingAction.worker.id,
          ),
        );
        onNotify(`${pendingAction.worker.name} disabled`);
      } else {
        await workspaceClient.revokeWorkerSigningKey(
          pendingAction.worker.id,
          pendingAction.signingKey.id,
        );
        const revokedAt = new Date().toISOString();
        setDetails((current) =>
          current.map((detail) => {
            if (detail.worker.id !== pendingAction.worker.id) return detail;
            return {
              ...detail,
              attestation:
                detail.attestation?.keyId === pendingAction.signingKey.id
                  ? null
                  : detail.attestation,
              signingKeys: detail.signingKeys.map((signingKey) =>
                signingKey.id === pendingAction.signingKey.id
                  ? { ...signingKey, revokedAt }
                  : signingKey,
              ),
            };
          }),
        );
        onNotify(
          `Signing key revoked for ${pendingAction.worker.name}`,
        );
      }
      setPendingAction(null);
    } catch (actionFailure) {
      setActionError(
        errorMessage(
          actionFailure,
          pendingAction.kind === "disable"
            ? "The worker could not be disabled."
            : "The signing key could not be revoked.",
        ),
      );
    } finally {
      setActionPending(false);
    }
  };

  return (
    <section className="page-view workers-view">
      <PageHeader
        section="Runtime"
        title="Workers"
        readOnly={!canMutate}
        onMenu={onMenu}
        onCommand={onCommand}
        actions={
          canMutate ? (
            <button
              className="quiet-button"
              type="button"
              onClick={() => void loadWorkers()}
              disabled={loading}
            >
              <RefreshCw
                size={14}
                className={loading ? "workers-spin" : undefined}
              />
              Refresh
            </button>
          ) : undefined
        }
      />

      <div className="page-scroll">
        <div className="page-container">
          <div className="page-title-row workers-title-row">
            <div>
              <span className="eyebrow">Distributed execution fleet</span>
              <h1>Remote workers</h1>
              <p>
                Inspect heartbeat health, execution capability, container
                attestation, and signing-key state from one owner surface.
              </p>
            </div>
            {canMutate && (
              <span className="workers-refreshed">
                <Activity size={13} />
                Observed {relativeTime(new Date(now).toISOString(), now)}
              </span>
            )}
          </div>

          {!canMutate ? (
            <div className="workers-access-state">
              <span className="workers-access-state__icon">
                <ShieldCheck size={22} />
              </span>
              <div>
                <strong>Owner access required</strong>
                <p>
                  Worker inventory and trust material are restricted to workspace
                  owners. The API enforces this boundary independently of the UI.
                </p>
              </div>
            </div>
          ) : (
            <>
              <div className="workers-overview">
                <div>
                  <span className="workers-overview__icon workers-overview__icon--online">
                    <Activity size={17} />
                  </span>
                  <span>
                    <strong>{onlineCount}</strong>
                    <small>Online now</small>
                  </span>
                </div>
                <div>
                  <span className="workers-overview__icon workers-overview__icon--stale">
                    <Clock3 size={17} />
                  </span>
                  <span>
                    <strong>{staleCount}</strong>
                    <small>Stale leases</small>
                  </span>
                </div>
                <div>
                  <span className="workers-overview__icon workers-overview__icon--trust">
                    <ShieldCheck size={17} />
                  </span>
                  <span>
                    <strong>{attestedCount}</strong>
                    <small>Attested</small>
                  </span>
                </div>
                <div>
                  <span className="workers-overview__icon workers-overview__icon--capacity">
                    <Box size={17} />
                  </span>
                  <span>
                    <strong>{totalCapacity}</strong>
                    <small>Concurrent slots</small>
                  </span>
                </div>
                <div className="workers-search">
                  <Search size={15} />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Find by role, label, or worker ID"
                    aria-label="Find a worker"
                  />
                </div>
              </div>

              {error && (
                <div className="workers-state workers-state--error" role="alert">
                  <ShieldAlert size={20} />
                  <div>
                    <strong>Worker inventory unavailable</strong>
                    <span>{error}</span>
                  </div>
                  <button
                    className="quiet-button"
                    type="button"
                    onClick={() => void loadWorkers()}
                  >
                    Retry
                  </button>
                </div>
              )}

              {!error && detailFailureCount > 0 && (
                <div className="workers-inline-warning" role="status">
                  <ShieldAlert size={15} />
                  <span>
                    {detailFailureCount} worker
                    {detailFailureCount === 1 ? "" : "s"} returned incomplete
                    trust details.
                  </span>
                  <button type="button" onClick={() => void loadWorkers()}>
                    Retry details
                  </button>
                </div>
              )}

              {loading && !details.length && (
                <div className="workers-state" role="status">
                  <RefreshCw size={20} className="workers-spin" />
                  <div>
                    <strong>Loading worker fleet</strong>
                    <span>Reading heartbeat and trust material.</span>
                  </div>
                </div>
              )}

              {!loading && !error && !details.length && (
                <div className="workers-state">
                  <Box size={21} />
                  <div>
                    <strong>No remote workers registered</strong>
                    <span>
                      Register a worker with the owner API to extend this
                      workspace beyond the local process fleet.
                    </span>
                  </div>
                </div>
              )}

              {!error && details.length > 0 && (
                <div className="worker-list">
                  {filteredDetails.map((detail) => {
                    const { worker, signingKeys, attestation } = detail;
                    const health = workerHealth(worker, now);
                    const activeKeys = signingKeys.filter(
                      (signingKey) => !signingKey.revokedAt,
                    );
                    return (
                      <article
                        className={`worker-row worker-row--${health.tone}`}
                        key={worker.id}
                      >
                        <header className="worker-row__header">
                          <span className="worker-row__icon">
                            <Box size={17} />
                          </span>
                          <div className="worker-row__identity">
                            <strong>{worker.name}</strong>
                            <span title={worker.id}>
                              Worker {shorten(worker.id, 12)}
                            </span>
                          </div>
                          <span
                            className={`worker-health worker-health--${health.tone}`}
                          >
                            <span />
                            {health.label}
                          </span>
                        </header>

                        <div className="worker-row__body">
                          <section className="worker-capabilities">
                            <div className="worker-section-heading">
                              <span>Execution capability</span>
                              <strong>
                                {worker.capabilities.maxConcurrency} slot
                                {worker.capabilities.maxConcurrency === 1
                                  ? ""
                                  : "s"}
                              </strong>
                            </div>
                            <div className="worker-role-list">
                              {worker.capabilities.roles.map((role) => (
                                <span key={role}>{roleLabels[role]}</span>
                              ))}
                            </div>
                            <div className="worker-fact-grid">
                              <div>
                                <span>Heartbeat</span>
                                <strong>
                                  {relativeTime(worker.lastHeartbeatAt, now)}
                                </strong>
                                <small>
                                  {formatTimestamp(worker.lastHeartbeatAt)}
                                </small>
                              </div>
                              <div>
                                <span>Lease</span>
                                <strong>{worker.leaseSeconds}s</strong>
                                <small>Heartbeat freshness window</small>
                              </div>
                              <div>
                                <span>Runtime</span>
                                <strong>{worker.capabilities.sandbox}</strong>
                                <small>
                                  {worker.capabilities.sandbox === "container"
                                    ? "Attestation eligible"
                                    : "No container trust claim"}
                                </small>
                              </div>
                            </div>
                            <div className="worker-labels">
                              <span>Scheduling labels</span>
                              <div>
                                {worker.capabilities.labels.length ? (
                                  worker.capabilities.labels.map((label) => (
                                    <span key={label}>{label}</span>
                                  ))
                                ) : (
                                  <small>No labels assigned</small>
                                )}
                              </div>
                            </div>
                          </section>

                          <section className="worker-security">
                            <div className="worker-security__block">
                              <div className="worker-section-heading">
                                <span className="worker-section-heading__label">
                                  <KeyRound size={13} />
                                  Signing keys
                                </span>
                                <strong>
                                  {activeKeys.length} active
                                </strong>
                              </div>
                              <div className="worker-key-list">
                                {signingKeys.length ? (
                                  signingKeys.map((signingKey) => (
                                    <div
                                      className={`worker-key${
                                        signingKey.revokedAt
                                          ? " worker-key--revoked"
                                          : ""
                                      }`}
                                      key={signingKey.id}
                                    >
                                      <span className="worker-key__icon">
                                        <Fingerprint size={14} />
                                      </span>
                                      <span className="worker-key__body">
                                        <strong
                                          title={signingKey.fingerprint}
                                        >
                                          {shorten(
                                            signingKey.fingerprint,
                                            20,
                                          )}
                                        </strong>
                                        <small>
                                          {signingKey.revokedAt
                                            ? `Revoked ${formatTimestamp(signingKey.revokedAt)}`
                                            : `Added ${formatTimestamp(signingKey.createdAt)}`}
                                        </small>
                                      </span>
                                      {!signingKey.revokedAt && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setPendingAction({
                                              kind: "revoke",
                                              worker,
                                              signingKey,
                                            });
                                            setActionError("");
                                          }}
                                          aria-label={`Revoke signing key for ${worker.name}`}
                                        >
                                          Revoke
                                        </button>
                                      )}
                                    </div>
                                  ))
                                ) : (
                                  <span className="worker-security__empty">
                                    No signing keys registered
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="worker-security__block">
                              <div className="worker-section-heading">
                                <span className="worker-section-heading__label">
                                  <ShieldCheck size={13} />
                                  Container attestation
                                </span>
                                <strong>
                                  {attestation ? "Current" : "Missing"}
                                </strong>
                              </div>
                              {attestation ? (
                                <div className="worker-attestation">
                                  <div className="worker-attestation__status">
                                    <ShieldCheck size={15} />
                                    <span>
                                      <strong>Container verified</strong>
                                      <small>
                                        {attestation.runtime} ·{" "}
                                        {attestation.serverVersion}
                                      </small>
                                    </span>
                                  </div>
                                  <dl>
                                    <div>
                                      <dt>Image</dt>
                                      <dd
                                        title={attestation.imageReference}
                                      >
                                        {shorten(
                                          attestation.imageReference,
                                          28,
                                        )}
                                      </dd>
                                    </div>
                                    <div>
                                      <dt>Digest</dt>
                                      <dd title={attestation.imageId}>
                                        {shorten(attestation.imageId, 24)}
                                      </dd>
                                    </div>
                                    <div>
                                      <dt>Verified</dt>
                                      <dd>
                                        {formatTimestamp(
                                          attestation.verifiedAt,
                                        )}
                                      </dd>
                                    </div>
                                    <div>
                                      <dt>Expires</dt>
                                      <dd>
                                        {formatTimestamp(
                                          attestation.expiresAt,
                                        )}
                                      </dd>
                                    </div>
                                  </dl>
                                </div>
                              ) : (
                                <div className="worker-attestation worker-attestation--missing">
                                  <ShieldAlert size={15} />
                                  <span>
                                    <strong>No current attestation</strong>
                                    <small>
                                      {worker.capabilities.sandbox ===
                                      "process-only"
                                        ? "This worker runs outside the container sandbox."
                                        : "The container claim is absent, expired, revoked, or not backed by an active key."}
                                    </small>
                                  </span>
                                </div>
                              )}
                            </div>

                            {detail.detailError && (
                              <div className="worker-detail-error">
                                <ShieldAlert size={13} />
                                <span>{detail.detailError}</span>
                              </div>
                            )}
                          </section>
                        </div>

                        <footer className="worker-row__footer">
                          <span>
                            Registered {formatTimestamp(worker.createdAt)}
                          </span>
                          <button
                            className="danger-quiet-button"
                            type="button"
                            onClick={() => {
                              setPendingAction({
                                kind: "disable",
                                worker,
                              });
                              setActionError("");
                            }}
                            aria-label={`Disable worker ${worker.name}`}
                          >
                            <Trash2 size={13} />
                            Disable worker
                          </button>
                        </footer>
                      </article>
                    );
                  })}
                  {!filteredDetails.length && (
                    <div className="workers-state">
                      <Search size={20} />
                      <div>
                        <strong>No worker matches that search</strong>
                        <span>
                          Search by role, scheduling label, sandbox, or ID.
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {pendingAction && (
        <div className="modal-backdrop" onMouseDown={closeAction}>
          <div
            ref={dialogRef}
            className="modal worker-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="worker-confirm-title"
            tabIndex={-1}
            onKeyDown={handleDialogKeyDown}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <span className="eyebrow">
                  {pendingAction.kind === "disable"
                    ? "Disable worker"
                    : "Revoke trust material"}
                </span>
                <h2 id="worker-confirm-title">
                  {pendingAction.kind === "disable"
                    ? pendingAction.worker.name
                    : "Revoke signing key"}
                </h2>
              </div>
              <button
                className="icon-button"
                type="button"
                onClick={closeAction}
                aria-label="Close"
                disabled={actionPending}
              >
                <X size={18} />
              </button>
            </header>
            <div className="worker-confirm-copy">
              <span className="worker-confirm-copy__icon">
                {pendingAction.kind === "disable" ? (
                  <Trash2 size={18} />
                ) : (
                  <KeyRound size={18} />
                )}
              </span>
              <div>
                <strong>
                  {pendingAction.kind === "disable"
                    ? "This removes the worker from active scheduling."
                    : "This invalidates the key and related attestations."}
                </strong>
                <p>
                  {pendingAction.kind === "disable"
                    ? "The backend disables the worker, revokes every signing key, and invalidates all attestations in one transaction."
                    : "The worker can register a new key later, but it must complete attestation again before claiming trusted container work."}
                </p>
              </div>
            </div>
            {actionError && (
              <div className="worker-action-error" role="alert">
                <ShieldAlert size={14} />
                <span>{actionError}</span>
              </div>
            )}
            <div className="modal-actions">
              <button
                data-autofocus
                className="quiet-button"
                type="button"
                onClick={closeAction}
                disabled={actionPending}
              >
                Cancel
              </button>
              <button
                className="danger-quiet-button"
                type="button"
                onClick={() => void confirmAction()}
                disabled={actionPending}
              >
                {actionPending
                  ? "Applying..."
                  : pendingAction.kind === "disable"
                    ? "Disable worker"
                    : "Revoke key"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
