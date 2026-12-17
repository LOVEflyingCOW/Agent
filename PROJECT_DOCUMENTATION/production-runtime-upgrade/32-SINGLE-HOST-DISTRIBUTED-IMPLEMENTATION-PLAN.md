# Single-Host Distributed Implementation Plan

## Purpose

This plan is the execution companion to
[31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md](31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md).
It replaces the original planning note's phase order and acceptance claims
with repository-owned milestones that can be completed and verified one at a
time. The external planning note is not a dependency for following this plan.

The goal is not to make Tandem production-ready in one step. The goal is:

> Run several Tandem API processes and independent workers on one machine,
> with PostgreSQL as the shared authority, durable replay after reconnects,
> controlled repository writes, and observable recovery from process death.

The plan preserves SQLite as the local development and desktop runtime. It
does not require deleting the current implementation or replacing every
working feature before the first useful result.

## Success Conditions

The target is achieved when all of these are demonstrated in the local
Docker Compose environment:

1. Two API replicas serve requests through one entry point and share all
   required state through PostgreSQL.
2. Several workers claim ready DAG tasks without two active claims holding
   the same task fence.
3. Killing an API does not stop an already persisted workflow.
4. Killing a worker after a claim causes the task to be reclaimed after lease
   expiry; the old worker cannot write an accepted result with its stale
   fence.
5. A client that reconnects with its last processed event cursor receives all
   later committed events, even when it reconnects to another API replica.
6. Cancellation reaches the worker and ends with observed child/container
   cleanup, not only a changed database row.
7. Concurrent repository changes are serialized or rejected as baseline
   conflicts; workers never edit one shared working tree.
8. A normal model-backed task can execute outside the API process without
   exposing provider credentials to model-generated code.
9. Cross-workspace direct SQL through the runtime database role is rejected
   by PostgreSQL RLS.
10. Metrics, logs, and traces correlate an API request, worker attempt, and
    delivered workflow events.

External effects remain at least once unless their sink supports an
idempotency key. The completion record is fenced and accepted once. Those are
different guarantees.

## Scope Boundaries

Included:

- single-host Compose deployment;
- PostgreSQL runtime store;
- multiple API and worker processes on one host;
- durable event replay and cancellation;
- one authoritative repository writer;
- a restricted sandbox execution boundary;
- OpenTelemetry collection;
- PostgreSQL RLS;
- process and network-fault testing on one host.

Excluded:

- multi-host high availability and consensus;
- managed PostgreSQL failover testing;
- exactly-once external model or tool effects;
- arbitrary untrusted multi-tenant hosting;
- a distributed plugin marketplace or unrestricted agent topology;
- Redis until a measured need justifies another stateful service;
- Kubernetes before the single-host contracts are proven.

## Fixed Architectural Decisions

These decisions keep the work from branching into several partial
architectures. They can be changed only by recording the failure or
measurement that justifies the change.

### D1. PostgreSQL Owns Distributed State

In distributed mode, PostgreSQL stores identity sessions, workspaces,
workflows, tasks, attempts, leases, checkpoints, events, dead letters,
provider state, conversations, planner runs, and repository transaction
metadata.

SQLite remains available through the same store contract for local mode.
The runtime chooses one authority; it does not dual-write.

### D2. The Store Is an Async Port With Separate Adapters

Callers use an asynchronous store boundary. The SQLite adapter may perform
its statements synchronously inside a Promise-returning method, but its
transaction callback must not await. The PostgreSQL adapter checks out one
client for an entire transaction and passes that client through every
operation in the transaction.

Both adapters pass one shared contract suite. Success is not defined by both
classes having methods with similar names.

### D3. API Processes Enqueue; Workers Own Execution

Distributed mode does not run durable DAG orchestration inside the API
request. The API validates and persists the workflow, attaches to its event
stream, and allows workers to claim ready tasks.

The existing inline executor remains for local SQLite mode until the
distributed path has equivalent user-visible coverage.

### D4. Provider Credentials Stay Behind a Model Gateway

A worker proves its identity and current task fence to a model gateway
hosted by the control plane. The gateway selects the workspace provider,
applies quota and audit rules, calls the provider, and streams the response
to the worker. Provider keys are not copied into arbitrary worker or sandbox
containers.

The gateway is a control-plane boundary, not a guarantee that a provider
request is idempotent or cancelable.

### D5. Durable Events Are the Source of Truth

`run_events` remains authoritative. Live delivery is a cursor tail over
committed rows with local fan-out inside each API replica. PostgreSQL
notifications may wake the tailer, but polling catches missed notifications.
Redis is not required.

Each workflow has a gapless, ordered sequence allocated while holding that
workflow's ordering lock. A global PostgreSQL sequence is not the replay
cursor.

### D6. One Repository Authority Owns Working Trees

Workers receive an isolated snapshot or patch base. They submit a change set,
baseline hashes, and a stable operation key. One repository service verifies
the baseline, serializes writes per repository, runs the existing recovery
journal, and commits or rejects the change.

The repository service is one logical writer. A prototype shared volume is
not part of the normal distributed mode.

### D7. The Sandbox Broker Is the Only Component With Runtime Control

Untrusted workers never receive the Docker daemon socket. A narrow sandbox
broker creates approved containers, mounts only disposable work volumes,
enforces network/resource/user limits, supports cancellation, and reports
cleanup evidence.

The broker is part of the trusted computing base. Its limited API reduces the
attack surface exposed to a worker; it does not make the host daemon itself
safe. The threat model must say this explicitly.

### D8. Observability Enters Before Scale Tuning

API and worker services export OpenTelemetry traces and metrics to a local
Collector. Prometheus scrapes or receives metrics through the Collector.
Logs remain structured JSON and carry trace and tenant correlation fields.

## Target Topology

```text
                         Browser
                            |
                            v
                      Test gateway
                     /             \
                API replica A   API replica B
                     |               |
                     +-------+-------+
                             |
                             v
                     PostgreSQL 17
                     (single authority)

API replicas
  - auth, workspace and provider policy
  - workflow enqueue, status, replay and cancellation
  - worker API and model gateway
  - per-replica durable event tailer and local SSE fan-out

Workers (N replicas)
  - claim one fenced task attempt
  - call the model gateway, if the task needs a model
  - call the sandbox broker for isolated execution
  - submit repository change sets to the repository authority
  - heartbeat and submit a fenced result

Repository authority (one replica)
  - sole owner of the repository and transaction-journal volumes
  - serializes conflicting changes
  - records proposals and apply results in PostgreSQL

Sandbox broker (one trusted service)
  - only service with container-runtime control
  - fixed image allowlist and disposable mounts
  - cancellation and cleanup evidence

OpenTelemetry Collector
  - receives OTLP traces and metrics from API/workers
  - exposes metrics to Prometheus

Toxiproxy (test profile only)
  - sits between services and PostgreSQL for interruption tests
```

The three single-instance services are deliberate. PostgreSQL, the
repository authority, and the sandbox broker are not made highly available
by adding Compose replicas.

## Engineering Rules

1. Every milestone ends with `npm run verify` and its focused tests.
2. A milestone may not remove the working SQLite path before the distributed
   path passes the equivalent behavioral tests.
3. No transaction callback awaits after beginning a SQLite transaction.
4. No PostgreSQL domain query runs outside the transaction that supplied its
   client when the operation is transactional.
5. Lease expiry, retry, completion, stale-fence rejection, cancellation, and
   event insertion are tested together at the store boundary.
6. Chaos evidence records host hardware, free memory, replica count, stream
   count, lease duration, and configuration.
7. A skipped environment test is reported as skipped, not passed.
8. Missing evidence is written as "not verified" in the milestone record.
9. No raw Docker socket is mounted into a worker or model-controlled
   container.
10. External effects use stable operation keys where the receiving system can
    deduplicate them.

## Milestones

### M0. Decisions, Harness, and Evidence Skeleton

**Purpose:** Create a trustworthy test environment and record the decisions
that affect every later milestone.

Tasks:

- Confirm the Docker Linux engine is usable and reserve a measured memory
  budget for PostgreSQL, two API replicas, workers, a gateway, and the
  Collector.
- Add a Compose network with PostgreSQL 17, a reverse proxy/test gateway,
  API services without conflicting published host ports, and placeholder
  worker services.
- Add health checks and ordered startup without hiding failed migrations.
- Add a test-only bootstrap command that creates a fixture workspace, user,
  and worker credentials. Do not add a fixed production backdoor.
- Implement a deterministic executor and a small idempotent effect sink keyed
  by the logical operation key.
- Add `scripts/smoke-distributed.mjs` as a skeleton and define its JSON
  result format.
- Add a short architecture decision record for the repository authority and
  sandbox broker trust boundary.

Exit gate:

- `docker compose config` validates.
- The empty stack becomes healthy within a documented timeout.
- Two placeholder API responses are reachable through the gateway.
- The deterministic worker can claim and finish one fixture task using a
  test store, while the production runtime remains on SQLite.
- An idempotency test shows the sink accepts one effect when the same
  operation key is submitted twice.

Primary risk:

- A worker container cannot safely launch sandbox containers without runtime
  control. Do not solve this by exposing the host socket to workers; continue
  with the broker design.

### M1. Shared Store Contract and SQLite Adapter

**Purpose:** Make callers independent of a particular database without
changing SQLite transaction semantics.

Tasks:

- Define the asynchronous store operations used by the durable workflow
  slice: create/read workflow, claim ready task, heartbeat, complete, fail,
  reclaim, cancel, append event, and read events after a cursor.
- Add a shared contract suite that runs against a store implementation.
- Introduce a store factory selected by configuration. Keep SQLite as the
  default local implementation.
- Adapt SQLite methods to be Promise-returning at the outer boundary while
  keeping each transaction callback synchronous.
- Update the direct callers in the repository to await store operations.
- Add a regression test that starts two overlapping calls and proves no
  second request can execute inside an unfinished SQLite transaction.
- Add a static rule that flags unawaited asynchronous store calls where the
  type information is available.

Exit gate:

- Existing SQLite tests still pass.
- The shared workflow contract passes on SQLite.
- The transaction-overlap test passes under concurrent calls.
- No production module constructs a database connection outside the store
  factory.
- The inline local runtime still works through the new boundary.

Avoid:

- Do not translate all unrelated queries in this milestone.
- Do not add sleeps inside transaction callbacks to "make them async".

### M2. PostgreSQL Workflow Slice

**Purpose:** Prove the hardest database behavior before converting the whole
application.

Tasks:

- Add PostgreSQL migrations for the workflow, task, edge, attempt, event, and
  worker tables. Keep schema versions aligned with the supported SQLite
  feature set.
- Create a pool wrapper that owns connect, transaction, commit, rollback, and
  error classification.
- Implement the workflow contract using a checked-out transaction client.
- Implement task selection with `FOR UPDATE SKIP LOCKED`, readiness checks,
  worker capability filters, and one transaction for the claim, attempt
  insert, lease fence, and event append.
- Use database time for claim and lease expiry checks.
- Allocate per-workflow event sequence under a workflow-row lock. Do not use
  `BIGSERIAL` as the cursor.
- Implement completion, failure, retry backoff, expiry reclamation,
  dead-letter transition, terminal replay, and stale-fence rejection.
- Run the shared contract plus concurrent tests with at least five claimers
  competing for one task and a larger ready queue.
- Add a small cutover rehearsal using the existing copy command and a final
  SQLite snapshot.

Exit gate:

- The shared workflow contract passes on PostgreSQL.
- Under five concurrent claimers, one task has one active fence holder.
- A stale completion and stale heartbeat are rejected after reclamation.
- Event readers never skip an event because another transaction committed
  first.
- A forced worker crash is recovered by lease expiry and creates a new
  attempt.
- Copying a fixture SQLite database into PostgreSQL preserves row counts,
  foreign-key checks, and schema version.

This is the first go/no-go checkpoint. If task claim, fencing, event order, or
retry behavior cannot pass on the slice, do not expand the store.

### M3. Complete PostgreSQL Store Parity

**Purpose:** Move the remaining application state without maintaining two
different application behaviors.

Tasks:

- Group the remaining methods by domain: accounts and sessions, workspaces
  and memberships, conversations, provider state, repository proposals,
  planner runs, external metrics, and dead letters.
- Convert one domain at a time and add it to the shared contract suite.
- Review SQLite-specific SQL for placeholder, conflict, type, case, null,
  ordering, and transaction differences.
- Verify all cascades, uniqueness constraints, timestamps, and JSON
  round-trips.
- Add pool timeout and connection-error handling so a database outage
  produces a bounded service response rather than a hung request.
- Add a supported runtime selection such as `TANDEM_STORE=sqlite|postgres`.
  Distributed mode requires PostgreSQL and refuses to start with an
  unsupported combination.
- Run the existing HTTP and browser suites against both supported local
  configurations where practical.

Exit gate:

- Every store method needed by a production route is implemented on both
  adapters and covered by shared tests.
- The full backend suite passes against SQLite and PostgreSQL.
- The application server can start against an empty PostgreSQL database,
  apply its migrations, and pass a fixture workflow.
- A temporary PostgreSQL outage leaves persisted workflow state intact and
  allows recovery after reconnection.
- No feature silently falls back to SQLite when PostgreSQL is selected.

Data discipline:

- SQLite-to-PostgreSQL import is a maintenance-window cutover.
- PostgreSQL becomes authoritative only after the final copy verifies.
- After PostgreSQL accepts writes, there is no automatic rollback to an old
  SQLite file. Rollback means restoring a pre-cutover snapshot before new
  writes or fixing forward with backups.

### M4. Multi-Replica API, Durable Events, and Cancellation

**Purpose:** Make API processes replaceable and keep a client attached to a
workflow rather than to the process that started it.

Tasks:

- Change the distributed chat/workflow start path to persist the request and
  attach to its event stream instead of executing the graph inline.
- Build one shared event tailer per API replica. Track the last delivered
  sequence for each workflow with local subscribers, batch queries, and fan
  out rows locally.
- Add periodic polling plus optional PostgreSQL notification wakeups. Keep
  polling as the recovery path for missed notifications.
- Preserve existing slow-client pressure controls and measure their behavior
  with many subscribers.
- Define disconnect behavior: a broken HTTP connection does not cancel a
  workflow unless the request explicitly asked for that behavior.
- Persist cancel requests and have workers observe them through a durable
  state or a dedicated cancellation check.
- Move request-rate limiting and stream admission to shared storage so two
  replicas do not each grant a full local allowance.
- Reduce `activeRuns` to a local connection/cancellation helper; it must not
  be necessary for correctness.

Exit gate:

- Start a workflow through replica A, kill A, and observe completion through
  replica B using the last processed cursor.
- Replayed events are complete and ordered per workflow. The test separately
  covers duplicate delivery after an unacknowledged disconnect and verifies
  client deduplication.
- A disconnected SSE client does not block another client.
- Two replicas enforce one shared request allowance and shared stream limit.
- A cancellation request made to replica B is observed by the worker that
  owns the attempt.

Scale design:

- Do not create one polling interval per SSE connection. A replica's active
  workflows are batched through its tailer.
- Idle cursors back off. New event notifications wake the batch.
- Measure query count as well as latency; a low-latency design that exhausts
  the database pool is not scalable.

### M5. Independent Worker Execution and Model Gateway

**Purpose:** Move the complete task attempt out of the API process.

Tasks:

- Give each worker a durable identity, role, capability set, capacity, token
  hash, and revocation state. Workers authenticate to the worker API without
  a user session.
- Implement the worker loop: claim, execute, heartbeat, checkpoint, complete
  or fail. Workers use the store contract only through the worker API or
  dedicated database role; they do not embed HTTP request handlers.
- Add a control-plane model gateway route protected by worker identity and
  the current attempt fence.
- Keep provider keys in the API process. The gateway checks workspace policy,
  quota, provider state, and cancellation before forwarding a request.
- Stream provider chunks to the worker. The worker writes durable progress
  events in bounded batches under its live fence. Define a maximum event rate
  so a fast model cannot saturate event writes.
- Propagate cancellation to the in-flight gateway request where supported.
  Report "provider did not confirm cancellation" separately from worker and
  process cleanup.
- Add worker graceful drain: stop claims, finish or release the current
  attempt, then exit.
- Add forced termination tests between claim/effect/completion boundaries.
- Add operation-idempotency records for project-owned effects such as
  repository apply and metric ingestion.

Exit gate:

- A model-backed DAG completes with zero orchestration in the API request
  process after the workflow is persisted.
- Killing a worker after it starts work leads to lease reclamation by another
  worker and one accepted completion.
- The stale worker receives a conflict and cannot append after cancellation
  or complete with its old fence.
- No provider credential appears in worker environment or sandbox output.
- Graceful drain leaves zero active attempts owned by the drained worker.
- A provider that does not support cancellation is documented as an upstream
  limitation, not reported as fully canceled.

Important contract:

- The gateway's model request may run twice after a worker crash. If the
  provider supports a request idempotency key, the worker reuses the logical
  operation key. Otherwise duplicate provider work is an accepted
  at-least-once risk.

### M6. Repository Authority and Sandbox Broker

**Purpose:** Make code-changing tasks safe when more than one worker exists.

Repository work:

- Extract repository access behind an internal API:
  create snapshot, submit change set, get apply result, read file metadata,
  and recover incomplete transactions.
- Make the repository service the only writer of repository and journal
  volumes.
- Serialize writes per repository with a PostgreSQL advisory or row lock.
- Require each change set to include the repository identity, baseline hash,
  operation key, changed files, and content hashes.
- Reject changes whose baseline no longer matches. The worker must obtain the
  new baseline and recalculate.
- Preserve the existing prepared/committed journal and backup recovery, but
  test it through the new service boundary.
- Move the single-host Compose repository directory from API workers to the
  repository service.

Sandbox work:

- Define a narrow broker request: image ID, command arguments, input snapshot
  ID, resource limits, timeout, and operation key.
- The broker accepts only an allowlisted image digest and internally owned
  volumes. It does not accept arbitrary host paths, privileged flags,
  devices, capabilities, or network settings from a worker.
- Mount the input snapshot read-only when only inspection is required. For
  code modification, create a disposable writable snapshot volume and
  capture a bounded patch; never mount the authoritative repository.
- Enforce no network, read-only root, non-root user, dropped capabilities,
  no-new-privileges, PID/CPU/memory limits, and an output-size limit.
- Return a structured cleanup receipt and expose a stop operation addressed
  by sandbox ID.
- The broker, not the worker, owns container creation and deletion. A worker
  receives no runtime socket or daemon credential.

Exit gate:

- Two workers submit changes from the same baseline. One applies; the other
  receives a conflict and does not overwrite it.
- Killing the repository service during an apply triggers deterministic
  recovery from the journal on restart.
- A worker cancellation stops its broker sandbox. The broker confirms the
  container exited and was removed.
- A worker image has no access to the Docker socket or authoritative
  repository volume.
- A malicious file path, oversized patch, unsupported image, privilege
  request, or host mount is rejected by the broker.
- A code task can inspect, modify a disposable snapshot, run an accepted
  test command, and submit its patch without writing to the shared tree.

Boundary:

- The broker has runtime control and remains security-sensitive. Its own
  host hardening and container-image supply chain are separate security
  work, not solved by this API boundary.

### M7. Observability, Tenant RLS, and Secret Boundaries

**Purpose:** Make the distributed behavior diagnosable and enforce workspace
isolation below the application.

Observability tasks:

- Add OpenTelemetry instrumentation to API, workers, model calls, database
  transactions, worker claims, event delivery, and repository apply.
- Propagate W3C trace context through worker and internal service requests.
- Persist correlation fields needed to connect an event to its attempt and
  request.
- Run an OpenTelemetry Collector that exposes metrics to Prometheus and
  exports traces to the chosen local backend.
- Define dashboards for event latency, first durable workflow event, queue
  wait, claim contention, lease expiry, retry rate, dead letters, pool
  saturation, event-tailer lag, cancellation cleanup, and provider errors.
- Keep metric labels bounded. Do not label by prompt, file path, or raw URL.

RLS tasks:

- Add a transaction helper that checks out one connection, starts a
  transaction, sets the workspace context with a transaction-local setting,
  runs the operation, and commits or rolls back.
- Use a runtime role that does not own tenant tables and does not have
  `BYPASSRLS`.
- Add policies for every workspace-owned table, including joins and indirect
  child tables.
- Design a separate worker queue role or narrowly reviewed database
  functions for cross-workspace claiming. After a claim, all attempt
  operations run with that workspace context.
- Test without a workspace context, with the wrong workspace, through joins,
  through pooled connection reuse, and through direct SQL as the runtime
  role.
- Use Docker secrets or mounted files for local secret delivery. Record that
  this is local secret mounting, not a production KMS.

Exit gate:

- One trace connects API request, worker claim, model gateway call, sandbox
  event, and completion.
- Prometheus contains metrics from two API replicas and two workers.
- Tenant isolation tests bypass HTTP membership checks and still fail at the
  database boundary.
- A pooled connection used by workspace A cannot query workspace B on the
  next checkout without setting B's context.
- The application role cannot disable RLS, alter policies, or access another
  tenant through a helper function.

### M8. Capacity Ladder, Fault Suite, and Release Gate

**Purpose:** Replace manual demonstrations with repeatable evidence.

Capacity work:

- Record the fixed host profile, container limits, PostgreSQL settings,
  worker concurrency, pool sizes, lease length, and event batch interval.
- Run a ladder of SSE stream counts and concurrent workflows. At each step,
  record API event-loop delay, end-to-end first-event latency, p99 inter-event
  interval, query count, pool wait, memory, worker queue delay, and cleanup
  time.
- Increase concurrency until one stated target fails or the host approaches
  its memory limit. The result is a measured capacity boundary, not an
  extrapolated QPS chart.
- Configure PostgreSQL and worker pools from measurements so total open
  connections do not exceed the database budget.
- Stress cancellation and reconnect floods independently from steady load.

Fault suite:

| Scenario | Required assertion |
| --- | --- |
| Kill API after workflow persist | Another API delivers later events and the workflow finishes |
| Kill worker after claim | Lease expires; an attempt is added; one completion is accepted |
| Kill worker after idempotent effect, before completion | Sink deduplicates by operation key; one logical effect remains |
| Pause PostgreSQL through Toxiproxy | Requests fail or wait within bounds; committed data is intact after recovery |
| Restart repository authority mid-apply | Journal recovery reaches one complete result |
| Reconnect SSE on another API | All committed events after the client cursor arrive in order |
| Cancel a running sandbox | Worker and broker confirm process/container removal |
| Slow SSE consumer | It is disconnected without delaying other consumers |
| Duplicate completion with stale fence | Rejected and recorded as a metric |

Release commands:

- `npm run verify`: static checks, fast contract/unit tests, build, docs.
- `npm run test:postgres`: shared store and HTTP integration against
  PostgreSQL.
- `npm run verify:distributed`: Compose smoke tests that run on a Linux Docker
  host.
- `npm run chaos:distributed`: manual or scheduled fault suite; not a required
  pull-request gate on every machine.

Exit gate:

- All success conditions at the start of this plan have linked evidence.
- The evidence names commit, configuration, host, and command.
- Tests that could not run are listed as unverified in the milestone record.
- Restarting a process does not depend on retained in-memory workflow state.
- The documented capacity is below the first observed breaking point with a
  safety margin.

## Dependency Order

```text
M0 Harness
  |
  v
M1 Store contract + SQLite adapter
  |
  v
M2 PostgreSQL workflow slice  <---- first go/no-go gate
  |
  v
M3 Full PostgreSQL parity
  |
  +-----------------------> M7 RLS work starts
  |
  v
M4 Durable events + API replicas
  |
  +----> M7 observability baseline
  |
  v
M5 Worker ownership + model gateway
  |
  v
M6 Repository authority + sandbox broker
  |
  v
M8 Capacity, chaos, release gate
```

M6's sandbox threat model and repository API can be designed while M2-M5 are
in progress, but do not integrate either one until the workflow and worker
contracts are stable.

M7's instrumentation can begin during M4. RLS should follow the completed
PostgreSQL data-access layer because it changes how transactions are opened.

## Work Allocation by Track

If work is parallelized, use ownership boundaries rather than sharing every
file:

| Track | Owns | Starts after |
| --- | --- | --- |
| Data | Store contract, SQLite adapter, PostgreSQL migrations/adapters, cutover | M0 |
| Control plane | API replicas, durable events, cancellation, worker authentication | M2 |
| Execution | Workers, model gateway, sandbox broker | M2 |
| Repository | Repository authority, snapshots, conflict detection, recovery | M3 |
| Reliability | OpenTelemetry, metrics, capacity harness, fault suite | M0 for harness; M4 for instrumentation |
| Security | RLS roles/policies, direct SQL tests, secret boundaries | M3 |

Every track writes tests at the boundary it owns. Integration tests live with
the milestone that makes the boundary real.

## Provisional Operating Targets

These are starting objectives to validate against the existing baseline, not
guarantees. Adjust them only with measured evidence.

- API event-loop delay p99: below 100 ms at the normal operating load.
- First durable workflow event p95: below 500 ms for a queued deterministic
  task.
- Empty-queue worker pickup p95: below 1 second.
- Inter-event SSE delivery p99: below 250 ms while below the safe stream
  count.
- Graceful cancellation to confirmed cleanup p95: below 2 seconds, with a
  5-second maximum for cooperative work.
- Event-tailer persistence lag and database connection-pool wait: visible and
  bounded in dashboards.
- Zero accepted stale-fence completions.

Large model latency and provider cancellation are measured separately from
control-plane latency. A slow model is not an event-loop failure.

## Cutover and Rollback Plan

1. Keep SQLite as the default until M3 passes and the local browser path still
   works.
2. Back up the selected SQLite file and verify integrity.
3. Stop writers and enter a maintenance window.
4. Run the PostgreSQL copy in dry-run mode, then perform the final copy.
5. Verify schema version, row counts, foreign keys, and a sample of
   workspace-scoped reads.
6. Start API replicas and workers with PostgreSQL selected.
7. Run the distributed smoke, event replay, fencing, cancellation, and
   rollback-rehearsal checks before opening access.
8. Keep the pre-cutover SQLite snapshot untouched.
9. Before PostgreSQL accepts new writes, rollback means stopping services and
   restoring the old binary with that snapshot.
10. After PostgreSQL accepts new writes, rollback is forward repair from
    backups. A reverse importer or dual-write system is out of scope.

## First Two Weeks

The immediate work should be:

1. Repair or start Docker Desktop's Linux engine and record free memory with
   no unrelated containers running.
2. Write the sandbox broker and repository authority threat/ownership notes.
3. Add the Compose backbone and test gateway.
4. Add the fixture bootstrap and deterministic idempotent sink.
5. Write the shared workflow store contract on SQLite.
6. Add the PostgreSQL workflow tables and a claim/reclaim test using
   `FOR UPDATE SKIP LOCKED`.
7. Prove one task has one active fence under five claimers.
8. Record whether the workflow slice passes the M2 gate.

If the M2 gate passes, continue through store parity. If it fails, fix the
claim, transaction, or event-order model before converting the remaining
domains or building worker UI around it.

## Stop Conditions

Pause and revisit the architecture if any of these occur:

- PostgreSQL transactions cannot preserve existing terminal and retry
  behavior without weakening fencing.
- Event ordering cannot be made gap-free per workflow without a single
  application dispatcher whose availability contradicts the target.
- Sandbox containment requires giving model-controlled workers host runtime
  control.
- Repository correctness still depends on several workers sharing one
  mutable directory.
- RLS requires the runtime role to own tables or bypass policies.
- The single machine cannot run the minimum stack within a recorded memory
  limit after removing unnecessary observability services.

In each case, write down the failed assumption and choose a narrower target.
Do not compensate with stronger wording in the documentation.

## Definition of Done

The plan is complete when:

- [ ] M0-M8 exit gates have linked, reproducible evidence.
- [ ] SQLite local mode and PostgreSQL distributed mode both pass their
      declared test suites.
- [ ] Two API replicas and multiple workers share no required in-memory
      workflow state.
- [ ] Claims are exclusive, completion is fenced, and retry/external-effect
      semantics are stated accurately.
- [ ] Durable event replay works across API replacement and unacknowledged
      disconnects.
- [ ] Repository writes have one authority and baseline-conflict tests pass.
- [ ] Workers have no raw container-runtime access and cancellation produces
      cleanup evidence.
- [ ] Provider credentials remain outside untrusted worker execution.
- [ ] RLS is enforced by PostgreSQL for the runtime role.
- [ ] Metrics and traces cover the API-to-worker path and capacity reports
      measure the real agent workload.
- [ ] The final report lists single-host proof limits and everything still
      unverified.
