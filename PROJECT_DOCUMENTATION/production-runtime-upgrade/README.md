# Tandem Production Runtime Upgrade

This folder is the current source of truth for the durable agent runtime added
to Tandem Agent Workspace. It explains what was built, why the present design
was chosen, how to operate it, how to study the source, and which boundaries
remain unverified.

The application source is in the project root, one directory above
`PROJECT_DOCUMENTATION`.

## Capability Matrix

| Capability             | Current implementation                                                                                       | Honest boundary                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Runtime modes          | SQLite local mode plus optional PostgreSQL single-host distributed mode                                      | No dual write, multi-host HA, or managed PostgreSQL failover                                       |
| Parallel DAG executor  | Local claims use SQLite; distributed API replicas coordinate ready-task claims in PostgreSQL                 | Bounded by graph limits and configured worker capacity                                              |
| Dynamic agent topology | Graph nodes, roles, edges, retry policy, and timeouts are validated and persisted as request data            | Data-driven bounded topology, not unrestricted autonomous planning                                 |
| Distributed workers    | Three real Compose workers use bearer-authenticated claim/heartbeat/complete/fail and fenced attempts         | Single-host control plane; workers are not multi-host scheduled                                    |
| Persistent queues      | PostgreSQL tasks, attempts, lease fences, retries, recovery, dead letters, and a model-effect outbox        | External exactly-once behavior requires the receiver to honor idempotency keys                     |
| Checkpoint and replay  | Versioned checkpoint state plus gapless per-workflow ordered events and incremental SSE replay                | State replay, not deterministic provider-token replay                                              |
| Repository authority   | One service owns repository and journal volumes, operation keys, baseline checks, and serialized writes      | One logical writer limits throughput; not a distributed Git service                                |
| OS sandbox             | Broker-mediated Docker or rootless Podman execution with digest allowlist, no network, non-root user, and cleanup verification | Hardened container boundary, not a formally audited OS/microVM sandbox; hosted Podman is not verified |
| Server contracts       | Checked JavaScript contracts at provider, IPC, HTTP, SQLite, PostgreSQL, queue, and internal-service edges   | Runtime remains JavaScript; static checks do not replace integration tests                         |
| Knowledge search       | Lexical plus local or remote embedding similarity                                                            | Local feature hashing is approximate; no large-corpus relevance benchmark                          |

## Key Runtime Facts

- Local SQLite schema version: `11`.
- Distributed PostgreSQL schema version: `5`.
- Distributed topology: two API replicas, three workers, one repository
  authority, one sandbox broker, and one PostgreSQL authority.
- OpenAPI version: `0.5.0`; 78 paths, 88 operations, and 130 schemas.
- Default durable graph: 32 nodes, depth 12, 12 dependencies per node, and a
  normalized concurrency fallback of 4.
- Default environment ceiling: graph concurrency 8.
- Hard environment maxima: 128 nodes, depth 32, 32 dependencies, and graph
  concurrency 64.
- SQLite graph persistence clamp: concurrency 32.
- Default task timeout: 180 seconds.
- Task timeout range: 1 second to 600 seconds.
- Default max attempts: 1.
- Default environment attempts ceiling: 5.
- Environment attempts maximum: 10.
- SQLite persistence clamp: 5 attempts.
- Default retry delay: 1 second.
- Default environment retry-delay ceiling: 60 seconds.
- Environment retry-delay maximum: 300 seconds.
- SQLite persistence clamp: 60 seconds.
- Task input limit: 120,000 characters.
- Default lease: 30 seconds.
- Lease range: 5 to 900 seconds.
- Local claim poll default: 75 ms, clamped to 10 to 2,000 ms.
- Worker concurrency: 1 to 32.
- Worker response limit: 1 MB.
- Sandbox stdout and stderr capture limit: 1 MB each.
- Sandbox timeout range: 1 second to 1 hour.

Exact values and their sources are in
[07-PARAMETERS-AND-DEFAULTS.md](07-PARAMETERS-AND-DEFAULTS.md).

## Documentation Map

Start with:

- [00-BUILD-LOG.md](00-BUILD-LOG.md): completed engineering record and
  verification snapshot.
- [01-ARCHITECTURE-AND-FLOW.md](01-ARCHITECTURE-AND-FLOW.md): components and
  request paths.

Understand the core runtime:

- [02-DAG-AND-DYNAMIC-TOPOLOGY.md](02-DAG-AND-DYNAMIC-TOPOLOGY.md)
- [03-DISTRIBUTED-WORKERS.md](03-DISTRIBUTED-WORKERS.md)
- [04-LEASES-RETRIES-AND-RECOVERY.md](04-LEASES-RETRIES-AND-RECOVERY.md)
- [05-CHECKPOINTS-REPLAY-AND-RESUME.md](05-CHECKPOINTS-REPLAY-AND-RESUME.md)
- [06-SANDBOX-THREAT-MODEL.md](06-SANDBOX-THREAT-MODEL.md)

Study and operate it:

- [07-PARAMETERS-AND-DEFAULTS.md](07-PARAMETERS-AND-DEFAULTS.md)
- [08-ALTERNATIVES-AND-TRADE-OFFS.md](08-ALTERNATIVES-AND-TRADE-OFFS.md)
- [09-BUG-HISTORY.md](09-BUG-HISTORY.md)
- [10-OPERATIONS-AND-TROUBLESHOOTING.md](10-OPERATIONS-AND-TROUBLESHOOTING.md)
- [11-LEARNING-GUIDE.md](11-LEARNING-GUIDE.md)
- [12-WINDOWS-RUNBOOK.md](12-WINDOWS-RUNBOOK.md)
- [13-STRESS-VALIDATION.md](13-STRESS-VALIDATION.md)
- [14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md](14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md)
- [15-PRODUCTION-HARDENING-BACKLOG.md](15-PRODUCTION-HARDENING-BACKLOG.md)
- [16-METRICS-CONTRACT.md](16-METRICS-CONTRACT.md)
- [17-BROWSER-E2E.md](17-BROWSER-E2E.md)
- [18-SERVER-TYPE-CONTRACTS.md](18-SERVER-TYPE-CONTRACTS.md)
- [19-CI-PIPELINE.md](19-CI-PIPELINE.md)
- [20-TASK-IDEMPOTENCY.md](20-TASK-IDEMPOTENCY.md)
- [22-EMPTY-CATCH-AUDIT.md](22-EMPTY-CATCH-AUDIT.md)
- [23-OPENAPI-RESPONSE-CONTRACTS.md](23-OPENAPI-RESPONSE-CONTRACTS.md)
- [24-SEMANTIC-SEARCH.md](24-SEMANTIC-SEARCH.md)
- [25-RUNTIME-BOUNDARIES.md](25-RUNTIME-BOUNDARIES.md)
- [26-SANDBOX-BOUNDARIES.md](26-SANDBOX-BOUNDARIES.md)
- [27-ATTESTATION-BOUNDARIES.md](27-ATTESTATION-BOUNDARIES.md)
- [28-IDENTITY-TENANCY-BOUNDARIES.md](28-IDENTITY-TENANCY-BOUNDARIES.md)
- [29-MULTIMODAL-PARSER-BOUNDARIES.md](29-MULTIMODAL-PARSER-BOUNDARIES.md)
- [30-PRODUCTION-BACKLOG-IMPLEMENTATION.md](30-PRODUCTION-BACKLOG-IMPLEMENTATION.md)
- [31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md](31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md)
- [32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md](32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md)
- [33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md](33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md)
- [34-P0-PROVIDER-AND-EFFECT-CONTRACTS.md](34-P0-PROVIDER-AND-EFFECT-CONTRACTS.md)
- [35-P1-PRODUCTION-HARDENING.md](35-P1-PRODUCTION-HARDENING.md)
- [36-P2-PRODUCTION-HARDENING.md](36-P2-PRODUCTION-HARDENING.md)
- [37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md)
- [38-EXTERNAL-ENVIRONMENT-EVIDENCE.md](38-EXTERNAL-ENVIRONMENT-EVIDENCE.md)

Historical, superseded material:

- [archive/ORIGINAL-PLANNING-CHECKLIST.md](archive/ORIGINAL-PLANNING-CHECKLIST.md):
  the pre-implementation phase checklist, kept only as history. It is
  superseded by 32 and its numbers are the old baseline.

## Architecture in One Page

The default local path is:

```text
React workspace
    |
    v
Express API
    |
    +-- auth, CSRF, rate limits, audit, usage
    +-- SQLite schema 11
    +-- inline DAG scheduling
    +-- process-isolated specialists
    +-- remote worker API and sandbox
```

The optional distributed path is:

```text
                    api-a  <------>  api-b
                      |                |
                      +---- PostgreSQL schema 6
                               |
              +----------------+----------------+
              |                |                |
          worker-a         worker-b         worker-c
              |                |                |
              +--------+-------+----------------+
                       |
          +------------+-------------+
          |                          |
  repository-authority       sandbox-broker
  sole writer                sole Docker socket
```

The API owns workspace identity, provider credentials, worker control, event
delivery, and operator APIs. Distributed workers receive task data, lease
tokens, repository-service credentials, and broker credentials, not provider
keys. Only the sandbox broker receives Docker control. Local inline execution
and distributed worker execution are related paths but not identical security
or durability boundaries.

## Core Operator APIs

```text
GET    /api/agent-workflows
GET    /api/agent-workflows/:id
GET    /api/agent-workflows/:id/events?after=&limit=
POST   /api/agent-workflows/:id/resume
POST   /api/agent-workflows/:id/cancel
GET    /api/workers
POST   /api/workers/register
DELETE /api/workers/:workerId
GET    /api/metrics
```

## Worker APIs

All routes require `Authorization: Bearer <token>`.

```text
GET  /api/worker/me
POST /api/worker/heartbeat
POST /api/worker/tasks/claim
POST /api/worker/attempts/:attemptId/heartbeat
POST /api/worker/attempts/:attemptId/complete
POST /api/worker/attempts/:attemptId/fail
GET  /api/worker/workflows/:workflowId/events
```

The same router is mounted at `/api/v1/worker`.

## What Is Original Here

Tandem is original integration work built with standard libraries and AI
assistance. It is not copied from a GitHub repository or a website.

The project uses Express, React, TypeScript, Vite, Zod, SQLite through Node's
built-in SQLite API, Docker/Podman command-line interfaces, and
OpenAI-compatible model APIs. Those libraries and tools provide building
blocks. The workspace model, request validation, agent execution, provider
bridge, repository proposal workflow, durable graph runtime, worker protocol,
lease model, replay model, sandbox wrapper, tests, and documentation were
assembled and shaped in this repository.

This distinction matters:

- using a library is not copying the application;
- using a standard protocol is not copying a product;
- AI assistance does not remove the need to understand and verify the code.

The ownership test is whether you can explain and change the integration. The
learning guide contains exercises for that.

## Verified, Mocked, and Unverified

Verified in the repository:

- `npm.cmd run typecheck:server` passes with `checkJs`, `strictNullChecks`,
  `noEmit`, and unknown catch variables across every production server module.
- `npm.cmd run typecheck` passes the server check and both TypeScript project
  references.
- `npm.cmd run verify` passes the aggregate static checks, both test suites,
  and production build.
- GitHub Actions run `50237498230` passed the mandatory `Verify` and
  `Distributed Compose Smoke` jobs for commit `cbe9920`. The current source
  tree's rerun is recorded in
  [37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md).
  The protected live-provider, Windows browser, and optional real-container
  jobs were not dispatched in that run; their configured existence is not
  presented as hosted execution evidence.
- `npm.cmd run test:postgres:embedded` passes 12 tests covering the distributed
  store, HTTP/configuration contracts, and embedded PostgreSQL behavior.
- `npm.cmd run test:distributed` discovers 32 tests: 27 pass and 5
  PostgreSQL-gated contracts run through `test:postgres:embedded`.
- `node --test server/sandbox.test.mjs` passes 11 tests, including real Docker
  container and named-volume execution. The same suite passes 11/11 with
  rootless Podman.
- `node --test server/distributed-sandbox-broker.test.mjs` passes the ownership
  token regression test.
- `npm.cmd run smoke:distributed` passes against the running Compose profile.
  The latest run completed 19 tasks across `worker-a`, `worker-b`, and
  `worker-c`, observed 40 REST and 40 SSE events, replayed after sequence 20,
  confirmed sandbox cleanup, and passed cancellation and dead-letter probes.
- `npm.cmd run smoke:distributed:provider` is implemented as a protected
  live-provider DAG smoke. It refuses demo/offline configuration, verifies two
  or more workers and an `api-a`/`api-b` gateway, checks gapless events, and
  requires a fresh succeeded effect with one attempt and no replay.
- `npm.cmd run verify:compose-provider-scope` proves from rendered Compose
  configuration that `TANDEM_MODEL_API_KEY` reaches only `api-a` and `api-b`,
  never workers or infrastructure services.
- `npm.cmd run verify` passes the clean aggregate gate with 172 backend tests
  discovered, 163 passed, and nine environment-gated skips; all 26 frontend
  tests pass.
- `npm.cmd run build` passes with 1,852 transformed modules and 32 chunks. The
  initial entry is 259.15 kB (81.22 kB gzip), the shared chunk is 168.98 kB
  (51.44 kB gzip), and the lazy workspace chunk is 54.74 kB (16.29 kB gzip);
  the current build does not emit a Vite large-chunk warning.
- `npm.cmd run test:e2e` passes in headless Microsoft Edge. It drives
  registration and DAG chat through the production frontend and HTTP server,
  verifies four persisted role-isolated specialist PIDs and ten ordered SSE
  events, reloads the conversation, resumes a failed synthesizer with attempt
  2, and cancels an active workflow while confirming zero remaining provider
  requests and process reaping. The exact evidence is in
  [17-BROWSER-E2E.md](17-BROWSER-E2E.md).
- Public DAG chat coverage uses `POST /api/chat` with `options.taskGraph` and
  asserts ordered `workflow_event` SSE delivery, task lifecycle, final output,
  graph persistence, and replay after a cursor.
- Resume coverage exercises the public HTTP endpoint, wrong-run conflict,
  incremental event replay, live-lease rejection, demo-mode rejection, and
  viewer rejection.
- Frontend coverage verifies that the composer sends the full four-node graph,
  the agent panel exposes graph topology and dependencies, and the workspace
  renders persisted workflow events.
- Runtime metrics cover durable queue and worker state, claim latency, retry
  and lease events, sandbox outcomes, streaming admission, SSE lifecycle,
  provider errors, and cancellation without a false provider failure. The
  scrape endpoint, sample bounds, and process-local boundaries are documented
  in [16-METRICS-CONTRACT.md](16-METRICS-CONTRACT.md).
- OpenAPI `0.5.0` documents 78 paths, 88 operations, and 130 schemas. Route
  matching, universal successful-body schemas, the bodyless `204` exception,
  examples, and representative live envelopes are checked in
  [23-OPENAPI-RESPONSE-CONTRACTS.md](23-OPENAPI-RESPONSE-CONTRACTS.md).
- Hybrid lexical and embedding retrieval, migration 9, remote fallback, and
  relevance tests are recorded in [24-SEMANTIC-SEARCH.md](24-SEMANTIC-SEARCH.md).
- The authenticated workspace shell and nine major product surfaces are lazy
  loaded, and the current build has 32 chunks with no large-chunk warning.
- readiness, provider detection, worker authentication, correlation, and
  graceful draining were smoke-tested locally;
- graph validation, durable claims, lease fencing, retry, replay, resume, and
  worker API behavior have automated tests.
- a one-process solo SSE frontier sweep passed through 512 streams under the
  recorded synthetic stress assertions, degraded at 768, and completed 4,096
  only as a breaking-point experiment;
- four process-isolated DAGs ran 16 overlapping specialist workers with health
  p99 45.8 ms and no surviving worker process.

Mocked in tests:

- remote worker HTTP boundaries;
- process spawning in worker tests;
- container runtime success, failure, cancellation, and cleanup behavior in
  sandbox tests.

Verified on the implementation host but not yet in hosted CI:

- real Docker container and named-volume lifecycle execution with Docker
  29.3.1; the focused suite passed 16 of 16 tests on 2026-12-18;
- rootless Podman container and named-volume lifecycle execution with Podman
  5.8.10/5.8.11; the focused suite passed 16 of 16 tests on 2026-12-18;
- local Windows Edge browser E2E, including reload, resume, cancellation,
  provider cleanup, worker management, and clean process-tree teardown;

Not verified in this workspace:

- hosted Podman execution remains unverified;
- Windows bind-mount compatibility across every Docker Desktop configuration;
- multi-host deployment, PostgreSQL failover, and replicated high availability;
- a successful hosted live-provider smoke; implementation, credential scoping,
  and the protected workflow job exist, but the workflow has not yet been
  dispatched with a repository environment secret;
- an 8,192-stream experiment, which was skipped because available memory was
  below the chosen safety margin;
- supported normal capacity at 512 or 4,096 streams. The stress assertions are
  not an SLA.

## Important Non-Claims

Do not describe this iteration as:

- "all agents are sandboxed" because local specialists use process isolation;
- "distributed HA" because PostgreSQL, the repository authority, and the
  sandbox broker are single-host/single-instance trust boundaries;
- "autonomous agent swarm" because graph topology is bounded request data;
- "deterministic replay" because model calls are not recorded as token-level
  deterministic inputs;
- "unrestricted code execution" because there is no host terminal and the
  remote sandbox mounts the repository read-only.

Those boundaries are deliberate. They keep the system inspectable and make the
next scaling decision explicit.

## Recommended Reading Order

For a first pass:

1. Run the Windows runbook.
2. Read the architecture and DAG pages.
3. Read the lease page.
4. Trace one `POST /api/chat` request with `options.taskGraph`.
5. Trace one worker claim and completion.
6. Run the focused tests.
7. Complete the ownership exercises in the learning guide.

For an interview or portfolio review:

1. Explain why prompts are not agents.
2. Explain why a graph is better than a fixed pipeline.
3. Explain why the lease token is hashed and fenced.
4. Explain why resume rejects a live lease.
5. Explain why SQLite is appropriate here and where it stops being
   appropriate.
6. Explain the difference between local process isolation and remote container
   isolation.

## Remaining Required Work

1. Retain the final hosted verification and compose smoke result in
   [37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md).
2. Observe the optional hosted browser, real-container, and protected
   live-provider jobs; the mandatory hosted verification and Compose jobs have
   already passed.
3. Dispatch the protected real-provider smoke from GitHub Actions and record
   its run URL, then extend provider-failure probes to timeout, cancellation,
   and upstream error behavior.
4. Observe the hosted Podman job and test additional Docker Desktop
   storage-driver/mount combinations.
5. Add multi-host scheduling and managed PostgreSQL failover only as a separate
   architecture and operations project.

The implemented proof is the single-host distributed profile documented in
[33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md](33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md).
It is not a claim of multi-host production readiness.
