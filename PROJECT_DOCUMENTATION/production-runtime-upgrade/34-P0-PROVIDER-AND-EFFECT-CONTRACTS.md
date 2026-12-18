# P0 Provider and Effect Contracts

## Status

Implemented on 2026-12-17 as the P0 production-contract iteration.

This document records three connected changes:

1. A durable outbox for model effects.
2. A crash-retry test that models the ambiguity after an external request has
   succeeded but before local completion is stored.
3. A protected live-provider distributed smoke test and CI job.

The code and local checks are complete. The mandatory hosted path was later
observed in GitHub Actions run `50219528262`: `Verify` and
`Distributed Compose Smoke` passed. The protected live-provider run remains
pending because it requires a dispatched workflow and the
`real-provider-smoke` environment configuration.

## P0 Local Verification Snapshot

The implementation host produced the following P0 evidence on 2026-12-17.
The later P1 aggregate snapshot is recorded in
[35-P1-PRODUCTION-HARDENING.md](35-P1-PRODUCTION-HARDENING.md).

| Check | Result |
| --- | --- |
| `npm.cmd run verify` | Passed: ESLint, type checks, 136 backend passes with 6 environment-gated skips, 26 frontend tests, production build, and documentation audit |
| `npm.cmd run test:postgres:embedded` | 9 of 9 passed |
| `npm.cmd run test:distributed` | 6 passed and 2 PostgreSQL tests skipped; the separate embedded run covers both PostgreSQL contracts |
| Focused effect/provider ESLint | Passed |
| Markdown audit | 311 links across 53 files passed |
| `npm.cmd run verify:compose-provider-scope` with a probe value | Passed; credential services were exactly `api-a` and `api-b` |
| `docker compose config --quiet` | Passed |
| `npm.cmd run smoke:distributed` | Historical P0 snapshot: schema 3, 19 tasks, three workers, 40 REST events, 40 SSE events, replay, sandbox cleanup, cancellation, and dead letter. The final schema is 5. |
| `npm.cmd run smoke:distributed:provider` without a live provider | Correctly refused before creating work and emitted structured failed evidence |

The stack was stopped with plain `docker compose down`; local named volumes were
not removed.

## Why This Was P0

The worker lease protocol already prevented an expired worker from committing
a late result. That protects the database record, but it does not answer the
harder question:

> What happens when the provider accepts a request and the worker dies before
> recording that success?

A replacement worker must not lose the result, and it must not create an
unbounded number of external effects. A retry can be transport-safe only if:

- the operation has a stable identity;
- the same identity is reused for the same logical request;
- an in-flight owner is fenced;
- an expired owner can be recovered;
- a completed result is persisted and replayed;
- the provider receives enough identity to deduplicate the external action.

The implementation therefore separates two guarantees:

| Boundary | Guarantee |
| --- | --- |
| Local effect record | Exactly one accepted completion record |
| External provider effect | Effectively once when the receiver honors `Idempotency-Key` |
| External provider without deduplication | At least once across ambiguous transport failure |

Calling the whole system "exactly once" would be inaccurate.

## Durable Effect Model

At the P0 checkpoint the distributed PostgreSQL schema was version `3`. The
final runtime schema is `5`. At that checkpoint, migration three added
`distributed_effect_outbox`.

Each row contains:

- workspace ID;
- stable operation key;
- operation type;
- SHA-256 request hash;
- status (`in_flight`, `succeeded`, or `failed`);
- owner token hash;
- lease expiry;
- attempt count;
- optional persisted JSON result;
- optional error;
- creation, update, and completion timestamps.

The table is included in tenant row-level-security policy installation and
schema verification. The SQLite distributed test store implements the same
contract in memory so the crash-retry behavior can be tested without
PostgreSQL.

### Stable operation key

Model calls use:

```text
model:${workflowId}:${taskId}
```

The workflow and task IDs are durable database identities. Retry attempts,
worker restarts, and API gateway changes do not create a new operation key.

### Request hash

The SHA-256 request hash is computed from a stable JSON representation of:

```text
provider endpoint
provider model
normalized messages
```

If a caller reuses an operation key with a different operation type or request
hash, the store returns HTTP 409. This prevents a retry from silently changing
the logical action under an already accepted identity.

## State Transitions

```text
                 claim
missing/failed ─────────> in_flight
                              |
                    complete  |  fail
                              v
                          succeeded / failed

expired in_flight ──claim──> in_flight (attempt + 1)
```

### Claim

`claimEffect()` locks the existing row or inserts a new one. A new logical
operation receives an owner token and attempt one.

When the row is `in_flight`:

- a live lease returns ownership false;
- an expired lease can be claimed by a new owner;
- the old owner token is replaced;
- attempt count increments;
- the request hash and operation type must still match.

When the row is already `succeeded`, the result is returned for replay.

### Complete

`completeEffect()` requires:

- the workspace;
- operation key;
- current owner token;
- result JSON.

The update is fenced by owner token hash. A stale owner cannot overwrite a
result claimed by a replacement worker.

### Fail

`failEffect()` also requires the current owner token. A failed effect may be
claimed again by a later attempt. The error is persisted for operator
inspection, but a provider error does not make the operation key reusable for a
different request.

### Replay

`executeModelEffect()` first claims the operation. If a succeeded row exists, it
returns the stored provider result with `replayed: true` and does not call the
provider again.

The worker includes public effect metadata in task output:

```text
operationKey
operationType
status
attemptCount
error
updatedAt
completedAt
replayed
```

Internal owner-token material is never returned.

## Gateway and Credential Boundary

Workers still do not hold provider credentials. A distributed model task is
sent to the authenticated API model gateway. The API replica:

1. resolves the live provider configuration;
2. derives the stable operation key and request hash;
3. claims the effect;
4. calls the provider;
5. persists the provider result;
6. returns the result and effect metadata to the worker.

The outbound provider request includes:

```text
Idempotency-Key: model:<workflowId>:<taskId>
```

The public provider metadata includes the API gateway instance
(`TANDEM_DISTRIBUTED_INSTANCE_ID`, normally `api-a` or `api-b`) so the smoke can
prove the call crossed the intended gateway boundary.

Compose injects provider configuration only into `api-a` and `api-b`. Workers,
PostgreSQL, bootstrap, the repository authority, and the sandbox broker do not
receive `TANDEM_MODEL_API_KEY`.

## Crash-Retry Test

`server/distributed-effect.test.mjs` uses a cooperating local HTTP receiver
that records:

- every transport request;
- every idempotency key;
- the set of logical keys accepted once.

The test sequence is:

1. claim an effect with the first owner;
2. send a provider request that the receiver accepts;
3. deliberately do not call `completeEffect()`;
4. wait for the first lease to expire;
5. claim the same operation with a replacement owner;
6. send the same idempotency key again;
7. complete and persist the replacement result;
8. execute the operation once more and verify cache replay.

Assertions require:

- two transport requests;
- one logical acceptance;
- both request keys equal the stable operation key;
- recovered attempt count is two;
- recovered result is persisted;
- a later call is replayed without transport;
- request-hash reuse returns 409;
- operation-type reuse returns 409;
- a failed lease can be retried under a new owner.

The PostgreSQL variant runs when `TANDEM_TEST_POSTGRES_URL` is set. The SQLite
variant always runs in `npm run test:distributed`.

## Live-Provider Smoke

`scripts/smoke-distributed-provider.mjs` refuses to create work unless a live
provider is configured. It rejects `demo`, `offline`, and `none`, validates the
supported provider type, and requires credentials or endpoint fields before the
first workflow is created.

It creates a bounded DAG of live model tasks, waits for terminal completion,
reads the full event history, and verifies:

- nonempty model output;
- live, configured, non-demo provider metadata;
- at least two workers participated;
- every gateway is `api-a` or `api-b`;
- event sequences are unique and gapless;
- the effect key is `model:<workflowId>:<taskId>`;
- every effect status is `succeeded`;
- every effect attempt count is one;
- no task result was replayed during the happy-path run.

The number of tasks is bounded from 2 to 8 by
`TANDEM_SMOKE_PROVIDER_TASKS`; the default is 4. The completion timeout is
bounded from 30 seconds to 10 minutes by
`TANDEM_SMOKE_PROVIDER_TIMEOUT_MS`; the default is 5 minutes.

Provider failures are emitted as JSON evidence. API keys and other values from
the key variables are never printed.

## Provider Scope Verification

`scripts/verify-compose-provider-scope.mjs` runs:

```powershell
docker compose config --format json
```

It renders the configuration with a marked probe value and fails unless the
rendered `TANDEM_MODEL_API_KEY` appears only in `api-a` and `api-b`.

The check includes workers and infrastructure services, so a future Compose
change cannot quietly spread the provider credential to the worker tier.

## Local Operation

Start with demo mode for the general distributed smoke:

```powershell
docker compose up -d --build
npm.cmd run smoke:distributed
docker compose down
```

For a live OpenAI-compatible provider:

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

`docker compose down` preserves the local named volumes. Do not add `-v` unless
the data is disposable.

For Ollama on the host:

```dotenv
TANDEM_DISTRIBUTED_MODEL_PROVIDER=ollama
TANDEM_DISTRIBUTED_MODEL=qwen2.5-coder:3b
TANDEM_DISTRIBUTED_MODEL_BASE_URL=http://host.docker.internal:11434/v1
```

`127.0.0.1` inside an API container points to that container, not the Windows
host.

## Hosted CI

`.github/workflows/ci.yml` adds a manual `run_real_provider_smoke` input and a
`real-provider-smoke` job. The job:

- runs only on manual dispatch when the input is true;
- depends on the mandatory `verify` job;
- uses GitHub environment `real-provider-smoke`;
- reads the key from `secrets.TANDEM_MODEL_API_KEY`;
- reads provider variables from environment variables or safe defaults;
- validates rendered Compose secret scope;
- starts Compose;
- runs the live-provider smoke;
- captures logs on failure;
- always runs `docker compose down -v` on the ephemeral CI runner.

Repository setup:

1. Create the `real-provider-smoke` environment.
2. Add environment secret `TANDEM_MODEL_API_KEY`.
3. Add environment variables for provider, model, and base URL when the
   defaults are not appropriate.
4. Restrict the environment to trusted branches or required reviewers.
5. Dispatch the workflow with `run_real_provider_smoke=true`.

The CI teardown uses `-v` only on the hosted ephemeral runner. Local teardown
must preserve existing data.

## Bugs and Risks Found

### A fenced database row was not enough

An accepted completion record could still follow a provider call whose result
was lost before persistence. Re-running without a stable key could duplicate
the external effect.

Fix: persist an outbox claim before the provider call and replay successful
results by stable workflow/task identity.

### Reusing a key could hide a changed request

An operation key alone is not sufficient because a bug could reuse it for
different messages or a different model.

Fix: persist a stable SHA-256 request hash and operation type. Mismatches are
explicit 409 conflicts.

### A stale worker could race a recovered owner

Lease expiry makes recovery possible, but both owners may still be running.

Fix: hash owner tokens in the row and fence completion/failure updates by the
current owner. The stale owner loses its commit.

### The preflight error escaped JSON evidence

The live-provider smoke originally validated configuration before entering its
failure recorder. Unsafe configuration produced an uncaught exception instead
of structured evidence.

Fix: run the preflight inside the controlled `try` block. A refused run now
emits `status: "failed"` JSON and sets a failing exit code without creating a
workflow.

### Localhost is not the Docker host

An Ollama base URL of `127.0.0.1` works for a host process but points back into
the API container after Compose startup.

Fix: document `host.docker.internal` or another explicitly reachable address.

## Why an Outbox Instead of Other Options

| Alternative | Benefit | Problem | Decision |
| --- | --- | --- | --- |
| Retry provider calls without persistent identity | Simple worker code | Can duplicate effects after an ambiguous crash; cannot replay a lost success | Rejected |
| Store only task completion | Reuses the existing durable task record | The worker can die after the provider succeeds but before task completion; no operation-specific state exists | Rejected |
| Put a message broker in front of every model call | Strong queue semantics and decoupling | Adds another state authority and operational component without fixing provider deduplication | Deferred |
| Treat every model call as exactly once | Strong marketing claim | Provider endpoints differ; an HTTP retry can be accepted while the response is lost | Rejected as inaccurate |
| Durable effect outbox plus receiver idempotency | Fits existing PostgreSQL/SQLite stores, survives crashes, replays results, and states the external boundary honestly | Depends on provider key support for the strongest external guarantee | Chosen |

The design prioritizes correctness at the known failure point without turning
the MVP into a multi-service messaging platform.

## Parameters

| Parameter | Meaning | Default | Bound |
| --- | --- | --- | --- |
| `TANDEM_MODEL_EFFECT_LEASE_MS` | In-flight effect ownership lease | `90000` | 100 to 900,000 ms |
| `TANDEM_DISTRIBUTED_MODEL_PROVIDER` | Live provider kind for Compose | `demo` | Rejected by live smoke if demo/offline |
| `TANDEM_DISTRIBUTED_MODEL` | Provider model name | Provider-dependent | Must be valid for endpoint |
| `TANDEM_DISTRIBUTED_MODEL_BASE_URL` | OpenAI-compatible base URL | Provider-dependent | Must be reachable from API container |
| `TANDEM_DISTRIBUTED_MODEL_API_KEY` | Provider credential | Empty | Scoped to API services only |
| `TANDEM_SMOKE_PROVIDER_TASKS` | Live DAG node count | `4` | 2 to 8 |
| `TANDEM_SMOKE_PROVIDER_TIMEOUT_MS` | Workflow completion deadline | `300000` | 30,000 to 600,000 ms |

## Source Map

Read in this order:

1. `server/distributed/schema.mjs`
2. `server/distributed/model-effect.mjs`
3. `server/distributed/postgres-workflow-store.mjs`
4. `server/distributed/sqlite-workflow-store.mjs`
5. `server/distributed/http-api.mjs`
6. `server/distributed/worker-agent.mjs`
7. `server/distributed-effect.test.mjs`
8. `scripts/smoke-distributed-provider.mjs`
9. `scripts/verify-compose-provider-scope.mjs`
10. `compose.yaml`
11. `.github/workflows/ci.yml`

The most important learning exercise is to draw the timeline containing two
owners, one external receiver, and one outbox row. Mark the point where the
network result becomes ambiguous, then identify which token fences each write.

## Remaining Boundaries

- The PostgreSQL outbox is single-host in the current Compose profile.
- The internal record is exactly once, but the provider receives the same key
  on recovery; external deduplication is the receiver's responsibility.
- The smoke proves successful happy-path model calls, not provider timeout,
  cancellation, or upstream-error recovery.
- The mandatory hosted CI path is observed; the protected live-provider job is
  still not observed.
- Provider-specific idempotency behavior must be documented and tested before
  making an external exactly-once claim for that provider.
- PostgreSQL failover, multi-host scheduling, and formal sandbox audit remain
  outside this P0.

Those boundaries are narrower than an "exactly once everywhere" claim and more
useful because they identify the exact cooperation required.
