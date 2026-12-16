# Tandem Production Runtime Upgrade

This folder is the current source of truth for the durable agent runtime added
to Tandem Agent Workspace. It explains what was built, why the present design
was chosen, how to operate it, how to study the source, and which boundaries
remain unverified.

The application source is in the project root, one directory above
`PROJECT_DOCUMENTATION`.

## Capability Matrix

| Capability             | Current implementation                                                                     | Honest boundary                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Parallel DAG executor  | Ready tasks with satisfied dependencies are claimed up to graph concurrency                | Bounded by graph limits and SQLite claim serialization                                                    |
| Dynamic agent topology | Graph nodes, roles, edges, retry policy, and timeouts are request data persisted in SQLite | Data-driven bounded topology, not unrestricted autonomous planning                                        |
| Distributed workers    | Bearer-authenticated HTTP claim/heartbeat/complete/fail protocol                           | Single-host control plane; tests mock network and process boundaries                                      |
| Persistent queues      | SQLite task rows, attempts, leases, fencing hashes, retries, and expiry recovery           | WAL and `BEGIN IMMEDIATE`, not replicated queue HA                                                        |
| Checkpoint and replay  | Versioned checkpoint snapshot plus monotonically ordered events                            | State replay, not deterministic provider-token replay                                                     |
| OS sandbox             | Docker/Podman, fail-closed, read-only repo, no network, resource limits                    | Docker lifecycle verified locally on 2026-12-16; Podman remains unverified                               |
| Server contracts       | Checked JavaScript contracts at provider, IPC, HTTP, SQLite, and queue boundaries          | Runtime remains JavaScript; static checks do not replace integration tests                                |
| Knowledge search       | Lexical plus local or remote embedding similarity                                          | Local feature hashing is approximate; no large-corpus relevance benchmark                                 |

## Key Runtime Facts

- Schema version: `9`.
- OpenAPI version: `0.4.0`; 63 paths, 69 operations, and 103 schemas.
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

## Architecture in One Page

```text
React workspace
    |
    | authenticated HTTP + SSE
    v
Express API
    |
    +-- auth, CSRF, rate limits, audit, usage
    +-- model provider bridge
    +-- repository tools and proposals
    |
    v
Durable DAG orchestration
    |
    +-- SQLite graph, tasks, edges, attempts, checkpoints, events
    +-- local process-isolated specialists
    +-- bearer-authenticated remote worker protocol
             |
             v
        Docker/Podman sandbox
```

The API server owns workspace identity, provider credentials, durable state,
SSE delivery, and operator APIs. Local specialist attempts are separate Node
processes. Remote worker attempts run through the container sandbox. The two
paths are related but not identical security boundaries.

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
- `.github/workflows/ci.yml` configures mandatory locked-install verification
  plus manually dispatched Windows browser and Ubuntu real-container jobs. The
  workflow is not yet observed from hosted CI because the workspace has not
  been connected to GitHub's hosted Actions service.
- `npm.cmd run verify` passes the server static checks, both suites, and the
  production build with Docker enabled. The backend run discovered 134 tests:
  133 passed and only the PostgreSQL copy/rollback integration test was skipped
  because `TANDEM_TEST_POSTGRES_URL` was not supplied to that aggregate run.
  The dedicated embedded PostgreSQL command passed all 4 tests. The frontend
  run passed 26 tests across 5 files.
- `npm.cmd run build` passes with 1,852 transformed modules and 31 chunks. The
  two main JavaScript chunks are 315.32 kB and 168.98 kB; the current build
  does not emit a Vite large-chunk warning.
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
- Frontend coverage verifies that the composer sends the full five-node graph,
  the agent panel exposes graph topology and dependencies, and the workspace
  renders persisted workflow events.
- Runtime metrics cover durable queue and worker state, claim latency, retry
  and lease events, sandbox outcomes, streaming admission, SSE lifecycle,
  provider errors, and cancellation without a false provider failure. The
  scrape endpoint, sample bounds, and process-local boundaries are documented
  in [16-METRICS-CONTRACT.md](16-METRICS-CONTRACT.md).
- OpenAPI `0.4.0` documents 63 paths, 69 operations, and 103 schemas. Route
  matching, response schemas, examples, and representative live envelopes are
  checked in [23-OPENAPI-RESPONSE-CONTRACTS.md](23-OPENAPI-RESPONSE-CONTRACTS.md).
- Hybrid lexical and embedding retrieval, migration 9, remote fallback, and
  relevance tests are recorded in [24-SEMANTIC-SEARCH.md](24-SEMANTIC-SEARCH.md).
- Nine non-initial frontend surfaces are lazy loaded, and the current build has
  31 chunks with no large-chunk warning.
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

Not verified in this workspace:

- a real Docker or Podman container execution. The real lifecycle test is
  implemented but gated by `TANDEM_SANDBOX_TEST_IMAGE`; Docker Desktop's engine
  was not running when checked on 2026-12-09;
- Windows bind-mount compatibility across Docker Desktop configurations;
- multi-host SQLite or replicated high availability;
- remote model-provider calls from worker containers.
- an 8,192-stream experiment, which was skipped because available memory was
  below the chosen safety margin;
- supported normal capacity at 512 or 4,096 streams. The stress assertions are
  not an SLA.

## Important Non-Claims

Do not describe this iteration as:

- "all agents are sandboxed" because local specialists use process isolation;
- "distributed HA" because SQLite is still the single-host authority;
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

1. Run the real Docker/Podman container lifecycle test on a host with a
   usable Linux engine. The current test is gated and skipped; this remains
   blocked rather than waived.
2. Connect the workspace to a Git host and observe the configured CI workflow
   end to end. The workflow is configured, but hosted execution is unobserved
   because this workspace is not a Git repository.

The documented PostgreSQL, remote-provider gateway, dead-letter, artifact
storage, and stronger network-enrollment items are future scale extensions,
not current production claims.
