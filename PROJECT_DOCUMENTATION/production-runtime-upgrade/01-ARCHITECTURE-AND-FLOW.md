# Architecture and Request Flow

## Purpose

This page describes how a graph request becomes durable state and streamed
events, where process and trust boundaries sit, and which component owns each
piece of truth.

## System Context

Tandem is a browser workspace backed by one Node.js API process and one SQLite
database on the same host. It can call a local or remote OpenAI-compatible
model provider.

```text
+-------------------+
| React 19 frontend |
+---------+---------+
          |
          | HTTP, SSE, session cookie, CSRF
          v
+---------+-------------------------------+
| Express API                             |
|                                         |
| auth and workspace membership           |
| request validation and rate limiting    |
| model provider bridge                    |
| repository tools and proposals          |
| SSE delivery and cancellation            |
| operator and worker routes               |
+---------+-------------------------------+
          |
          | SQLite transactions
          v
+---------+-------------------------------+
| SQLite WAL database                     |
|                                         |
| workspaces and auth                     |
| agent runs and workflow runs             |
| durable graphs, tasks, edges             |
| attempts, leases, checkpoints, events    |
| workers and audit records                |
+---------+-------------------------------+
          ^
          |
          | bearer-authenticated worker API
          |
+---------+-------------------+
| remote-worker process   |
|                         |
| claim                   |
| heartbeat               |
| Docker/Podman execution |
| complete or fail        |
+-------------------------+
```

The control plane is single-host because SQLite is the authority. Remote
workers can run on other machines, but they are clients of this one control
plane.

## Main Components

| Component | Responsibility | Source |
| --- | --- | --- |
| React frontend | Workspace UI, chat stream rendering, graph/status presentation | `src/` |
| Express API | Authentication, validation, routes, SSE, lifecycle | `server/app.mjs` |
| Provider bridge | Model selection, request construction, streaming | `server/provider.mjs`, `server/runtime.mjs` |
| DAG normalizer | Graph validation and ordering | `server/task-graph.mjs` |
| Durable runner | Claim loop, local execution, heartbeat, retry, cancellation | `server/task-runtime.mjs` |
| Orchestrator | Graph creation, local specialist bridge, replay, resume | `server/multi-agent-orchestrator.mjs` |
| Workspace store | SQLite persistence and transaction logic | `server/database.mjs` |
| Worker API | Bearer authentication and task protocol | `server/worker-api.mjs` |
| Remote worker | Polling, execution, sandbox invocation | `scripts/remote-worker.mjs` |
| Sandbox | Docker/Podman argument construction and execution | `server/sandbox.mjs` |
| Migrations | Schema evolution to version 6 | `server/migrations.mjs` |

## Source of Truth

The database is authoritative for durable graph execution:

- a workflow is running only while `agent_workflows.status = 'running'`;
- a task is claimable only while `agent_tasks.status = 'queued'`;
- dependencies must all be `completed`;
- a worker owns an attempt only while its attempt is `running`, its lease is
  unexpired, and its raw token hashes to the stored hash;
- event order is the `run_events.sequence` value;
- completed task output is stored in `agent_tasks.output_json`.

SSE is a presentation and observation channel. A disconnected browser does not
roll back a committed task.

The model's prose is not the source of truth. The durable task rows, attempt
rows, and events are.

## Graph Request Flow

### 1. Browser request

An authenticated owner or viewer sends `POST /api/chat` with a message and
possibly `options.taskGraph`.

The route validates:

- message or attachment content;
- attachment count and field size;
- history and knowledge limits;
- optional graph shape;
- workspace access;
- rate limit state.

### 2. Route selection

If the provider is configured for live mode and
`body.options.taskGraph` exists, the API calls:

```text
multiAgentDagChatStream(body, response, runtime)
```

Without a task graph, the request follows the existing single-agent or fixed
team path.

### 3. Graph normalization

`normalizeTaskGraph`:

- checks the graph object and name;
- validates unique node keys and supported roles;
- merges explicit `dependsOn` values and edge objects;
- rejects unknown nodes and self-dependencies;
- detects cycles;
- computes a deterministic topological sequence;
- computes depth;
- clamps retry, timeout, and concurrency values to server bounds.

The normalized graph is then persisted, not recomputed from a prompt later.

### 4. Workflow creation

The orchestrator creates:

- one `agent_runs` row for the high-level run;
- one `agent_workflows` row for the graph;
- one `agent_tasks` row per node;
- one `agent_task_edges` row per dependency;
- initial workflow events.

The workflow starts with queued tasks and graph concurrency stored on the
workflow row.

### 5. Claim loop

The durable runner repeatedly:

1. expires stale leases;
2. fails tasks blocked by failed dependencies;
3. checks workflow status;
4. claims ready tasks up to concurrency;
5. starts execution for every claim;
6. waits for a completion or a short poll interval.

There are two claim clients:

- the local runner, using a generated local worker ID;
- remote workers, using the HTTP worker protocol.

Both use the same database claim method.

### 6. Task execution

For a local task, the orchestrator executes a process-isolated specialist
through the server-side model bridge.

For a remote task, the remote worker receives the task and dependency outputs,
executes the configured command inside Docker/Podman, and posts the output
back.

The remote worker never receives the model provider API key.

### 7. Completion

On success, the worker sends the lease token and output. The server checks:

- workspace ownership;
- workflow ownership;
- worker ownership where applicable;
- attempt status;
- lease hash;
- lease expiry;
- task state.

The completion transaction updates the attempt, task, checkpoint, and event in
one SQLite transaction.

### 8. Dependents become ready

A queued task becomes claimable only when every dependency row is
`completed`. Because readiness is derived from persisted rows, a server
restart does not lose the dependency decision.

### 9. Workflow completion

When every task is completed, the workflow becomes `completed`. If no task is
running or queued and at least one required task failed, the workflow becomes
`failed`. Cancellation creates a terminal `cancelled` workflow.

## Event Flow

Events are appended with a per-workflow sequence:

```text
1  task.started
2  task.completed
3  task.started
4  task.lease_expired
5  task.started
...
```

Event writes happen inside the same transaction as the state transition when
possible. Clients can reconnect with:

```text
GET /api/agent-workflows/:id/events?after=17&limit=500
```

The `after` value is exclusive. Sequence ordering is stable.

## Process Boundaries

### API process

Owns:

- sessions and CSRF;
- workspace authorization;
- provider credentials;
- SQLite;
- worker tokens and lease hashes;
- SSE response objects;
- repository proposal approval;
- server shutdown.

### Local specialist child process

The parent spawns a child for each specialist execution. This gives the task a
separate V8 heap and process lifecycle, and allows the parent to terminate a
stuck child.

It is not a container sandbox. The child runs under the same operating-system
user unless a separate deployment mechanism says otherwise.

### Remote worker process

The remote worker is a separate process and may be on another host. It has:

- its own bearer token;
- its own configured repository mount path;
- its own executor command;
- no model provider credentials by default.

### Container sandbox

Only the remote worker invokes the sandbox for task execution. The container:

- has no network;
- mounts the repository read-only;
- runs as a non-root user;
- drops Linux capabilities;
- has PID, memory, CPU, and temporary-filesystem limits.

## Trust Boundaries

| Boundary | Trusted input | Must be verified |
| --- | --- | --- |
| Browser to API | Authenticated session | CSRF, workspace role, request shape |
| API to provider | Server-held credentials | Model response shape and timeout |
| Worker to API | Bearer token | Worker status, workspace, role, lease token |
| API to database | Process-local code | SQL parameters, workspace filters, transactions |
| Remote worker to container | Executor command | Runtime availability, image, mount, limits |
| Container to host repository | Read-only mount | No writable host mount |

## Concurrency Model

The API process still has one JavaScript event loop. That is sufficient for
SSE fan-out and database polling only if blocking work is avoided.

The implementation follows these rules:

- repository traversal is asynchronous and cached;
- task claims are short SQLite transactions;
- model streaming uses asynchronous I/O;
- local specialists are separate processes;
- remote execution is outside the API process;
- per-workflow concurrency is bounded;
- worker concurrency is bounded.

CPU-heavy work in the API event loop remains a risk. A production deployment
should measure event-loop lag and move expensive parsing or transformation out
of the request path.

## Graceful Shutdown

`server/index.mjs` handles `SIGINT` and `SIGTERM`:

1. stop accepting new connections;
2. wait for normal close;
3. force close after `TANDEM_SHUTDOWN_TIMEOUT_MS`;
4. close the API and database during `api.close()`.

On the next startup, `reconcileInterruptedAgentWorkflows()` marks running
workflows as interrupted or completed and expires their running attempts.
The operator can then resume an interrupted workflow.

## Failure Domains

| Failure | Effect | Recovery |
| --- | --- | --- |
| Browser disconnects | SSE stops | Durable run continues; replay events later |
| API process crashes | All local execution stops | Startup reconciliation marks workflows interrupted; resume after no live lease |
| Worker process crashes | Its attempt stops heartbeating | Lease expires; task requeues or exhausts attempts |
| Provider times out | Task attempt fails | Retry policy applies |
| Dependency fails | Dependent task becomes blocked | Workflow eventually fails |
| Sandbox runtime unavailable | Remote attempt fails closed | Fix runtime; retry/resume |
| SQLite unavailable | Control plane unavailable | Restore host and database; no HA claim |

## Scaling Path

This implementation is a defensible single-host runtime. The next step is not
to add more prompt roles. The next step depends on the measured bottleneck:

- event-loop lag: move CPU work out of the API process;
- SQLite claim contention: use PostgreSQL and a queue with row locking;
- worker saturation: add workers and partition by roles;
- provider latency: add provider-side concurrency and quota management;
- artifact size: move outputs from SQLite JSON to object storage;
- multi-host availability: introduce a replicated control plane and explicit
  consistency design.

## Architecture Invariants

Keep these true when changing the runtime:

1. A task cannot be completed twice by two active leases.
2. A stale worker cannot write after its lease is fenced.
3. A workspace filter is present on every cross-workspace query.
4. A graph cycle cannot be persisted.
5. A disconnected SSE client cannot roll back a committed task.
6. A remote worker cannot read provider credentials.
7. A sandbox failure never falls back to host execution.
8. A resume does not race a live attempt.
9. Event sequence is monotonic within a workflow.
10. The database remains authoritative over the UI.
