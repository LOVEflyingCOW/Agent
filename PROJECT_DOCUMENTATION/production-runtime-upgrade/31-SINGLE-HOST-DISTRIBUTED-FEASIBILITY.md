# Single-Host Distributed Runtime Feasibility Study

## Status

Feasibility study completed on 2026-12-16.

This document evaluates the initial eight-phase proposal to run several Tandem
API instances and workers on one machine with Docker Compose and PostgreSQL.
The proposal was supplied as a planning note and is intentionally not linked
here, so the repository remains self-contained. This document records the
assumptions and constraints that were evaluated; it does not implement the
proposal or change the current runtime.

The reviewed proposal was uncommitted at the time of this study. The source
and verification results below describe the repository at that same point.

## Executive Decision

**Conditional go for a staged single-host migration. No-go for implementing
the proposal literally.**

The direction is technically feasible. SQLite and the synchronous
`WorkspaceStore` are real structural limits. PostgreSQL can support concurrent
claims, durable event replay, and several application processes. The existing
task, attempt, lease, event, and worker models are useful foundations.

The proposal is not yet an implementation-ready plan because:

1. It promises "exactly once execution", which is not possible in general.
   Leases can ensure one current claim holder and one accepted completion.
   They cannot stop an external model call or repository write from occurring
   again after a crash and lease expiry.
2. PostgreSQL is described as a database replacement, but the current
   migration command only copies data. A new runtime store, transaction model,
   claim query, event ordering rule, and cutover procedure are required.
3. Turning synchronous methods into Promise-returning methods does not make
   SQLite concurrent. Awaiting inside a transaction callback can also allow
   another request to enter the same shared SQLite transaction.
4. Remote workers exist, but they do not yet own a complete agent attempt or
   call model providers. Moving execution out of the API needs a model and
   tool gateway, not just more workers.
5. A worker container that launches sandbox containers needs Docker daemon
   access. Mounting the Docker socket into a worker gives it host-level power,
   so this is a security boundary decision and not a Compose detail.
6. Several workers must not edit one shared working tree. A shared volume can
   demonstrate a path, but a single authoritative repository writer is needed
   for a defensible correctness contract.
7. The proposed `BIGSERIAL` event sequence does not guarantee observation order.
   PostgreSQL sequences can contain gaps, and two transactions can commit in a
   different order from the order in which they allocated sequence numbers.

The appropriate target is:

> Multiple stateless API processes and independent workers on one host, with
> PostgreSQL as the single authority, durable replay after reconnects, and
> explicit recovery from process death.

That target is useful and testable. It is not multi-host high availability,
and it should not be described as production-ready without separate security,
operational, and recovery evidence.

## Verified Baseline

### Source Snapshot

The proposal's counts have drifted. They still indicate the same scale of
change, but the implementation plan should use current measurements.

| Measurement | Proposal | Measured on 2026-12-16 |
| --- | ---: | ---: |
| Unique `WorkspaceStore` method names | 164 | 159 (160 regular-expression matches, with one duplicate name) |
| Files outside the store calling store methods | 9 | 9 |
| External store call sites | 231 | 227 |
| Lines in `server/app.mjs` | 2,798 | 2,676 |
| SQLite schema version | Not stated | 11 |
| Compose environment | None | None |

Useful entry points:

- [server/database.mjs](../../server/database.mjs) defines the direct SQLite
  store.
- [server/app.mjs](../../server/app.mjs) creates the store, owns `activeRuns`,
  and executes workflows during HTTP requests.
- [server/migrations.mjs](../../server/migrations.mjs) ends at schema version
  11.
- [scripts/migrate-sqlite-to-postgres.mjs](../../scripts/migrate-sqlite-to-postgres.mjs)
  copies SQLite data to PostgreSQL and explicitly says it does not switch the
  application runtime.

The existing runtime boundaries are already documented in
[25-RUNTIME-BOUNDARIES.md](25-RUNTIME-BOUNDARIES.md),
[26-SANDBOX-BOUNDARIES.md](26-SANDBOX-BOUNDARIES.md), and
[28-IDENTITY-TENANCY-BOUNDARIES.md](28-IDENTITY-TENANCY-BOUNDARIES.md).
This study does not reopen a capability those documents correctly mark as
future work.

### What the Current Runtime Actually Does

- `WorkspaceStore` owns `new DatabaseSync(dbPath)`. SQLite uses WAL mode,
  foreign keys, and `BEGIN IMMEDIATE`. Operations are synchronous.
- Claims, lease checks, completion, failure, retries, dead letters, and
  workflow events are already durable SQLite transactions.
- The claim is fenced with a lease token hash. An expired worker cannot submit
  an accepted completion after a replacement claim changes that hash.
- Event cursors and replay already exist. A live `workflow_event` is still
  delivered through a callback in the process running the workflow.
- `POST /api/agent-workflows/:id/resume` starts execution inside that HTTP
  request. `activeRuns` is an in-process cancellation and connection registry.
- Remote workers have authentication, claim, heartbeat, complete, fail,
  lease-fenced writes, and event replay endpoints. Their execution path does
  not receive provider credentials and runs a configured command in a
  read-only, network-disabled sandbox.
- Repositories and compensating transaction journals live under a local data
  directory. They are not shared storage or a repository service.
- Rate-limit buckets are process-local. Stream admission rows are durable and
  can coordinate processes that share a database, but ordinary request rate
  limits still do not.
- Metrics are process-local and scraped through `/api/metrics`. External
  metric snapshots are supplied by authenticated clients; there is no metric
  scraper or trace collector that aggregates replicas.

### Checks Run for This Study

The following results were observed locally:

| Check | Result |
| --- | --- |
| `npm run verify` | Passed lint, server/frontend type checks, tests, production build, and documentation link audit. Backend: 134 discovered, 131 passed, 3 skipped. Frontend: 26 passed. |
| `npm run test:postgres:embedded` | Passed all 4 tests, including live copy and schema rollback against embedded PostgreSQL. |
| `docker compose version` | Passed; Compose v5.1.1 is installed. |
| `docker info` | Failed because Docker Desktop's Linux engine pipe was unavailable. |

Consequently, this study did not start PostgreSQL 17, run the Compose stack,
execute a multi-container claim test, or validate a real container from inside
a worker container. PostgreSQL copy and rollback are verified; the proposed
distributed topology is not.

### Machine Constraints

The machine has 8 physical cores and 16 logical processors, Node 24.18.0, npm
11.16.0, 15.2 GB of RAM, and about 19.3 GB of free disk space when measured.
Only about 1.3 GB of RAM was free.

That is enough CPU for a small stack, but the free-memory reading is a
practical blocker for a comfortable PostgreSQL, reverse proxy, two API
replicas, three workers, fault proxy, collector, and dashboard stack. Docker
Desktop also needs memory for its Linux VM. Define a memory budget and stop
unrelated containers before treating a test run as evidence. A practical
minimum is 4 GB free for the infrastructure-only harness and more for the
full observability and fault-injection setup.

## Findings That Change the Proposal

### F-01: Replace "Exactly Once" With an Explicit Delivery Contract

There are three separate events:

1. a worker claims a task;
2. the worker performs an effect, such as calling a model or writing files;
3. the worker records a completion.

The database can guarantee that only one live claim holds the current fence
and that only the holder of that fence can record an accepted completion. It
cannot know whether a provider received a request or whether a file was
written before the worker died.

The recovery contract should be:

- attempts are **at least once**;
- an accepted terminal result is **fenced and deduplicated**;
- external effects are **exactly once only where the effect implements an
  idempotency key or equivalent protocol**;
- a stale worker is rejected and must not be able to complete or renew.

An idempotency key belongs to the logical operation, such as a plan step, not
to an individual retry attempt. A replacement attempt must reuse it so a
deduplicating sink can reject the second effect. A provider that offers no
idempotency facility can still have duplicate requests after a crash.

### F-02: Phase 1 Must Preserve SQLite Transaction Atomicity

Changing every store method from a value to `Promise.resolve(value)` changes
call-site shape but does not increase database concurrency. Worse, a shared
`DatabaseSync` connection has one transaction context. If an async
`transaction()` callback awaits a timer, provider call, or another store
method, another request can run statements on that same connection before the
first callback commits.

The data boundary should therefore be:

- an explicit asynchronous store contract for callers;
- a SQLite adapter whose transaction callback is internally synchronous;
- no `await` inside a SQLite `BEGIN IMMEDIATE` block;
- a PostgreSQL adapter that passes one checked-out transaction client to
  every statement in a transaction;
- one shared behavioral contract suite run against both adapters.

This is still a large mechanical change across callers, but the invariant is
clear and testable. The proposal should not promise "zero functional change"
without tests that cover transaction interleaving, nested calls, and rollback.

### F-03: PostgreSQL Is a Runtime Rewrite, Not a Driver Swap

The current copy command translates schema DDL, checks row counts, and can
roll back the target schema. It is a good migration foundation. It is not a
PostgreSQL store.

The new implementation has to handle:

- `?` placeholders versus `$1` parameters;
- `changes` and last-insert-rowid behavior;
- SQLite type affinity versus PostgreSQL booleans, timestamps, and JSON;
- case-insensitive comparisons and indexes;
- `ON CONFLICT` variants and conflict targets;
- transaction ownership on a pooled connection;
- claim selection with `FOR UPDATE SKIP LOCKED`;
- database-time lease expiry to avoid comparing timestamps produced by
  different hosts or processes;
- retry, expiry, dead-letter, and terminal replay in one transaction;
- pool exhaustion and transient connection errors.

The existing lease token hash, not merely the attempt number, is the fencing
credential. The attempt number can remain history and backoff input. Replacing
the token hash with a counter would weaken stale-writer detection unless the
counter is checked in every protected update.

SQLite and PostgreSQL stores should not be considered equivalent because both
pass endpoint tests. Store-level conformance and concurrent claim tests are
required.

### F-04: Per-Workflow Event Order Needs a Defined Allocator

The current SQLite event writer computes
`MAX(sequence) + 1` for a workflow inside a write transaction. A PostgreSQL
`BIGSERIAL` changes that rule. It prevents duplicate numbers, but it does not
guarantee that readers observe events in commit order:

- transaction A allocates sequence 100 and remains open;
- transaction B allocates 101 and commits;
- a reader sees 101 and advances its cursor to 101;
- transaction A commits, but a later `sequence > 101` query never returns 100.

Gaps also occur after rolled-back transactions.

Use a per-workflow ordering allocator protected by the workflow row or a
dedicated counter row, and insert the event in the same transaction. A reader
must never skip an uncommitted predecessor. A global `BIGSERIAL` can be an
internal identifier, but it should not be the replay cursor contract.

### F-05: SSE Failover Is At-Least-Once Delivery

Reconnecting with `after=lastProcessedSequence` can make the protocol
effectively duplicate-free for a client that persists that cursor. The server
cannot promise "no duplicate" for every disconnect: a process can die after
sending bytes and before knowing the client received or stored them.

The correct contract is:

- committed events never disappear or move to an earlier sequence;
- a live connection receives nondecreasing per-workflow sequences;
- reconnect begins strictly after the client's last processed sequence;
- the client deduplicates by event identity if it cannot persist its cursor
  atomically with handling the event;
- replay is complete, but delivery can repeat around an unacknowledged
  disconnect.

Polling one workflow once per SSE connection would multiply database load.
Each API replica should run a small shared event tailer that batches cursor
queries and fans out locally by workflow. PostgreSQL `LISTEN/NOTIFY` can wake
the tailer and reduce latency; periodic cursor polling remains the recovery
path because notifications are not durable. Redis Pub/Sub is an optional
latency optimization, not the event authority.

The HTTP disconnect policy must also be chosen explicitly. A dropped stream
should not accidentally cancel a durable workflow unless the request opts in
or the user submits a cancel operation.

### F-06: Repository Writes Need One Authority

The proposed shared-volume option is useful as a single-host prototype but is
not a safe default. Independent workers sharing a directory can overwrite
each other's changes and see half-applied proposals. The existing journal and
backup design relies on local filesystem behavior; a shared filesystem adds
locking, cache, rename, and failure behavior it does not currently model.

The stronger boundary is:

1. each worker receives a pinned baseline or isolated checkout;
2. it produces a change set with a baseline hash;
3. one repository authority acquires a per-repository lock;
4. it verifies the baseline, applies through the recovery journal, and
   records the commit;
5. a conflicting change is rejected and must be recalculated.

This authority can be a dedicated process on the same machine. It limits
repository write throughput, which is preferable to corrupting a working
tree. Cross-machine workers should use the same HTTP or artifact interface,
not a mounted directory.

### F-07: Worker Separation Includes Execution and Credentials

Today the API owns workflow execution and provider access. Remote workers can
claim a task, but they do not perform the full model-backed agent loop.
Making APIs stateless requires more than removing the local orchestration
call:

- the API validates and persists a workflow, then returns or attaches to its
  event stream;
- a worker owns the claimed task through sandbox execution and completion;
- downstream readiness is computed from committed state, not a local loop;
- provider access is granted through a control-plane model gateway, scoped
  short-lived credentials, or an explicitly trusted executor domain;
- cancellation is a durable request observed by the worker, followed by real
  process and container reaping.

Expired leases reclaim work. They do not kill an old worker or its container.
The worker supervisor needs a cancellation path for both local child processes
and sandbox containers. A provider that ignores cancellation may still finish
and bill a request; that cannot be undone by deleting a database row.

### F-08: Containerized Workers Must Not Receive the Raw Docker Socket

A worker container that calls Docker to create sibling sandboxes normally
needs the host daemon socket. Access to that socket is effectively root-level
control of the Docker host. It would let a compromised worker start a
privileged container or mount arbitrary host paths, bypassing the sandbox's
intended limits. Windows Docker Desktop makes nested access less portable as
well.

For this single-host project, the safer options are:

- run the worker supervisor as a trusted host process and let it launch
  untrusted sandbox containers as siblings;
- expose a narrow sandbox broker with a restricted create/stop/status API and
  fixed images, mounts, and limits, while acknowledging that the broker is
  still security-sensitive;
- use a separate VM or dedicated Docker host when the threat model requires
  stronger separation.

Do not mount the daemon socket into a worker that is allowed to execute
model-generated commands. That configuration would invalidate the security
claim regardless of the arguments used to create the inner container.

### F-09: RLS Requires a Transaction-Bound Tenant Context

PostgreSQL row-level security cannot be made reliable by middleware that
executes `SET LOCAL app.workspace_id` through a pool before the domain query.
The setting belongs to a connection and transaction; a pooled query can use a
different connection.

Every tenant-aware operation needs a transaction-scoped context on the same
checked-out client. The runtime database role must not own the tables and
must not have `BYPASSRLS` or superuser status. Worker and migration roles need
separate, explicit rules because a worker may legitimately process operations
for more than one workspace.

Tests must connect directly with the runtime role and issue SQL, not only use
HTTP routes that already contain an application membership check. A bypass in
the application layer must still be stopped by the database.

### F-10: Observability Should Use a Collector

Prometheus remote write directly from each Node process couples business code
to one metrics vendor/protocol and requires handling retries and buffering in
every replica. OpenTelemetry instrumentation exporting OTLP to one Collector
is the cleaner boundary. The Collector can expose Prometheus scrape endpoints
or write to a metrics backend and can receive traces and logs consistently.

Metrics should follow the product's real workload:

- time to first durable workflow event and first model token;
- p50/p95/p99 interval between events under a specified SSE stream count;
- queue wait and scheduling delay;
- claim contention and empty claims;
- lease expiry, reclaim, and stale-completion rejection counts;
- cancellation request to confirmed process/container exit;
- event-tailer lag and database pool saturation;
- retries, dead letters, provider latency, and provider errors.

Trace context should follow W3C `traceparent` across API, worker HTTP calls,
provider calls when supported, and database spans. Logs should carry
`requestId`, `traceId`, `workspaceId`, `workflowId`, and `taskId`. Do not use
unbounded user content as metric labels.

## Phase-by-Phase Assessment

| Phase | Verdict | Why the estimate changes |
| --- | --- | --- |
| 0. Compose harness | Feasible, conditional | Not zero-risk. Needs a test gateway, worker bootstrap, deterministic executor, and a working Docker engine. |
| 1. Async store boundary | Feasible, high churn | Correct direction, but async SQLite transactions are a correctness trap. A shared adapter contract is essential. |
| 2. PostgreSQL runtime | Feasible, highest effort | This is the center of the migration. The existing command copies data but supplies no runtime store. |
| 3. Multi-instance SSE | Feasible, redesign required | The durable event table is the right source. Use shared cursor tailers, explicit replay semantics, and shared cancellation/rate-limit state. |
| 4. Remote repositories | Partly feasible as written | Shared volume is prototype-only. A single repository writer or isolated patches are required for correctness. |
| 5. API/worker split | Feasible, larger than stated | Must move execution ownership, provider access, cancellation, and sandbox supervision, not only spawn more processes. |
| 6. Observability | Feasible | Use OpenTelemetry plus Collector and define agent/SSE SLOs. Current metrics remain process-local. |
| 7. RLS and tenant hardening | Feasible after PostgreSQL | Requires transaction-scoped context, a restricted role, worker policies, and direct SQL tests. Docker secrets alone are not a production secret manager. |
| 8. Chaos and release gate | Partly feasible on one host | Can test process deaths, Compose restarts, database interruptions, reconnects, and lease expiry. Cannot prove physical partition, host loss, or real clock skew. |

### Phase 0: Build a Reproducible Harness First

The intent is right: create an observable environment before changing the
runtime. The claim of "no risk" is not.

A Compose service with a fixed published port cannot simply be scaled with
`--scale api=2`. Put a reverse proxy or test-only gateway in front of API
replicas, or have the test client address replicas on the Compose network.
Provision a test workspace, worker identities, and tokens without making the
test backdoor available in normal startup.

The smoke test should use a deterministic executor and an idempotent effect
sink. It should prove database coordination, not depend on an external model
or an arbitrary shell command. Model calls belong in a separate provider smoke
test.

### Phase 1: Extract a Store Boundary

Do not create a large branch of promise wrappers without a contract. First
define the shared contract for core transactions:

- create and read a workflow;
- claim a ready task;
- reject a stale fence;
- renew and expire a lease;
- complete or fail with retry/dead-letter behavior;
- append and replay events;
- cancellation and terminal replay.

Use the contract suite against SQLite, then PostgreSQL. Keep SQLite transaction
callbacks free of `await`. Callers may become asynchronous without treating
Promise wrapping as a concurrency improvement.

### Phase 2: Make PostgreSQL the Runtime Authority

Implement the durable workflow slice first and prove it under concurrency
before translating every unrelated query. Expand until all store methods
needed by production routes pass the common suite.

The final cutover needs a maintenance and rollback rule. A one-way copy does
not support rollback after PostgreSQL begins accepting writes. The safe
default is:

1. stop writers;
2. take a final SQLite snapshot;
3. copy and verify into PostgreSQL;
4. start the PostgreSQL runtime in a controlled cutover;
5. keep the untouched snapshot for rollback before new writes, or use
   forward recovery after writes begin.

A reverse migration or dual-write system would be a separate project and
should not be added casually.

### Phase 3: Make Events and Cancellation Replica-Safe

Keep `run_events` as the source of truth. A request that starts a workflow
should enqueue it and subscribe to durable events. The same API process does
not have to execute it.

Use a shared tailer per replica, cursor-based catch-up, optional
`LISTEN/NOTIFY` wakeups, and local fan-out. Rate limits and other global
admission controls also need shared storage; otherwise two replicas each grant
the full process-local allowance.

Cancellation should update durable workflow/task state and notify the worker.
The worker supervisor then stops renewing, aborts the child, and terminates
and confirms cleanup. Lease expiry alone is not cancellation.

### Phase 4: Choose a Repository Boundary Before Worker Scale

For a quick local demonstration, a shared volume with one writer can be used.
It should be labelled a prototype. For the architectural target, implement a
repository authority that accepts isolated change sets and controls commit
order.

Repository-level fencing and baseline hashes matter even on one machine.
Without them, two workers can both pass their own local checks and publish
incompatible changes.

### Phase 5: Separate Scheduler, Worker, and Sandbox Supervisor

The API should validate, persist, authorize, and expose status. A worker should
claim work and own the attempt until its fenced result is recorded. A sandbox
supervisor should create, monitor, cancel, and reap untrusted processes or
containers.

Provider credentials should stay behind a narrow interface where possible. A
control-plane model gateway preserves central auditing, quota, and key
rotation, at the cost of an extra network and failure boundary. Direct
short-lived credentials are simpler in a trusted worker but enlarge the
credential blast radius.

The proposal's "rolling upgrade" test should distinguish:

- graceful worker shutdown: stop claiming, finish or release, then exit;
- forced worker death: lease expires and a replacement attempts the task;
- orphaned child process or container: supervisor recovery reaps it;
- provider request already sent: cancellation is best effort and may not
  retract an upstream effect.

### Phase 6: Instrument Before Tuning Replica Count

Add trace and request correlation at the API and worker boundaries, plus
metrics for the durable queue and SSE delivery. Measure how many replicas are
useful before fixing a scale number. More Node processes use more logical
cores, but the PostgreSQL connection pool and write locks become the shared
bottleneck.

### Phase 7: Treat RLS as a Data-Access Design

Introduce a helper that checks out a connection, begins a transaction, sets
the workspace context, executes one domain operation, and commits or rolls
back. Do not let arbitrary code borrow a pooled client and forget the context.

Test:

- select, insert, update, delete, and join behavior across workspaces;
- operations with no tenant context;
- worker tasks and operator queries that cross workspaces;
- migrations and backup roles separately;
- connection reuse after a tenant transaction to ensure context cannot leak.

### Phase 8: Scope Chaos Claims to What the Host Can Prove

On one Windows host with Docker Desktop, the stack can exercise:

- killing API or worker containers;
- graceful drain versus `docker kill`;
- PostgreSQL restart and interruption through a TCP fault proxy;
- SSE reconnect during a replica restart;
- lease expiry and stale completion rejection;
- cancellation cleanup and surviving child/container checks;
- slow clients and repeated reconnects.

It cannot establish multi-host network partitions, physical machine loss,
managed database failover, different kernel/VM failure behavior, or real
cross-host clock skew. Lease comparisons should use database time, but that
does not validate an untested distributed clock deployment.

The claim test must observe effects at an idempotent sink. It should assert
one current lease holder, one accepted terminal completion, no stale-fence
write, and one logical effect after a deduplicated retry. With a sink that
does not deduplicate, a crash after the effect and before completion can
legitimately produce the effect twice.

## Recommended Sequencing

```text
Docker/memory gate
  |
  v
0  Harness with deterministic worker and idempotent sink
  |
  v
1  Async store contract + SQLite adapter (sync internals)
  |
  v
2  PostgreSQL workflow slice -> full store -> cutover exercise
  |
  +----> 6 Observability baseline        +----> 7 RLS after store exists
  |
  v
3  Durable events, shared tailer, cancellation, shared admission
  |
  +----> 4 Repository authority
  |
  v
5  Worker execution ownership, model gateway, sandbox supervision
  |
  v
8  Fault suite and release gates, extended throughout
```

Phase 1 and Phase 2 should remain separate reviewable changes, but they
should not be separated by a long period without feedback from PostgreSQL.
Build the store interface and a small PostgreSQL workflow slice together as a
vertical architectural spike. Then expand the same tested contract across the
remaining domains. This reduces the chance that 159 method shapes are changed
before the transaction and concurrency model is proven.

Observability should start before scale tuning. RLS should wait until the
PostgreSQL access layer can carry transaction-scoped context.

## Revised Release Gates

The Definition of Done in the proposal should be replaced by these outcome
statements:

1. A task has at most one live fence holder, and an accepted terminal
   completion cannot be written with a stale fence.
2. Retries are acknowledged as additional attempts. A logical effect is
   counted once only when its sink enforces the shared operation idempotency
   key.
3. Every committed workflow event is observable through a cursor after a
   reconnect. Live sequences are nondecreasing per workflow; an
   unacknowledged disconnect may replay an event, which the client can
   deduplicate.
4. Cancellation is durable, reaches the executing worker, and ends in observed
   child/container reaping. Upstream provider cancellation is reported
   separately if the provider cannot confirm it.
5. Repository changes from concurrent workers are serialized by one authority
   or rejected on baseline conflict. No worker writes directly into another
   worker's working tree.
6. PostgreSQL holds all control-plane state needed by an API replica. Killing
   and replacing one API does not remove state required by another.
7. RLS is verified with a restricted direct SQL role and a transaction-bound
   workspace setting.
8. Metrics, logs, and traces correlate an API request with its worker attempt
   and event delivery.
9. The Compose test covers forced termination, lease expiry, database
   interruption, reconnect, and cancellation cleanup. Results state the
   number of streams, containers, memory limit, and host used.
10. The documentation states which guarantees are single-host experiments
    and which were not tested.

## Alternatives Considered

### Keep SQLite and One Process

This is the cheapest and most reliable option for the current local product.
It does not meet the multi-process goal. It should remain the default for
desktop/development until the PostgreSQL path passes equivalent tests.

### Use a PostgreSQL-Backed Job Library or Workflow Engine

`pg-boss`, Graphile Worker, and similar libraries already solve polling,
claiming, retries, and often leases. A durable workflow engine such as
Temporal solves a much larger orchestration problem but adds a server stack
and a different programming model.

Those are credible choices if the objective is to operate workflows with as
little custom queue code as possible. They still do not make arbitrary model
calls idempotent, provide RLS, or remove the need for an event delivery design.
For this project, the current task/event schema is already domain-specific and
the user wants to understand the mechanics; a small PostgreSQL adapter with a
shared contract suite is a reasonable first step. Re-evaluate a queue library
if custom lease and retry code continues to grow.

### Use Redis as the Queue Authority

Redis plus BullMQ is operationally familiar, but introduces a second state
authority. A task state commit and a Redis publication cannot be one atomic
transaction without an outbox. PostgreSQL already needs to hold tenant,
workflow, attempt, and audit state. Adding Redis initially increases failure
modes more than it removes them. It can be reconsidered only with a measured
use case.

### Shared Volume for Repositories

This is the shortest path to a same-machine demonstration. It should be kept
behind an explicit prototype mode. A repository writer service is the
preferred boundary because it makes ownership, locking, conflict detection,
and recovery testable independently of worker count.

### Direct Prometheus Remote Write From Every Process

This avoids a Collector process but makes each Node service responsible for
remote-write batching, authentication, retry, and buffering. A local
OpenTelemetry Collector is a simpler local topology and gives one place to
scrape or export all replicas.

### Kubernetes or a Service Mesh

Neither is necessary to prove the data and concurrency model on one host.
Compose is a better development harness. Kubernetes becomes relevant after
multi-host scheduling, network policy, and rolling deployment are real
requirements.

## Effort and Risk

The following are rough engineering ranges for one developer already familiar
with this repository, excluding learning time and external security review:

| Work package | Estimate |
| --- | ---: |
| Docker harness, gateway, deterministic executor, idempotent sink | 3-5 days |
| Store contract and async caller migration | 7-10 days |
| PostgreSQL runtime, tests, and cutover exercise | 15-25 days |
| Durable event tailer, replay semantics, cancellation, shared limits | 5-10 days |
| Repository authority and conflict/recovery tests | 10-15 days |
| Worker ownership, model gateway, sandbox supervision | 10-20 days |
| OpenTelemetry and dashboards | 5-10 days |
| RLS and restricted-role tests | 10-15 days |
| Fault-injection suite and release gate | 5-10 days |

Some work can run in parallel, especially observability and RLS after the
PostgreSQL store exists. The likely time to a credible single-host
scale-out prototype is roughly 3-4 months, and the full eight-phase scope is
roughly 4-6 months. The ranges are planning aids, not commitments. A security
review or provider-gateway requirement can expand the worker phases.

The largest risks are:

1. transaction mistakes during the asynchronous boundary change;
2. semantic drift between SQLite and PostgreSQL;
3. event reordering or cursor skips under concurrent commits;
4. duplicate model or file effects after crashes;
5. Docker socket privilege escalation or an unsafe nested-sandbox design;
6. concurrent repository writers corrupting a shared tree;
7. tenant context leaking through pooled connections;
8. testing on a memory-starved machine and treating timeouts as application
   limits.

## Recommended First Milestone

Before implementing all eight phases, run a time-boxed architecture spike:

1. start Docker Engine and confirm PostgreSQL 17 plus two API containers can
   run within the memory budget;
2. define the async store contract and shared tests for claim, fencing,
   completion, retry, and event append;
3. keep the SQLite adapter's transactions synchronous internally;
4. implement only the PostgreSQL workflow slice and run the same conformance
   tests;
5. run one deterministic DAG with three workers and an idempotent effect sink;
6. kill a worker between effect and completion and record the actual retry
   behavior;
7. write down the event cursor, worker credential, repository ownership, and
   sandbox supervisor decisions.

That milestone answers the expensive questions while the change is still
small. The full store conversion should begin only after it passes.

## Limits of This Study

This study is not a live validation of the proposed stack. The Docker engine
was unavailable, memory was low, and no PostgreSQL API replica or worker
cluster was started. PostgreSQL copy, schema rollback, and the existing local
verification suite passed. Those results support the feasibility judgment;
they do not prove concurrent claims, SSE failover, RLS, or container
lifecycle behavior in the proposed topology.

No multi-host deployment, OS-level security audit, or provider-side
idempotency guarantee is claimed.
