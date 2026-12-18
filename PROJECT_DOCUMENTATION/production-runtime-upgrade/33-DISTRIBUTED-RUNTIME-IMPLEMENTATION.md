# Distributed Runtime Implementation

## Status

Implemented and exercised on 2026-12-17 as a single-host Docker Compose
deployment. The default application remains the SQLite local runtime.

This document records what the distributed profile actually does, why the
boundaries are arranged this way, which defects were found during integration,
and what the evidence does not prove.

## Outcome

The distributed profile now has:

- PostgreSQL as the workflow authority;
- two API replicas sharing durable state;
- three independent worker processes;
- a model gateway that keeps provider credentials outside workers;
- one repository authority that owns repository writes;
- one sandbox broker that owns Docker runtime control;
- fenced task leases, retry and dead-letter handling;
- a durable model-effect outbox with stable operation keys and request hashes;
- ordered durable events, reconnect replay, and cancellation;
- a Compose smoke test that exercises the HTTP and SSE paths end to end.

This is a real multi-process and distributed-control-plane implementation. It
is not multi-host high availability.

## Topology

```text
                         Browser or smoke client
                                    |
                                    | Bearer token + workspace header
                                    v
                 +------------------+------------------+
                 |                                     |
              api-a                                 api-b
           port 8787                              port 8787
                 |                                     |
                 +----------------+--------------------+
                                  |
                                  v
                         PostgreSQL 17
                      workflow authority
                      distributed schema 6

          api-a / api-b
            - public workflow API and SSE
            - worker claim/complete/fail API
            - durable event hub and replay
            - provider gateway
            - workspace policy

     worker-a        worker-b        worker-c
        |               |               |
        +---------------+---------------+
                        |
          +-------------+-------------+
          |                           |
          v                           v
  repository-authority         sandbox-broker
  sole repository writer       sole Docker socket owner
```

The one-off `bootstrap` service creates the fixture workspace and hashed worker
credentials before either API replica or worker starts.

## Service Boundaries

| Service | Owns | Does not own |
| --- | --- | --- |
| `postgres` | Workflows, tasks, attempts, leases, events, dead letters, changeset and sandbox job records | Repository files or container execution |
| `bootstrap` | Idempotent fixture workspace and worker credential seeding | Ongoing request handling |
| `api-a`, `api-b` | Public HTTP API, SSE, worker control API, provider gateway, auth policy | Repository volumes or Docker control |
| `worker-a/b/c` | Claiming attempts, task execution, heartbeats, bounded result submission | Provider keys, Docker socket, authoritative repository writes |
| `repository-authority` | Repository and transaction-journal volumes, baseline validation, serialized apply | Model calls or sandbox lifecycle |
| `sandbox-broker` | Docker create/stop/inspect, image allowlist, disposable volume preparation, cleanup receipt | Arbitrary worker-supplied host mounts or runtime flags |

The API replicas are replaceable because required workflow state is in
PostgreSQL. The repository authority and sandbox broker are deliberately
single-instance trust boundaries. Running two Compose replicas of either service
would not make them highly available.

## Two Runtime Modes

The application supports two explicit runtime modes:

| Mode | State authority | Execution path | Intended use |
| --- | --- | --- | --- |
| Local | SQLite schema 11 | Inline API orchestration and child-process specialists | Desktop, development, simplest run |
| Distributed | PostgreSQL schema 6 | API enqueue + independent workers | Single-host Compose testing and scale-out experiments |

`TANDEM_STORE=sqlite` is the default. `TANDEM_STORE=postgres` bootstrap uses
`TANDEM_PG_MIGRATION_URL`; runtime services use the restricted
`TANDEM_PG_RUNTIME_URL` and never receive a migration or legacy database URL.
The stores are not dual-written. One process selects one authority at startup.

The distributed PostgreSQL schema is intentionally separate from the existing
SQLite schema. SQLite remains at schema 11 so the original local application
continues to work while the distributed profile evolves independently.

## Durable Workflow Contract

### Enqueue

`POST /api/workflows` validates a bounded task graph and persists the workflow,
nodes, edges, and initial events in one PostgreSQL transaction. The API does
not execute the DAG inside the request.

### Claim

Workers authenticate with their individual bearer token and claim ready tasks
through the control API. A claim transaction:

1. locks the workflow row;
2. verifies terminal and cancellation state;
3. selects a ready task with `FOR UPDATE ... SKIP LOCKED`;
4. checks dependencies and worker role eligibility;
5. inserts an attempt;
6. stores a hash of the random lease token;
7. appends the ordered `task.started` event;
8. commits the attempt and event together.

PostgreSQL database time is used for lease, retry, and expiry decisions. This
avoids comparing clocks from different Node processes.

### Heartbeat and completion

Heartbeats renew only an unexpired attempt owned by the current worker and
lease token. Completion and failure require the same live fence. A late worker
holding an expired or replaced lease cannot publish an accepted terminal
result.

The completion record is fenced and deduplicated. Model calls pass through a
durable effect outbox keyed by `model:${workflowId}:${taskId}`. A successful
provider response is persisted and reused; an expired in-flight lease can be
claimed again, but owner-token fencing prevents the old worker from committing.
The gateway sends the stable operation key as `Idempotency-Key`.

This is exactly once for the internal effect record. The external effect is
effectively once only when the provider honors that key. A provider that does
not deduplicate requests retains at-least-once behavior across an ambiguous
transport failure.

### Retry and dead letters

Failed attempts become retryable until the graph's maximum attempt count is
exhausted. Retries use a persisted delay and a new attempt under a new lease.
When retries are exhausted, the task and workflow are moved through failure
handling and a dead-letter record is persisted.

### Cancellation

Cancellation is durable state, not only an in-memory signal. The workflow and
active task state are changed transactionally, cancellation events are
appended, and workers observe the request during sandbox or task operations.
The broker also records container cleanup evidence. A provider that cannot
confirm cancellation may still complete upstream work.

### Replay and SSE

Events are committed to PostgreSQL with a gapless per-workflow sequence. The
sequence allocator locks the workflow row before inserting the next event; it
does not use a global PostgreSQL sequence as the replay cursor.

Each API replica runs a shared event-hub tailer. It polls committed rows in
batches, fans them out to local SSE subscribers, and keeps periodic polling as
the recovery path. Reconnecting with `after=<last-processed-sequence>` returns
all later committed events.

Delivery is at least once around an unacknowledged disconnect. Clients that
cannot persist their cursor atomically with event handling should deduplicate
by event identity.

## Repository Authority

Workers do not mount or mutate the authoritative repository. A worker submits:

- a workspace ID;
- a stable operation key;
- the expected baseline SHA-256;
- bounded changed files;
- its worker, workflow, attempt, and lease credentials.

The repository authority validates the live attempt fence, claims an
idempotent changeset, verifies the current baseline, and serializes changes per
workspace. A stale baseline returns a conflict rather than overwriting newer
work. Successful changes pass through the existing proposal and recovery
journal path.

The authority is the only service that mounts the repository and transaction
volumes. This prevents two workers from editing one shared working tree.

## Sandbox Broker

The broker is the only Compose service that receives
`/var/run/docker.sock`. Workers call a narrow internal HTTP API and cannot
supply a runtime socket, privileged flag, device, capability, host path, or
arbitrary network configuration.

The broker enforces:

- exact allowlisted image references;
- `--pull=never`;
- `--network=none`;
- read-only container root;
- `--cap-drop=ALL`;
- `--security-opt=no-new-privileges`;
- user `65534:65534`;
- bounded CPU, memory, PID, file-descriptor, tmpfs, output, and timeout limits;
- a disposable named-volume subpath rather than the repository authority's
  working tree;
- bounded snapshots and changed-file results;
- cancellation and post-run container-absence verification.

The Docker CLI in the runtime image is downloaded from the official static
archive, pinned to `docker-28.5.2.tgz`, and checked against:

```text
sha256 ea90cfd12e1eeb12aa1c971741adb8bd4ed88e2a574eaac13f5029a1dbc6300d
```

The broker's sandbox base image is allowlisted by digest:

```text
node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
```

The broker remains part of the trusted computing base. A narrow API reduces the
worker attack surface but does not make raw Docker daemon access equivalent to
a formally audited virtual-machine boundary.

## Compose Operation

Start the stack:

```powershell
docker compose up -d --build
```

Check health:

```powershell
docker compose ps
curl.exe http://127.0.0.1:18787/readyz
```

Run the smoke test:

```powershell
npm.cmd run smoke:distributed
```

The standard smoke uses the deterministic demo provider. To exercise live model
inference through the distributed gateway:

```powershell
$env:TANDEM_DISTRIBUTED_MODEL_PROVIDER="openai"
$env:TANDEM_DISTRIBUTED_MODEL="gpt-4.1-mini"
$env:TANDEM_DISTRIBUTED_MODEL_BASE_URL="https://api.openai.com/v1"
$env:TANDEM_DISTRIBUTED_MODEL_API_KEY="<your-key>"
npm.cmd run verify:compose-provider-scope
docker compose up -d --build
npm.cmd run smoke:distributed:provider
docker compose down
```

An Ollama endpoint on the host must use a container-reachable address such as
`http://host.docker.internal:11434/v1`, not `127.0.0.1`.

Stop containers without deleting persisted volumes:

```powershell
docker compose down
```

The default development tokens in `compose.yaml` are placeholders. Set unique
public, internal, and worker tokens before exposing the service beyond a local
machine. Provider credentials are scoped to `api-a` and `api-b`. Workers call
the authenticated model gateway and do not receive `TANDEM_MODEL_API_KEY`.

## Bugs Found During Integration

### PostgreSQL claim and completion deadlocks

Concurrent completion, failure, recovery, and claim transactions initially
locked attempts, tasks, and workflows in different orders. PostgreSQL detected
the cycle and aborted one transaction.

Fix: every transactional path now locks the workflow first, then attempts and
tasks in a consistent order. Recovery also uses bounded `SKIP LOCKED` scans and
the same ordering.

Regression evidence is covered by the embedded PostgreSQL contract suite.

### Sandbox ownership token changed during terminal updates

The broker generated an owner token for job creation but terminal updates used
the default token generation path. The final update could therefore appear to
come from a different owner.

Fix: one token is generated per broker request and passed to creation,
heartbeat-driven running state, completion, failure, and cancellation updates.
`server/distributed-sandbox-broker.test.mjs` asserts token equality across the
lifecycle.

### Docker Desktop named-volume startup failure

The broker uses a named volume so a containerized broker can create disposable
sandbox roots without sharing the repository authority's working tree. Docker
Desktop could replace a `volume-subpath` mountpoint with a root-owned directory
when `--workdir` was supplied, causing the non-root sandbox to fail.

Fix:

- the broker recursively assigns the disposable work directory to
  `65534:65534`;
- named-volume execution starts through `/bin/sh` and changes directory before
  `exec "$@"`;
- user command arguments remain separate argv positionals and are never
  evaluated as shell text.

The real named-volume test creates, writes, reads, and removes a probe volume.

## Verification Evidence

The following results were observed on the implementation host:

| Check | Result |
| --- | --- |
| `npm.cmd run test:postgres:embedded` | 12 tests passed, including PostgreSQL effect-outbox recovery |
| `npm.cmd run test:distributed` | 32 tests discovered; 27 passed and 5 PostgreSQL tests skipped without `TANDEM_TEST_POSTGRES_URL` |
| `node --test server/sandbox.test.mjs` | 11 tests passed, including real container and named-volume execution on Docker and rootless Podman |
| `node --test server/distributed-sandbox-broker.test.mjs` | 1 test passed |
| `npm.cmd run typecheck:server` | Passed |
| `npm.cmd run smoke:distributed` | Passed |

The last distributed smoke observed:

```text
19 tasks
workers: worker-a, worker-b, worker-c
40 REST events
40 SSE events
replayAfter: 20
sandboxCleanupConfirmed: true
cancellation: passed
dead letter: passed
workflow: a4ae48d6-7022-4d95-8077-14a8f841bf30
```

The standard smoke test verifies:

- all 19 graph tasks started and completed once;
- at least two named workers participated;
- three workers were observed in the complete stack;
- REST and SSE event sequences were gapless and matched;
- incremental replay after a cursor matched the full history;
- a real digest-pinned sandbox wrote to its disposable volume and was removed;
- cancellation persisted a terminal workflow and event;
- an exhausted task produced a persisted dead letter.

The effect-outbox crash-retry test uses a cooperating local receiver. It
simulates a process dying after the receiver accepts a request but before local
completion is stored, expires the effect lease, retries the operation, and
verifies two transport requests but one logical accepted effect. It also checks
stable replay, attempt counting, and request-hash/type conflicts.

The protected live-provider smoke verifies:

- all configured model tasks use a non-demo live provider;
- provider output is nonempty and includes API gateway metadata;
- at least two independent workers participated;
- gateways are limited to `api-a` and `api-b`;
- workflow events are gapless;
- each operation key is stable and each effect succeeded on attempt one without
  replay.

The smoke and scope command are implemented, but a successful hosted run has
not yet been observed.

The Compose health state at the final implementation check showed healthy
`postgres`, `api-a`, `api-b`, `repository-authority`, `sandbox-broker`,
`worker-a`, `worker-b`, and `worker-c` services.

## CI

`.github/workflows/ci.yml` now includes:

- locked dependency installation;
- static checks, unit/integration tests, build, and documentation audit against
  PostgreSQL;
- a distributed Compose job that validates the stack, starts it, waits for
  readiness, runs the smoke test, captures logs on failure, and tears down its
  CI-only containers and volumes;
- optional Windows browser E2E and real-container integration jobs.
- a protected `real-provider-smoke` environment job that validates secret scope,
  starts Compose, executes the live-provider DAG, and always tears down its
  CI-only stack.

Hosted GitHub Actions run `50219528262` was observed with the required `Verify`
and `Distributed Compose Smoke` jobs passing. The optional browser E2E,
real-container integration, and protected real-provider jobs were not run in
that observed workflow. Their successful hosted execution remains unverified
unless a later dispatch is observed.

## Explicit Boundaries

Do not describe this implementation as:

- multi-host high availability;
- PostgreSQL failover or managed-database durability;
- exactly-once external effects without receiver cooperation;
- deterministic provider-token replay;
- unrestricted tenant isolation;
- a formally audited OS, container, or microVM security boundary;
- proof that the broker or Docker daemon is safe against a compromised host;
- a tested Podman deployment;
- proof of a successful hosted real-provider run before the protected job is
  dispatched and observed.

The current guarantee is stronger and narrower:

> On one host, PostgreSQL coordinates fenced workflow claims, durable ordered
> events, replay, cancellation, retries, dead letters, serialized repository
> writes, and broker-mediated container execution across two API replicas and
> three workers. Accepted completion records are fenced once, and model effects
> have durable replay state. External effects are effectively once only when
> the receiver deduplicates the stable idempotency key.

## Source Map

Start here when studying the implementation:

- `compose.yaml`: topology, health checks, service credentials, and volumes.
- `server/distributed/schema.mjs`: PostgreSQL distributed schema and version.
- `server/distributed/store-factory.mjs`: SQLite/PostgreSQL selection.
- `server/distributed/postgres-workflow-store.mjs`: claim, lease, retry,
  dead-letter, event, cancellation, changeset, and sandbox-job transactions.
- `server/distributed/event-hub.mjs`: durable batched event tail and fan-out.
- `server/distributed/http-api.mjs`: public workflow and worker control routes.
- `server/distributed/worker-agent.mjs`: claim/execute/heartbeat/complete loop.
- `server/distributed/model-effect.mjs`: stable keys, request hashing, lease
  ownership, result replay, and provider idempotency headers.
- `server/distributed/repository-authority.mjs`: sole repository writer.
- `server/distributed/sandbox-broker.mjs`: narrow Docker control plane.
- `server/sandbox.mjs`: hardened container command construction and lifecycle.
- `scripts/smoke-distributed.mjs`: end-to-end fanout, SSE, replay,
  cancellation, dead-letter, and cleanup assertions.
- `scripts/smoke-distributed-provider.mjs`: protected live-provider DAG probe.
- `scripts/verify-compose-provider-scope.mjs`: rendered credential-isolation
  assertion.

Related design records:

- [31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md](31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md)
- [32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md](32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md)
