# Runtime Metrics Contract

## Status

Implemented and verified on 2026-12-10.

The runtime exposes Prometheus text through:

```text
GET /api/metrics
```

The endpoint combines two different data scopes:

1. **Deployment-shared state derived from SQLite.** Durable workflow, task,
   attempt, queue, worker, admission-lease, retry, and sandbox-outcome series
   are calculated from the database used by the API process.
2. **Process-local operational samples.** HTTP, SSE, admission duration, and
   worker-claim duration series live in the current Node.js process and reset
   when that process restarts.

This distinction is part of the contract. A dashboard must not assume that a
process-local counter from one API replica includes work handled by another
replica.

## Authorization and Access Boundary

`GET /api/metrics` is not a public health endpoint.

- The caller must have a valid authenticated Tandem session.
- The caller must supply a workspace context accepted by the normal
  `X-Workspace-Id` membership check.
- The authenticated account email must appear in
  `TANDEM_ADMIN_EMAILS` or its alias `TANDEM_OPERATOR_EMAILS`.
- The email allowlist is comma-separated, trimmed, and compared in lowercase.
- If the allowlist is empty, every caller receives HTTP `403`.

Example local configuration:

```dotenv
TANDEM_ADMIN_EMAILS=owner@example.test,ops@example.test
```

Example scrape request using an existing browser session:

```powershell
curl.exe -sS "http://127.0.0.1:8787/api/metrics" `
  -H "Cookie: tandem_session=<session-value>" `
  -H "X-Workspace-Id: <workspace-uuid>"
```

The response uses the Prometheus text exposition format:

```text
Content-Type: text/plain; version=0.0.4; charset=utf-8
```

The endpoint is deployment-global in content even though access is established
through one authenticated workspace. An allowlisted operator can see aggregate
counts across every workspace stored in the same SQLite database. Do not expose
this route to ordinary workspace members.

The current design authenticates Prometheus scrapes with the application
session. A production deployment should protect scraping with TLS, network
policy, and an internal reverse proxy, or add a dedicated metrics bearer token
if collectors cannot safely hold an application session.

## Metric Families

### Process-local HTTP and SSE metrics

| Metric                             | Type    | Labels                      | Meaning                                                   |
| ---------------------------------- | ------- | --------------------------- | --------------------------------------------------------- |
| `tandem_uptime_seconds`            | gauge   | none                        | Seconds since this `MetricsRegistry` was created.         |
| `tandem_http_requests_total`       | counter | `method`, `route`, `status` | Completed HTTP requests in this process.                  |
| `tandem_http_request_duration_ms`  | gauge   | `quantile`                  | P50, P95, and P99 of the bounded request-duration sample. |
| `tandem_database_errors_total`     | counter | none                        | Server errors classified as database failures.            |
| `tandem_rate_limit_hits_total`     | counter | none                        | Completed requests whose response status was `429`.       |
| `tandem_provider_errors_total`     | counter | none                        | Provider failures, excluding client cancellation.         |
| `tandem_sse_streams_active`        | gauge   | `scope`                     | Open SSE responses in this process.                       |
| `tandem_sse_streams_total`         | counter | `scope`, `outcome`          | Terminal SSE outcomes in this process.                    |
| `tandem_sse_duration_ms`           | gauge   | `quantile`                  | P50, P95, and P99 of the bounded SSE-duration sample.     |
| `tandem_admission_attempts_total`  | counter | `scope`                     | Streaming-admission attempts in this process.             |
| `tandem_admission_decisions_total` | counter | `scope`, `decision`         | Accepted and rejected streaming admissions.               |
| `tandem_admission_duration_ms`     | gauge   | `quantile`                  | P50, P95, and P99 of admission decision time.             |
| `tandem_worker_claims_total`       | counter | `outcome`                   | Worker claim results in this process.                     |
| `tandem_worker_claim_duration_ms`  | gauge   | `quantile`                  | P50, P95, and P99 of worker claim time.                   |

Supported SSE scopes are `chat` and `workflow`. SSE outcomes are:

- `completed`: the response ended normally;
- `failed`: the stream failed;
- `cancelled`: the client disconnected or the work was cancelled;
- `slow_client`: the buffered-write ceiling was reached.

Worker claim outcomes are:

- `claimed`: a task was returned;
- `empty`: no eligible task was available;
- `error`: the claim operation failed.

Admission decisions are `accepted` or `rejected`.

### SQLite-derived durable runtime metrics

| Metric                                 | Type    | Labels     | Meaning                                            |
| -------------------------------------- | ------- | ---------- | -------------------------------------------------- |
| `tandem_runtime_agent_workflows`       | gauge   | `status`   | Durable workflows by status.                       |
| `tandem_runtime_agent_tasks`           | gauge   | `status`   | Durable tasks by status.                           |
| `tandem_runtime_task_attempts`         | gauge   | `status`   | Durable attempts by status.                        |
| `tandem_runtime_queue_depth`           | gauge   | `state`    | Currently ready and retry-delayed queued tasks.    |
| `tandem_runtime_task_claim_latency_ms` | gauge   | `quantile` | Availability-to-start latency for recent attempts. |
| `tandem_runtime_task_events_total`     | counter | `type`     | Historical retry and lease-expiry event rows.      |
| `tandem_runtime_workers`               | gauge   | `status`   | Workers classified as online, stale, or disabled.  |
| `tandem_runtime_worker_running_tasks`  | gauge   | none       | Running attempts on non-disabled workers.          |
| `tandem_runtime_worker_saturated`      | gauge   | none       | Online workers at their concurrency limit.         |
| `tandem_runtime_admission_leases`      | gauge   | `scope`    | Non-expired admission leases in SQLite.            |
| `tandem_runtime_sandbox_runs_total`    | counter | `outcome`  | Recent completed attempts by sandbox result.       |

The SQLite series are read from all workspaces in the database. They are
deployment-global and are not filtered by the workspace used to authorize the
scrape.

## Semantic Details

### Queue depth

`tandem_runtime_queue_depth{state="ready"}` counts tasks that satisfy all of
these conditions:

- the parent workflow is `running`;
- the task is `queued`;
- `available_at` is not in the future;
- attempts remain;
- every dependency task is `completed`.

`tandem_runtime_queue_depth{state="retry_delayed"}` counts queued tasks in a
running workflow whose `available_at` is still in the future. A delayed retry
therefore contributes to this series, not to `ready`.

### Claim latency

Claim latency is calculated as:

```text
max(0, task_attempt.started_at - task.available_at)
```

The snapshot reads at most the latest 5,000 attempts. The percentile is a
point-in-time summary, not a histogram. It includes local and remote attempts.

### Retry and lease-expiry events

`tandem_runtime_task_events_total{type="retry"}` counts persisted
`task.failed` events whose payload has `exhausted: false`.

`tandem_runtime_task_events_total{type="lease_expired"}` counts persisted
`task.lease_expired` events. Lease expiry is not counted as a retry because the
two events describe different causes.

These are historical row counts, not current queue gauges. Both are bounded by
database retention.

### Worker state

- `disabled`: the worker has a disabled marker or disabled status.
- `online`: a non-disabled worker's most recent heartbeat is inside its lease
  window.
- `stale`: a non-disabled worker has no heartbeat inside its lease window.
- `runningTasks`: running attempts attached to non-disabled workers.
- `saturated`: an online worker whose running attempts are greater than or
  equal to its advertised `maxConcurrency`.

### Admission leases

The runtime snapshot counts only leases whose `expires_at` is later than the
snapshot time. It does not delete expired rows. Expired-row cleanup belongs to
admission acquisition and housekeeping paths, not to metric collection.

This read-only property is intentional. Scraping metrics must not change the
state that it observes.

### Sandbox outcomes

Sandbox metrics inspect at most the latest 50,000 completed attempt results.

- numeric `result.sandbox.exitCode === 0` is `success`;
- another finite numeric exit code is `failure`;
- a missing or non-numeric exit code is `unknown`.

The query currently scans completed attempts rather than only remote-worker
attempts. A local process attempt without `result.sandbox.exitCode` therefore
appears as `unknown`. This is an explicit current boundary, not a claim that
every completed attempt actually used a container.

## Sample Bounds and Cardinality

The registry bounds duration samples so a long-running process cannot retain
unlimited values:

| Sample                                         |  Bound |
| ---------------------------------------------- | -----: |
| HTTP request durations                         |  2,000 |
| SSE stream durations                           |  2,000 |
| Admission durations                            |  2,000 |
| Worker claim durations                         |  2,000 |
| Durable claim-latency rows                     |  5,000 |
| Completed results scanned for sandbox outcomes | 50,000 |

HTTP route labels are sanitized before storage. UUID and long identifier path
segments become `:id`, and the resulting route label is capped at 180
characters. Scope, outcome, and decision values are normalized to known
low-cardinality values. Custom route names are not accepted as metric labels.

The registry does not currently cap the number of distinct sanitized route,
method, and status combinations. That set is bounded by the application's route
inventory and numeric HTTP status codes, but adding dynamic paths without
sanitization would still be a cardinality risk.

## Restart and Multi-Process Behavior

Process restart:

- Resets every process-local counter, gauge, and duration sample.
- Prometheus should treat the reset as a normal counter reset.
- SQLite-derived series remain available because their source rows are
  durable.
- Startup reconciliation may change durable status counts before the first
  scrape by marking interrupted work as terminal or interrupted.

Multiple API processes sharing one SQLite database:

- Durable state series are shared and may be reported by every process.
- Process-local HTTP, SSE, admission-duration, and worker-claim series are not
  aggregated across processes.
- A collector must retain per-instance labels or scrape each process through a
  service-discovery layer.
- Summing `tandem_uptime_seconds`, active SSE gauges, or rate-limit counters as
  if they came from one process would be incorrect.

The API process does not currently attach an explicit instance label. The
deployment's Prometheus target labels should identify the process.

## Error Classification

Provider errors are counted once when:

- the error or one of its `cause` entries is a `ModelProviderError`; and
- the request was not cancelled by the client.

An `AbortError` caused by client cancellation marks the SSE stream as
`cancelled`; it does not increment `tandem_provider_errors_total`.

A slow SSE client is classified as `slow_client`, not `cancelled` or `failed`.
The lifecycle finalizer is idempotent, so both `finish` and `close` firing for
the same response produces one terminal outcome and one duration sample.

## Verification Evidence

Recorded on 2026-12-10:

```text
node --test server/durable-runtime.test.mjs
16 tests, 16 passed, 0 failed

node --test server/api.test.mjs
50 tests, 50 passed, 0 failed

npm.cmd run test:backend
110 discovered, 109 passed, 0 failed, 1 skipped

npm.cmd run test:web
5 files, 23 tests passed, 0 failed

npm.cmd run build
1,852 modules transformed; 31 chunks; no large-chunk warning

npm.cmd run typecheck
server static contracts and TypeScript project references passed

npm.cmd run test:e2e
DAG success, reload persistence, resume, cancellation, provider cleanup,
worker management, and process reaping passed

npm.cmd audit --omit=dev
0 vulnerabilities
```

The skipped backend test is the intentionally gated real-container lifecycle
test. It does not affect metric-contract execution.

Focused behavior covered by the metrics tests:

- completed workflow, task, attempt, and claim-latency counts;
- retryable failure versus retry exhaustion;
- lease expiry without a false retry count;
- online, stale, disabled, running, and saturated worker state;
- admission lease grouping and non-mutating expired-row handling;
- sandbox success, failure, and unknown classification;
- accepted and rejected admission decisions with durations;
- claimed and empty worker-claim outcomes with durations;
- one `slow_client` outcome under SSE overflow;
- finish/close deduplication;
- operator authorization and Prometheus rendering;
- provider network failure counted once;
- client cancellation aborting the provider without a provider-error count.

## Code Map

| Concern                                      | Source                            |
| -------------------------------------------- | --------------------------------- |
| Registry, samples, Prometheus rendering      | `server/security.mjs`             |
| HTTP middleware and operator route           | `server/app.mjs`                  |
| SSE overflow classification                  | `server/sse.mjs`                  |
| SQLite runtime snapshot                      | `server/database.mjs`             |
| Worker claim instrumentation                 | `server/worker-api.mjs`           |
| Focused durable metrics tests                | `server/durable-runtime.test.mjs` |
| HTTP, SSE, authorization, and provider tests | `server/api.test.mjs`             |
| OpenAPI declaration                          | `server/openapi.mjs`              |

## Remaining Observability Boundaries

- No distributed tracing or trace-to-metric exemplars.
- No Prometheus histogram buckets; percentiles are snapshots over bounded
  in-memory samples.
- No explicit process-instance label or multi-process aggregation.
- No dedicated scrape-token authentication.
- No dashboard or alert rule pack in this repository.
- No metric retention beyond the underlying SQLite retention and process
  lifetime.

Next: [15-PRODUCTION-HARDENING-BACKLOG.md](15-PRODUCTION-HARDENING-BACKLOG.md).
