# Operations and Troubleshooting

## Start Here

Normal operation has three independent surfaces:

1. The API process, which owns auth, SQLite, provider configuration, local
   specialists, operator routes, and SSE.
2. The Vite web app, which is the browser client.
3. Optional remote workers, which claim tasks with bearer credentials and
   execute inside Docker or Podman.

Do not diagnose a worker by checking the browser. Do not diagnose the browser
by checking a container. Identify the failing boundary first.

## Health and Readiness

| Route | Purpose | Authentication |
| --- | --- | --- |
| `GET /api/health/live` | Process is alive | Public |
| `GET /api/health/ready` | Provider and durable state are ready enough to serve | Public |
| `GET /api/health` | Detailed health snapshot | Public |
| `GET /api/metrics` | Operational counters | Authenticated operator/admin |

`/api/metrics` requires the authenticated user's email in
`TANDEM_ADMIN_EMAILS` or `TANDEM_OPERATOR_EMAILS`.

Read `/live` first, then `/ready`, then `/health`, then `/metrics`. A live
process can still be unready because the provider is missing or the database is
not usable.

## Operator Routes

```text
GET  /api/agent-workflows
GET  /api/agent-workflows/:id
GET  /api/agent-workflows/:id/events?after=&limit=
POST /api/agent-workflows/:id/resume
POST /api/agent-workflows/:id/cancel
POST /api/workers/register
GET  /api/workers
DELETE /api/workers/:workerId
```

Workflow detail should show:

- workflow status;
- graph key and version;
- node and edge snapshot;
- task statuses and attempts;
- active leases;
- checkpoint summary;
- event sequence range;
- creation, update, and terminal timestamps.

The operator routes are owner-scoped. A valid session for another workspace is
not enough to inspect or mutate the workflow.

## Worker Routes

Routes are mounted at both `/api/worker` and `/api/v1/worker`:

```text
GET  /me
POST /heartbeat
POST /tasks/claim
POST /attempts/:attemptId/heartbeat
POST /attempts/:attemptId/complete
POST /attempts/:attemptId/fail
GET  /workflows/:workflowId/events
```

All routes require:

```text
Authorization: Bearer <worker token>
```

Worker claim results:

| Status | Meaning |
| ---: | --- |
| `201` | A task was claimed; response contains attempt and lease data |
| `204` | No eligible task is currently available |
| `409` | Stale token, wrong worker, terminal task, or another lease conflict |

The worker token is returned during registration and should be treated as a
secret. The server stores a hash, not the bearer value.

## Workflow and Task States

Workflow states used by the current runtime:

| State | Meaning |
| --- | --- |
| `running` | Workflow has active or claimable work |
| `interrupted` | Startup reconciliation found incomplete work |
| `completed` | All required work completed |
| `failed` | Workflow cannot complete without intervention |
| `cancelled` | Operator or request cancellation won the terminal transition |

Task states:

| State | Meaning |
| --- | --- |
| `queued` | Durable row exists but is not currently leased |
| `running` | An attempt holds a lease |
| `completed` | Durable output committed |
| `failed` | Terminal failure or dependency block |
| `cancelled` | Workflow cancellation reached the task |

Dependency blocking emits `task.blocked`. A lease loss emits
`task.lease_expired`; a rejected stale operation emits `task.lease_rejected`.

## Startup and Recovery

On API startup:

1. Environment values are loaded.
2. The data directory and SQLite database are opened.
3. Migrations and integrity checks run.
4. Interrupted legacy runs and durable workflows are reconciled.
5. Existing active leases are expired or marked interrupted as appropriate.
6. Provider readiness is calculated.
7. The HTTP listener starts.

Startup reconciliation does not silently rerun all failed work. The owner must
inspect the workflow and call resume when the failure is eligible.

## Inspecting a Workflow

Recommended sequence:

1. `GET /api/agent-workflows` to locate the workflow.
2. `GET /api/agent-workflows/:id` for current graph and task state.
3. `GET /api/agent-workflows/:id/events?after=0&limit=500`.
4. Continue with the highest processed sequence as the next exclusive cursor.
5. Inspect checkpoint summaries and attempt errors.
6. Check `/api/workers` for the relevant worker identity.

Use the database as authority if the UI and API disagree. The UI may be stale;
the committed row and event are the durable facts.

## Event Replay

Replay rules:

- `after` is exclusive;
- sequence is ascending per workflow;
- default `after` is `0`;
- default `limit` is `500`;
- maximum `limit` is `2,000`.

There is no `task.retry_scheduled` event. A retryable task failure is:

```json
{
  "type": "task.failed",
  "payload": {
    "exhausted": false,
    "retryDelayMs": 1000
  }
}
```

The later attempt begins with `task.started`.

## Resume Procedure

Resume only when one of these conditions is true:

- workflow is `interrupted`;
- workflow is `failed`;
- workflow is `running` but has no live lease after stale leases are expired.

Before resume:

1. Verify the intended worker is healthy or intentionally absent.
2. Verify the workflow has no live lease.
3. Inspect failed task errors.
4. Fetch events through the intended high-water mark.
5. Confirm no external side effect would be duplicated unsafely.

Then call:

```text
POST /api/agent-workflows/:id/resume
```

Optional body:

```json
{
  "after": 17
}
```

A `409` on resume usually means a live lease still exists. Do not work around it
by editing the database or starting a second worker against the same attempt.

## Cancellation Procedure

Call:

```text
POST /api/agent-workflows/:id/cancel
```

Cancellation should:

- be workspace-fenced;
- be idempotent if repeated;
- reject or expire active ownership;
- mark eligible tasks cancelled;
- append a terminal event;
- stop local child work;
- leave remote work unable to commit with a stale token.

If cancellation returns success but a remote container continues briefly, the
control-plane result is still terminal. The remote worker's later completion
must fail fencing.

## Stuck Workflow Checklist

1. Check `/api/health/ready`.
2. Check workflow status.
3. Check whether any task still has a live lease.
4. Compare lease expiry with current time.
5. Check worker heartbeat timestamps.
6. Check whether dependency tasks are completed.
7. Check retry attempts and `availableAt`.
8. Read events after the last known sequence.
9. Check server logs for SQLite busy or sandbox errors.

### Queued but Never Claimed

Likely causes:

- no worker has the required role;
- `availableAt` is in the future;
- dependencies are not completed;
- worker is scoped to another workflow;
- worker is alive but not polling;
- global claim query has no eligible workspace registration.

### Running but No Heartbeat

Wait for lease expiry. Do not resume while the lease is still live. If the
worker is known dead and the lease is short, allow the configured expiry path to
recover it. If the lease is long, cancellation may be the safer operator action.

### Retry Loop

Inspect `maxAttempts`, attempt numbers, retry delay, and provider errors. The
backoff is exponential with a 60-second cap. A deterministic input error should
not be retried indefinitely; fix the cause before resume.

### Blocked Tasks

A blocked task means a dependency did not complete. Inspect the upstream task
before changing the downstream row. Resume reopens eligible interrupted or
failed work but preserves completed dependencies.

## Lease Expiry and Fencing

The worker must heartbeat before lease expiry. Completion and failure require
the current attempt token.

Stale operation behavior:

- wrong token: reject with `409`;
- expired lease: reject with `409` and record lease expiry path;
- terminal attempt: reject with `409`;
- different worker: reject with `409`.

Never place a lease token in logs or user-visible diagnostics. Use the attempt
ID and worker ID for correlation.

## Sandbox Failures

The worker fails closed. Common causes:

| Error | Check |
| --- | --- |
| No Docker/Podman engine | Start the engine and verify `docker info` or `podman info` |
| Unsupported runtime | Set `TANDEM_SANDBOX_RUNTIME` to `auto`, `docker`, or `podman` |
| Image not found | Build or load the image locally because `--pull=never` is fixed |
| Repository path invalid | Use an absolute path that exists on the worker host |
| Mount permission failure | Verify Docker Desktop file sharing and path syntax |
| Container exits immediately | Check captured stdout/stderr and executor command |
| Timeout | Raise sandbox timeout only within the 1-hour hard maximum |
| Output too large | Return an artifact or concise JSON instead of a huge stdout |
| Worker refuses to start | Verify registration says `capabilities.sandbox = "container"` |

Do not "fix" sandbox failure by running the executor on the host. That removes
the security boundary the production runtime was designed to provide.

## Provider Troubleshooting

Provider readiness and task execution are separate:

- readiness may be true while a specific model name is invalid;
- a model can be installed locally but lack vision;
- role-specific model overrides may point to a missing model;
- a provider may stream deltas differently across versions;
- the final synthesizer may use a different model than earlier roles.

Inspect `/api/health`, then the role model map, then the task error. A provider
timeout should be treated as a retryable task failure only if attempts remain
and the request is safe to repeat.

## Shutdown

Graceful shutdown:

1. Stop accepting new requests.
2. Stop polling or claiming new work.
3. Signal active local work.
4. Wait up to the configured drain deadline.
5. Close SSE responses and server resources.
6. Close SQLite.
7. Exit.

Default drain is 10 seconds, clamped to 1 to 60 seconds. Remote workers are
independent processes and must be stopped separately.

After a forced shutdown, startup reconciliation marks incomplete durable state
as interrupted or expired. Inspect before resuming.

## Backup

The default database is:

```text
%TANDEM_DATA_DIR%\tandem.sqlite
```

For a cold backup:

1. Stop the API and all workers.
2. Copy `tandem.sqlite`, `tandem.sqlite-wal`, and `tandem.sqlite-shm` as one
   set if those files exist.
3. Back up repository proposal metadata and any configured external artifact
   storage consistently.
4. Record schema version and application build.
5. Restore into a separate data directory and run readiness before replacing
   production data.

For a hot backup, use SQLite's backup API or `VACUUM INTO` from a supported
SQLite client. Do not copy only the main file while WAL writes are active and
assume it is a valid snapshot.

## Retention and Housekeeping

Housekeeping removes old data according to configured retention:

- workflows and events;
- agent runs;
- knowledge;
- proposals;
- audit records;
- usage records.

Housekeeping is not a substitute for backups. Replay cursors can become
invalid after retention removes the referenced events.

## Metrics and Load Interpretation

For an agent product, raw request QPS is not the primary metric. Watch:

- active workflow count;
- ready queue depth;
- claim latency;
- lease expiry rate;
- retry rate;
- worker heartbeat age;
- worker saturation;
- SSE event interval under concurrent streams;
- time to first visible token;
- cancellation-to-cleanup time;
- SQLite busy/retry count;
- housekeeping duration;
- health p99 while streams are active.

One Node API event loop remains a shared resource. Multiple cores help only if
work is moved to workers or separate processes; simply increasing graph
concurrency does not remove the event-loop and SQLite claim boundaries.

## Incident Escalation Order

1. Preserve logs and the current database copy.
2. Stop new claims if duplicate execution is possible.
3. Cancel affected workflows only when their terminal state is desired.
4. Inspect leases and worker heartbeats.
5. Verify provider and container health.
6. Restore or migrate the database only with a tested backup path.
7. Resume workflows one at a time and observe their events.

Next: [11-LEARNING-GUIDE.md](11-LEARNING-GUIDE.md).
