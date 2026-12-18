# Production Runtime Upgrade Build Log

## Status

Documentation status: reconciled through the final production audit on
2026-12-18. All 36 numbered files (`00` through `20`, then `22` through `37`;
document `21` is intentionally absent) and the folder README are present. Page
[37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md)
records the latest audit and release decision.

Runtime status: implemented and verified by the split backend/frontend test
suites, a production build, browser E2E, real Docker integration, and the
mandatory hosted GitHub Actions path. The repository is on
`p2-production-hardening`; this log remains the engineering chronology and
page 37 is the current closeout.

Local SQLite schema version: `11`.

Distributed PostgreSQL schema version: `5`.

OpenAPI version: `0.5.0`; 78 paths, 88 operations, and 130 schemas.

## Objective

This iteration adds ten capabilities to Tandem Agent Workspace:

1. A parallel DAG executor.
2. Runtime-defined, bounded agent topology.
3. An authenticated distributed-worker platform.
4. Persistent task queues with leases, fencing, retries, and expiry recovery.
5. Checkpoint persistence, safe resume, and ordered event replay.
6. A fail-closed operating-system container sandbox.
7. An owner-facing worker management surface for fleet health and trust
   material.
8. Repeatable static type checking for every production server module.
9. A reproducible CI pipeline for install, type checks, tests, build, audit,
   and optional gated integration jobs.
10. A conflict-aware terminal idempotency contract for task retries.

The design target is a durable single-host control plane with optional remote
workers. It is not a claim of replicated high availability or a distributed
consensus system.

## Starting Point

The repository already had a functioning agent workspace, provider bridge,
workspace authentication, SQLite persistence, event streaming, repository
proposal tools, and a process-isolated specialist runtime.

The earlier multi-agent system used a fixed sequence of specialists. That was
a real process split, but it was not a runtime-defined graph and it did not
provide remote task claims.

The earlier durable task tables existed, but several important paths were
incomplete:

- The chat API did not route `options.taskGraph` into the durable graph
  executor.
- Startup reconciled legacy runs but not every durable agent workflow.
- Cancellation was not consistently workspace-fenced and idempotent.
- Resume could race a live worker lease.
- Ready-task claims were workflow-scoped, so remote workers could not compete
  globally across a workspace.
- Workflow inspection, event replay, resume, cancellation, and worker
  administration routes were missing.
- No remote worker executable or fail-closed sandbox existed.
- Request validation disagreed about attachment-only messages and empty
  attachment arrays.

## Implementation Record

### 1. Durable graph routing

- Added request normalization and graph validation with cycle detection,
  deterministic topological ordering, depth calculation, and bounded limits.
- Routed `options.taskGraph` through the durable workflow executor.
- Persisted graph nodes and dependency edges.
- Added a bounded parallel claim loop.
- Added explicit dependency handoff data to each claimed task.

### 2. Dynamic topology

- Topology is represented as persisted data rather than a fixed prompt
  sequence.
- Different requests can change node count, roles, dependencies, retry policy,
  timeout, and graph concurrency.
- The runtime enforces safe bounds so a graph cannot become an unchecked
  recursive planner or exhaust the control plane.

### 3. Distributed workers

- Added owner-only registration and revocation APIs.
- Added bearer-token authentication for worker routes.
- Stored only worker and lease token hashes in SQLite.
- Added a heartbeat and claim protocol.
- Added `scripts/remote-worker.mjs`.
- Added workspace-global task claims so workers can compete across workflows.
- Kept model-provider keys on the API server. Remote workers receive task data,
  dependency output, and lease tokens, not provider credentials.

### 4. Durable queues, leases, and retries

- Added atomic claims inside SQLite `BEGIN IMMEDIATE` transactions.
- Added attempt records and random fencing tokens.
- Added heartbeat renewal, lease expiry, stale-token rejection, and worker
  ownership checks.
- Added retry delay calculation and attempt exhaustion.
- Added blocked-task propagation after dependency failure.
- Added startup reconciliation for workflows interrupted by a restart.

### 5. Checkpoints, replay, and resume

- Persisted a versioned workflow checkpoint containing completed and failed
  task results.
- Added monotonic per-workflow event sequence numbers.
- Added `after` and `limit` replay queries.
- Added a resume endpoint that rejects workflows with a live lease.
- Requeued interrupted running or failed tasks during resume.
- Preserved completed tasks so successful work is not repeated.

### 6. Sandbox

- Added Docker/Podman detection with a fail-closed behavior.
- Added read-only repository mounts, no network, dropped capabilities,
  `no-new-privileges`, PID and memory limits, CPU limits, a no-exec temporary
  filesystem, and a non-root user.
- Added output capture limits, timeout handling, abort handling, and forced
  cleanup.
- Used argument-based process spawning rather than a shell.

### 7. Worker management UI

- Added an owner-only Workers view with heartbeat-derived online and stale
  states, role and label capabilities, concurrency capacity, sandbox mode,
  signing keys, image digests, and container-attestation evidence.
- Added explicit disable and key-revocation confirmations with focus-managed
  dialogs.
- Added search, refresh, loading, empty, error/retry, viewer-boundary, and
  partial-detail warning states.
- Kept security authorization on the API server; the viewer state is a
  usability boundary, not the security boundary.
- Used `Promise.allSettled()` for separate signing-key and attestation reads so
  one detail endpoint cannot erase successful trust evidence from the other.
- Added Workers navigation and command-palette access, responsive layouts, and
  browser-level registration, inspection, and disable verification.

### 8. Server static contracts

- Added `tsconfig.server.json` with `allowJs`, `checkJs`, `noEmit`,
  `strictNullChecks`, and `useUnknownInCatchVariables`.
- Added shared ambient contracts for provider messages, tool calls, IPC,
  workflow events, durable tasks, leases, and store callbacks.
- Added `npm run typecheck:server` for production server modules and
  `npm run typecheck` for the server plus both TypeScript project references.
- Added `.github/workflows/ci.yml` so pushes and pull requests install from the
  lockfile, run static checks, both test suites, the production build,
  documentation links, and a production dependency audit.
- Kept the existing JavaScript runtime. The goal was to prove the code's
  boundary assumptions without introducing a build step into server startup or
  weakening checks with exclusions or `@ts-nocheck`.
- Added manually dispatched Windows browser E2E and Ubuntu real-container jobs
  behind the mandatory verification job.

### 9. Complete CI pipeline

- Added `npm run verify` so local and CI verification share one command.
- Declared Node.js `>=24` in both the package and lockfile engine contract.
- Kept mandatory verification portable on Ubuntu, with platform-specific
  browser and container jobs explicitly gated by manual workflow inputs.
- Added read-only token permissions, same-reference concurrency cancellation,
  job timeouts, npm caching, and production build artifact upload.
- Added the curated ESLint policy to the aggregate verification command.
- Observed GitHub Actions run `50219528262`: the mandatory `Verify` and
  `Distributed Compose Smoke` jobs passed for the preceding P2 commit. Optional
  browser, container, and protected live-provider jobs remain manual and were
  not run in that run.

### 10. Task terminal idempotency

- Made `(task ID, attempt number)` the stable execution identity for a
  terminal task outcome.
- Added exact completion and failure replay using recursive JSON structural
  equality; object key order is ignored and array order is preserved.
- Kept live-lease fencing for new terminal transitions while allowing an exact
  already committed outcome to be read back after lease expiry.
- Returned `200` with the historical attempt/event and `replayed: true` for an
  exact replay.
- Returned `409 task_attempt_outcome_conflict` when the stored output, error, or
  cancellation classification differed.
- Prevented the local durable runtime from forwarding a replayed event twice.
- Made the remote worker build one immutable completion body and retry that same
  body after network, timeout, `408`, `425`, `429`, or `5xx` failures.
- Prevented `/fail` after completion transport starts, while preserving `/fail`
  for executor and result-preparation failures.
- Added store, HTTP, and remote-worker regression tests for replayed,
  conflicting, stale, wrong-worker, wrong-token, and cross-workspace paths.

## Defects Found and Fixed

The full engineering history is in
[09-BUG-HISTORY.md](09-BUG-HISTORY.md). The highest-risk defects in this
iteration were:

1. Attachment-only messages were rejected by validation.
2. Empty attachment arrays were accepted by the DAG path as if content existed.
3. `options.taskGraph` was not wired to the durable executor.
4. Startup recovery handled only legacy workflow runs.
5. Cancel was not consistently workspace-fenced.
6. Resume could race a live lease.
7. Task claims were workflow-scoped instead of workspace-global.
8. Workflow and worker administration routes were absent.
9. Global claims needed a dedicated ready-task index.
10. Remote-worker and container boundaries were not covered by a live
    integration test.
11. Worker trust details were initially loaded as one all-or-nothing group,
    so one failed security-detail request could hide the other successful
    result.
12. `node:sqlite` output values were treated as strings even though the type
    includes null, numbers, bigints, and byte arrays.
13. Optional task-scope parameters and attachment fields were narrower at
    runtime than the inferred callback and default-parameter types.
14. Duplicate terminal delivery had no exact-replay contract, so a lost
    completion response could be mistaken for a new outcome conflict.
15. The remote worker marked completion as started before result preparation,
    which could suppress `/fail` for a known local execution failure.

## Verification Snapshot

The last completed verification after the DAG HTTP, frontend, sandbox, and
worker-management coverage pass recorded:

```text
npm.cmd run verify
Static checks, backend tests, frontend tests, and production build: passed

npm.cmd run typecheck:server
Server: passed

npm.cmd run typecheck
Server and TypeScript project references: passed

npm.cmd run test:backend
Backend:  172 discovered, 163 passed, 0 failed, 9 environment-gated skips

npm.cmd run build
1,852 modules transformed
32 chunks emitted
No Vite large-chunk warning
Initial entry: 259.15 kB (81.22 kB gzip)
Shared chunk: 168.98 kB (51.44 kB gzip)
Lazy workspace chunk: 54.74 kB (16.29 kB gzip)

npm.cmd run test:web
Frontend: 5 files passed, 26 tests passed, 0 failed

npm.cmd run test:e2e
Browser:  four real PIDs, ordered events, reload recovery, failed-synthesizer
          resume, cancellation/provider cleanup, worker management, and
          worker reaping passed

npm.cmd audit --omit=dev --audit-level=high
0 vulnerabilities
```

The real-container lifecycle test was skipped on 2026-12-09 because it is
gated by `TANDEM_SANDBOX_TEST_IMAGE` and Docker Desktop's Linux engine was not
running. That historical limitation was resolved on 2026-12-16. On
2026-12-18, Docker Engine 29.3.1 and rootless Podman 5.8.10/5.8.11 with
`node:24-slim` and `tandem-specialist:local` each passed 11 sandbox tests and
5 specialist tests. The normal aggregate gate intentionally leaves nine
environment-gated tests skipped.

The DAG HTTP path is now covered directly rather than inferred from store
tests:

- `POST /api/chat` with `options.taskGraph`;
- ordered SSE `workflow_event` delivery;
- persisted graph, tasks, outputs, and progress;
- incremental replay after a cursor;
- public HTTP resume after a failed workflow;
- live-lease, demo-mode, wrong-run, and viewer guards.

The frontend path is covered by five Vitest files:

- default graph construction and event merging;
- composer graph payload;
- agent-panel topology and dependency display;
- persisted workflow-event rendering in the workspace.
- owner worker inventory, health, trust details, partial-failure recovery,
  disable, key revocation, and viewer restrictions.

The browser path is covered by `scripts/browser-e2e.mjs`. It drives the
production shell in headless Edge, creates an isolated account and workspace,
submits DAG mode through the composer, verifies four real child-process PIDs
and ordered workflow events, reloads the conversation, resumes a failed
synthesizer with attempt 2, and cancels an active workflow while confirming
provider cleanup and process reaping. It also registers a remote worker, opens
the Workers view, verifies capabilities and the missing-attestation state,
disables the worker through the UI, and confirms the backend no longer lists
it. See
[17-BROWSER-E2E.md](17-BROWSER-E2E.md).

The focused worker UI suite passed 8 tests. It covers heartbeat-derived health,
capabilities, labels, capacity, current attestation, absent attestation,
disable confirmation, key revocation, viewer restrictions, inventory retry,
and partial trust-detail failure.

The sandbox suite now covers successful stdin/stdout handling, non-zero exit,
forced cleanup, cancellation, unsafe options, missing runtime, and a gated real
container execution.

The large-scale runtime verification recorded:

- a solo SSE frontier sweep passed through 512 streams under the synthetic
  stress assertions;
- 768 streams was the first degraded level;
- 4,096 streams completed as a degraded breaking-point experiment;
- 8,192 streams was not attempted because the host lacked the chosen memory
  safety margin;
- four concurrent process-isolated DAGs used 16 overlapping specialist workers,
  completed successfully, and left no surviving worker process;
- a 128-stream team fan-out experiment was stopped by the resource breaker at
  39 processes, 1,590.3 MiB aggregate RSS, and 56 MiB available memory.

The exact tables, artifacts, caveats, and non-claims are in
[13-STRESS-VALIDATION.md](13-STRESS-VALIDATION.md).

A local smoke test on port `8799` also verified:

- readiness endpoint;
- Ollama `qwen2.5-coder:3b` detection;
- 36 OpenAPI routes;
- unauthenticated worker request returned `401`;
- request correlation worked;
- graceful draining worked.

The earlier large-chunk warning is resolved by lazy-loading the main product
surfaces. The P2 pass additionally moved the authenticated workspace shell
behind `React.lazy`, reducing the initial entry from 314.30 kB to 259.15 kB.
The current production build emits 32 chunks and no large-chunk warning.

## Documentation Audit

The latest documentation pass verified:

- 35 numbered files (`00` through `20`, then `22` through `36`) plus
  `README.md`;
- `npm.cmd run audit:docs` resolves every relative Markdown link in
  `PROJECT_DOCUMENTATION`, including all explicit heading-fragment links across
  the current Markdown inventory;
- superseded schema, test-count, execution-topology, lease, replay, and sandbox
  limitation wording appears only inside clearly labeled historical notices;
- the current concurrency values are fallback `4`, environment ceiling `8`,
  environment maximum `64`, and SQLite persistence clamp `32`;
- attempts use a fallback of `1`, environment ceiling `5`, environment maximum
  `10`, and SQLite persistence clamp `5`;
- retry delay uses a fallback of `1,000 ms`, environment ceiling `60,000 ms`,
  environment maximum `300,000 ms`, and SQLite persistence clamp `60,000 ms`;
- retry documentation records `task.failed` with `exhausted: false` and
  `retryDelayMs`, followed later by `task.started`; there is no
  `task.retry_scheduled` event;
- all pages in `real-multi-agent-runtime` carry a historical notice that points
  to the current runtime documentation.

The final closeout run also executed `npm.cmd run verify`: server static checks
passed, the backend suite discovered 172 tests with 163 passing and nine
environment-gated skips, all 26 frontend tests passed, and the production
build completed with 1,852 transformed modules and 32 output chunks. The
separate browser E2E result remains the verified DAG completion, hydration,
reload, resume, cancellation, worker-management, and process-reaping run
recorded in [17-BROWSER-E2E.md](17-BROWSER-E2E.md).
The verification snapshot above is the last recorded runtime result.

## Verification Boundaries

The following claims are intentionally narrower than a production deployment
claim:

- SQLite WAL is a single-host control plane, not replicated HA.
- Global claims serialize through `BEGIN IMMEDIATE`.
- Remote worker protocol tests mock network and process boundaries.
- Docker integration passed locally on Windows Docker Desktop; Podman and
  other storage-driver combinations remain unverified.
- Local DAG specialists are process-isolated but are not container-sandboxed.
- Model-backed specialist execution still uses the server-side provider
  bridge.
- There is no unrestricted generated-code terminal.
- Checkpoint replay restores durable state; it does not replay every provider
  token or make model output deterministic.

## Files Changed by the Runtime Iteration

Core runtime and API:

```text
server/task-graph.mjs
server/task-runtime.mjs
server/database.mjs
server/migrations.mjs
server/worker-api.mjs
server/app.mjs
server/openapi.mjs
server/validation.mjs
server/sandbox.mjs
server/multi-agent-orchestrator.mjs
server/contracts.d.ts
scripts/remote-worker.mjs
tsconfig.server.json
package.json
package-lock.json
.github/workflows/ci.yml
```

Focused tests:

```text
server/durable-runtime.test.mjs
server/remote-worker.test.mjs
server/sandbox.test.mjs
server/api.test.mjs
server/distributed-metrics.test.mjs
```

Documentation:

```text
PROJECT_DOCUMENTATION/production-runtime-upgrade/README.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/00-BUILD-LOG.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/01-ARCHITECTURE-AND-FLOW.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/02-DAG-AND-DYNAMIC-TOPOLOGY.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/03-DISTRIBUTED-WORKERS.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/04-LEASES-RETRIES-AND-RECOVERY.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/05-CHECKPOINTS-REPLAY-AND-RESUME.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/06-SANDBOX-THREAT-MODEL.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/07-PARAMETERS-AND-DEFAULTS.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/08-ALTERNATIVES-AND-TRADE-OFFS.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/09-BUG-HISTORY.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/10-OPERATIONS-AND-TROUBLESHOOTING.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/11-LEARNING-GUIDE.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/12-WINDOWS-RUNBOOK.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/13-STRESS-VALIDATION.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/15-PRODUCTION-HARDENING-BACKLOG.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/16-METRICS-CONTRACT.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/17-BROWSER-E2E.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/18-SERVER-TYPE-CONTRACTS.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/19-CI-PIPELINE.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/20-TASK-IDEMPOTENCY.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/22-EMPTY-CATCH-AUDIT.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/23-OPENAPI-RESPONSE-CONTRACTS.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/24-SEMANTIC-SEARCH.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/25-RUNTIME-BOUNDARIES.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/26-SANDBOX-BOUNDARIES.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/27-ATTESTATION-BOUNDARIES.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/28-IDENTITY-TENANCY-BOUNDARIES.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/29-MULTIMODAL-PARSER-BOUNDARIES.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/30-PRODUCTION-BACKLOG-IMPLEMENTATION.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/34-P0-PROVIDER-AND-EFFECT-CONTRACTS.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/35-P1-PRODUCTION-HARDENING.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md
```

P2 code and focused tests:

```text
src/App.tsx
eslint.config.js
server/openapi.test.mjs
server/api.test.mjs
```

## Completion Checklist

- [x] Audit baseline behavior and stale claims.
- [x] Validate and persist runtime-defined graphs.
- [x] Execute independent graph branches in parallel.
- [x] Reconcile durable workflow state during startup.
- [x] Make cancellation and resume safe against live leases.
- [x] Add workflow inspection, replay, resume, and cancellation APIs.
- [x] Add owner-only worker administration APIs.
- [x] Add atomic workspace-global task claims.
- [x] Add bearer-authenticated worker protocol.
- [x] Add remote worker executable.
- [x] Add fail-closed container sandbox.
- [x] Add focused automated tests.
- [x] Add public HTTP DAG chat, persistence, resume, and replay coverage.
- [x] Add frontend DAG payload and workflow-event tests.
- [x] Add production-shell browser E2E for DAG completion, reload, resume,
      cancellation, provider cleanup, and child-process reaping.
- [x] Add mocked sandbox success, failure, cancellation, and cleanup tests.
- [x] Add owner worker management with health, capabilities, attestation,
      disable, and key-revocation controls.
- [x] Add focused worker UI tests and browser registration/disable coverage.
- [x] Split backend and frontend test discovery.
- [x] Add repeatable server static type checking and enforce it in CI.
- [x] Add one CI workflow for install, static checks, both test suites,
      production build, dependency audit, and optional gated integration jobs.
- [x] Add exact terminal replay, conflict detection, immutable worker
      completion retries, and regression tests for task idempotency.
- [x] Enforce empty-catch rejection with ESLint and retain the
      intentional-suppression inventory.
- [x] Require schemas for every successful OpenAPI response body and document
      the explicit `204` exception.
- [x] Add hybrid lexical and embedding knowledge retrieval with migration and
      fallback coverage.
- [x] Lazy load the workspace shell and non-initial frontend surfaces and
      record the split build.
- [x] Add runtime, sandbox, attestation, identity, and multimodal boundary
      records.
- [x] Update OpenAPI.
- [x] Run tests, build, and a live smoke test.
- [x] Run solo SSE, process-isolated DAG, team fan-out, cancellation,
      disconnect, and slow-reader stress validation.
- [x] Preserve failed and degraded stress artifacts without promoting them to
      capacity claims.
- [x] Replace stale runtime documentation.
- [x] Preserve older pages as historical records with notices.
- [x] Verify all 36 numbered files (`00` through `20` and `22` through `37`)
      plus `README.md`.
- [x] Resolve every relative Markdown link in `PROJECT_DOCUMENTATION`.
- [x] Reconcile current parameter limits and retry event names.

## Next Engineering Steps

The next useful production steps are not more prompt personas. They are:

1. Retain the final hosted verification and compose smoke result in page 37.
2. Run the optional hosted browser, real-container, and protected
   live-provider jobs; the mandatory hosted jobs already pass.
3. Verify Podman and additional Docker storage-driver combinations.
4. Replace SQLite with PostgreSQL plus a queue when multi-host HA is required.
5. Add hardware-rooted worker attestation or mutual TLS for stronger trust.
6. Add artifact storage for large task outputs instead of storing everything in
   SQLite JSON.
7. Add dashboards, alerts, retention, and external aggregation for the exported
   runtime metrics.
