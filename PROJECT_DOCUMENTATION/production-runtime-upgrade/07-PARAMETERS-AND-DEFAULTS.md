# Parameters and Defaults

## How To Read This Page

The runtime has four kinds of limits:

1. Request fallback: used when a graph or task omits a value.
2. Environment ceiling: the default maximum selected by a deployment.
3. Source maximum: the highest value an environment variable may select.
4. Persistence clamp: the value SQLite actually stores.

Those layers are not interchangeable. A graph may be accepted by validation
with a value that is later narrowed at persistence. The narrowest layer is the
effective durable contract.

All defaults below come from the current source, primarily:

- `server/task-graph.mjs`
- `server/task-runtime.mjs`
- `server/database.mjs`
- `server/worker-api.mjs`
- `scripts/remote-worker.mjs`
- `server/sandbox.mjs`
- `server/app.mjs`
- `server/index.mjs`
- `server/sse.mjs`
- `server/auth.mjs`
- `server/repository.mjs`
- `server/runtime.mjs`

## Durable Graph Contract

| Parameter | Fallback or default | Allowed or effective range |
| --- | ---: | ---: |
| Graph name | required | 1 to 180 characters |
| Graph key | `dynamic` when invalid or omitted | 1 to 120 characters; starts alphanumeric |
| Graph version | `1` | `1` to `100,000` |
| Nodes | required | 1 to environment `maxNodes`, default 32 |
| Graph depth | computed | 1 to environment `maxDepth`, default 12 |
| Dependencies per node | `0` | 0 to environment `maxDependencies`, default 12 |
| Node key | required | 1 to 64 characters, lowercase, starts with a letter |
| Node title | required | 1 to 180 characters |
| Node roles | required | `researcher`, `coder`, `reviewer`, `synthesizer` |
| Task input | `{}` | serialized JSON no longer than 120,000 characters |
| Task timeout | `180,000 ms` | `1,000` to `600,000 ms` |
| Task attempts | `1` | 1 to `TANDEM_TASK_GRAPH_MAX_ATTEMPTS` |
| Retry delay | `1,000 ms` | 0 to `TANDEM_TASK_GRAPH_MAX_RETRY_DELAY_MS` |

Graph environment variables:

| Variable | Default | Source maximum |
| --- | ---: | ---: |
| `TANDEM_TASK_GRAPH_MAX_NODES` | 32 | 128 |
| `TANDEM_TASK_GRAPH_MAX_DEPTH` | 12 | 32 |
| `TANDEM_TASK_GRAPH_MAX_DEPENDENCIES` | 12 | 32 |
| `TANDEM_TASK_GRAPH_MAX_CONCURRENCY` | 8 | 64 |
| `TANDEM_TASK_GRAPH_MAX_ATTEMPTS` | 5 | 10 |
| `TANDEM_TASK_GRAPH_MAX_RETRY_DELAY_MS` | 60,000 | 300,000 |

### Concurrency Values

Graph concurrency is easy to misstate because four different limits exist:

| Layer | Value |
| --- | ---: |
| Normalized graph fallback | 4 |
| Default environment ceiling | 8 |
| Environment source maximum | 64 |
| SQLite persistence clamp | 32 |

`normalizeTaskGraph()` uses fallback `4` if `maxConcurrency` is absent. The
runtime creates graph limits with a default environment ceiling of `8`.
An operator can raise that setting only to `64`. `createAgentWorkflow()` then
clamps the persisted workflow to `32`.

For a default deployment, an omitted graph value becomes `4`. An explicit
request between `5` and `8` remains valid. An environment setting above `8`
can raise the validation ceiling, but the database still stores no more than
`32`.

### Attempts and Retry Delay

The same four-layer problem exists for retries:

- request fallback for attempts is `1`;
- default environment ceiling is `5`;
- environment source maximum is `10`;
- SQLite persistence clamp is `5`.

Retry delay:

- request fallback is `1,000 ms`;
- default environment ceiling is `60,000 ms`;
- environment source maximum is `300,000 ms`;
- SQLite persistence clamp is `60,000 ms`.

The public graph validator can accept up to `10` attempts and `300,000 ms` when
the environment is raised, but the current durable workflow will store at most
`5` and `60,000 ms`. Treat this as a persistence mismatch to resolve before
claiming higher retry limits.

Retry backoff is calculated as:

```text
min(60_000, retryDelayMs * 2 ** (attemptNumber - 1))
```

## Local Durable Runner

| Parameter | Default | Range |
| --- | ---: | ---: |
| Claim poll interval | `75 ms` | `10` to `2,000 ms` |
| Lease duration | `30 s` | `5` to `900 s` |
| Concurrency | workflow `maxConcurrency` | `1` to workflow `maxConcurrency` |

The local runner is part of the API process. It can execute several independent
tasks concurrently, but all scheduling still shares one Node event loop and one
SQLite authority.

## Leases and Attempts

| Parameter | Current behavior |
| --- | --- |
| Lease token | 32 random bytes represented as 64 hex characters |
| Stored token | SHA-256 hash only in SQLite |
| Attempt statuses | `running`, `completed`, `failed`, `expired`, `cancelled` |
| Expiry behavior | Retry while attempts remain, otherwise fail |
| Stale operation behavior | HTTP `409` |

A lease is a fencing mechanism, not just a timeout timestamp. A worker must
present the token tied to the active attempt for heartbeat, completion, or
failure. A stale or wrong-worker token cannot mutate the attempt.

## Remote Worker Runtime

| Variable | Default | Range |
| --- | ---: | ---: |
| `TANDEM_WORKER_ROLES` | all four roles | allowlisted unique roles |
| `TANDEM_WORKER_CONCURRENCY` | 1 | 1 to 32 |
| `TANDEM_WORKER_LEASE_SECONDS` | 30 | 5 to 900 |
| `TANDEM_WORKER_POLL_INTERVAL_MS` | 500 | 100 to 30,000 |
| `TANDEM_WORKER_HEARTBEAT_INTERVAL_MS` | 10,000 | 1,000 to 60,000 |
| `TANDEM_WORKER_REQUEST_TIMEOUT_MS` | 10,000 | 1,000 to 60,000 |
| `TANDEM_WORKER_TASK_TIMEOUT_MS` | 600,000 | 1,000 to 3,600,000 |
| Worker response body | n/a | maximum 1 MB |
| Executor arguments | `[]` | maximum 64 strings, 4,096 characters each |
| Workflow scope | all eligible workflows | optional one workflow ID |

Required worker values:

```text
TANDEM_WORKER_URL
TANDEM_WORKER_TOKEN
TANDEM_WORKER_EXECUTOR
TANDEM_WORKER_REPOSITORY
TANDEM_SANDBOX_IMAGE
```

The worker URL must be absolute HTTP or HTTPS and must not contain embedded
credentials. The worker bearer token is 32 to 256 characters from the accepted
token character set.

The worker refuses to start unless registration reports:

```text
capabilities.sandbox = "container"
```

There is no host-execution fallback.

## Sandbox Runtime

| Variable or option | Default | Range or rule |
| --- | ---: | --- |
| `TANDEM_SANDBOX_RUNTIME` | `auto` | `auto`, `docker`, or `podman` |
| `TANDEM_SANDBOX_IMAGE` | required | local image; never pulled |
| `TANDEM_SANDBOX_MEMORY` | `512m` | normalized container memory value |
| `TANDEM_SANDBOX_CPUS` | 1 | `0.1` to `16` |
| `TANDEM_SANDBOX_PIDS_LIMIT` | 128 | 16 to 4,096 |
| `TANDEM_SANDBOX_TMPFS_SIZE` | `64m` | normalized memory value |
| Sandbox timeout | `180,000 ms` | `1,000` to `3,600,000 ms` |
| stdout capture | n/a | maximum 1 MB |
| stderr capture | n/a | maximum 1 MB |
| Sandbox input | n/a | maximum 120,000 characters |

Fixed container controls:

```text
--rm
--init
--pull=never
--network=none
--read-only
--cap-drop=ALL
--security-opt=no-new-privileges
--user=65534:65534
repository mounted read-only at /workspace
```

`--pull=never` is deliberate. A missing local image causes failure instead of
an implicit network fetch. This makes image supply an operator responsibility.

## HTTP, SSE, and Process Lifecycle

| Parameter | Default | Range |
| --- | ---: | ---: |
| JSON request body | 3 MB | fixed |
| Public rate limit | 120/min | 10 to 10,000 |
| Authenticated rate limit | 600/min | 30 to 10,000 |
| SSE buffered bytes | 1 MB | 16 KiB to 64 MiB |
| Graceful shutdown drain | 10 s | 1 to 60 s |
| Housekeeping interval | 1 h | 1 min to 24 h |
| Listen backlog | 511 | 128 to 65,535 |
| Session lifetime | 168 h | 1 to 720 h |

Environment variables:

```text
TANDEM_PUBLIC_RATE_LIMIT_PER_MINUTE
TANDEM_RATE_LIMIT_PER_MINUTE
TANDEM_RATE_LIMIT_DISABLED
TANDEM_SSE_MAX_BUFFERED_BYTES
TANDEM_SHUTDOWN_TIMEOUT_MS
TANDEM_HOUSEKEEPING_INTERVAL_MS
TANDEM_LISTEN_BACKLOG
TANDEM_SESSION_HOURS
TANDEM_TRUST_PROXY
```

Set `TANDEM_TRUST_PROXY=1` only when a trusted reverse proxy sets client address
headers correctly. Otherwise a client may influence rate-limit identity.

## Model and Agent Limits

| Parameter | Default | Effective boundary |
| --- | ---: | ---: |
| Provider timeout | `120,000 ms` | `10,000` to `300,000 ms` |
| Model rounds | 5 | bounded tool loop |
| Tool calls | 12 | per agent run |
| Tool result | 40,000 characters | truncated before model context |
| Repository read | 24,000 characters | per read |
| Workflow steps | 12 | legacy live workflow limit |
| Specialist ready timeout | 10,000 ms | 100 ms to source maximum |
| Specialist execution timeout | 180,000 ms | 100 ms to source maximum |
| Model messages | 200 | child request boundary |

Model routing variables:

```text
TANDEM_MODEL_PROVIDER
TANDEM_MODEL
TANDEM_MODEL_BASE_URL
TANDEM_MODEL_API_KEY
TANDEM_MODEL_VISION
TANDEM_MODEL_TIMEOUT_MS
TANDEM_RESEARCHER_MODEL
TANDEM_CODER_MODEL
TANDEM_REVIEWER_MODEL
TANDEM_SYNTHESIZER_MODEL
TANDEM_MAX_MODEL_ROUNDS
TANDEM_MAX_TOOL_CALLS
TANDEM_SPECIALIST_TIMEOUT_MS
TANDEM_WORKER_READY_TIMEOUT_MS
```

Role-specific model variables select a model name on the same configured
provider endpoint. They are not arbitrary provider credential selectors.

## Repository and Attachment Limits

| Parameter | Default | Range or limit |
| --- | ---: | ---: |
| Repository file content | n/a | 512 KiB |
| Proposal files | n/a | maximum 20 |
| Repository indexed files | 1,000 | 10 to 100,000 |
| Repository indexed bytes | 50 MiB | 1 MiB to 10 GiB |
| Tree entries in response | 800 | fixed |
| Tree recursion depth | 8 | fixed |
| Directory cache entries | 5,000 | fixed LRU behavior |
| Chat history page | 30 | request-specific |
| Attachments per message | 12 | request-specific |
| Knowledge entries per request | 20 | request-specific |

Repository variables:

```text
TANDEM_REPOSITORY_MAX_FILES
TANDEM_REPOSITORY_MAX_BYTES
```

These are protection limits, not promises that every allowed file is useful.
Protected paths, binary detection, ignored directories, and containment rules
still apply.

## Retention

Housekeeping retention values are clamped independently to `1..3,650` days.

| Data class | Default retention | Variable |
| --- | ---: | --- |
| Workflow history | 90 days | `TANDEM_WORKFLOW_RETENTION_DAYS` |
| Agent run history | 90 days | `TANDEM_AGENT_RETENTION_DAYS` |
| Knowledge | 30 days | `TANDEM_KNOWLEDGE_RETENTION_DAYS` |
| Proposals | 90 days | `TANDEM_PROPOSAL_RETENTION_DAYS` |
| Audit records | 365 days | `TANDEM_AUDIT_RETENTION_DAYS` |
| Usage records | 365 days | `TANDEM_USAGE_RETENTION_DAYS` |

Retention affects event replay. A cursor beyond retained data cannot reconstruct
the removed history.

## Access and Origin Controls

`/api/metrics` requires an authenticated email listed in either:

```text
TANDEM_ADMIN_EMAILS
TANDEM_OPERATOR_EMAILS
```

Allowed-origin variables are read from:

```text
TANDEM_ALLOWED_ORIGINS
TANDEM_CORS_ORIGINS
```

`TANDEM_COOKIE_SECURE` controls secure cookie behavior. Use secure cookies when
terminating HTTPS in front of the API.

## Parameter Review Checklist

Before changing a limit, answer:

1. Is this a request fallback or a deployment ceiling?
2. Will the value survive the database persistence clamp?
3. Does the worker also enforce the limit?
4. Can the API event loop tolerate the extra active work?
5. Does the sandbox remain bounded when concurrency rises?
6. Is retention long enough for the intended replay behavior?
7. Has a test asserted the effective value after normalization?

The next page explains why these design choices were selected over the main
alternatives: [08-ALTERNATIVES-AND-TRADE-OFFS.md](08-ALTERNATIVES-AND-TRADE-OFFS.md).
