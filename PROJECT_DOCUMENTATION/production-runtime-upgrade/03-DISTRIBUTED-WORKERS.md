# Distributed Workers

## Purpose

The distributed worker path lets separate processes or machines claim durable
tasks from the Tandem control plane. This is a real protocol boundary, not a
prompt persona split.

The control plane remains one API server and one SQLite database. A worker is
an authenticated client, not a second database authority.

## What a Worker Receives

A claim includes:

- workflow ID;
- task ID and node key;
- role and title;
- task input;
- dependency outputs;
- attempt number and ID;
- worker ID;
- raw lease token;
- lease expiration time;
- retry and timeout metadata.

It does not receive:

- model provider API keys;
- database credentials;
- server session cookies;
- arbitrary host paths outside its configured sandbox mount;
- authority to approve repository proposals.

## Registration

An owner registers a worker through:

```text
POST /api/workers/register
```

Example body:

```json
{
  "name": "windows-coder-1",
  "leaseSeconds": 30,
  "capabilities": {
    "roles": ["coder", "reviewer"],
    "labels": ["windows", "local"],
    "maxConcurrency": 2,
    "sandbox": "container"
  }
}
```

The server generates a random bearer token and returns it once:

```json
{
  "worker": {
    "id": "...",
    "name": "windows-coder-1",
    "capabilities": {
      "roles": ["coder", "reviewer"],
      "sandbox": "container"
    }
  },
  "token": "..."
}
```

The database stores only the SHA-256 hash of the token. Store the raw token in
the worker's secret environment or secret manager. Do not commit it.

## Authentication

Every worker request uses:

```text
Authorization: Bearer <token>
```

The router:

1. parses the bearer token;
2. hashes it;
3. looks up an enabled worker globally;
4. attaches the worker and its workspace to the request;
5. rejects all other requests with `401`.

The worker API is mounted at:

```text
/api/worker
/api/v1/worker
```

The remote worker rejects registration capabilities whose sandbox is not
`container`. This prevents accidentally treating a process-only worker as a
container worker.

## Protocol

### Identity

```text
GET /api/worker/me
```

Use this to verify the token and inspect capabilities.

### Heartbeat

```text
POST /api/worker/heartbeat
{"leaseSeconds": 30}
```

This updates the worker status, last heartbeat, and default lease duration.

### Claim

```text
POST /api/worker/tasks/claim
{
  "roles": ["coder", "reviewer"],
  "leaseSeconds": 30
}
```

An optional `workflowId` scopes the claim to one workflow. Without it, the
claim competes across all eligible running workflows in the worker's
workspace.

A successful claim returns `201` with the task and lease. No ready task
returns `204`.

### Attempt heartbeat

```text
POST /api/worker/attempts/:attemptId/heartbeat
{
  "workflowId": "...",
  "leaseToken": "...",
  "leaseSeconds": 30
}
```

The server checks worker ownership, attempt state, hash, and expiry.

### Complete

```text
POST /api/worker/attempts/:attemptId/complete
{
  "workflowId": "...",
  "leaseToken": "...",
  "output": {}
}
```

### Fail

```text
POST /api/worker/attempts/:attemptId/fail
{
  "workflowId": "...",
  "leaseToken": "...",
  "error": "Reason",
  "cancelled": false
}
```

### Event access

```text
GET /api/worker/workflows/:workflowId/events?after=0&limit=500
```

This is restricted to the worker's workspace.

## Worker Lifecycle

```text
start
  |
  +-- read configuration
  +-- detect Docker/Podman
  +-- GET /me
  +-- verify container capability
  +-- start worker heartbeat loop
  +-- start claim loop
          |
          +-- claim task
          +-- start heartbeat timer
          +-- run command in container
          +-- parse JSON output
          +-- POST complete
          +-- or POST fail
          |
          +-- repeat until stop
```

The worker's concurrency is limited to `1..32`. It does not spin up more
containers than configured.

## Executor Contract

The container command is configured by:

```text
TANDEM_WORKER_EXECUTOR
TANDEM_WORKER_EXECUTOR_ARGS_JSON
```

Example:

```text
TANDEM_WORKER_EXECUTOR=node
TANDEM_WORKER_EXECUTOR_ARGS_JSON=["executor.mjs"]
```

The command receives one JSON task object on stdin:

```json
{
  "workerId": "...",
  "workflowId": "...",
  "task": {
    "id": "...",
    "key": "...",
    "role": "coder",
    "title": "...",
    "input": {},
    "dependencies": []
  },
  "attempt": {
    "id": "...",
    "number": 1,
    "leaseExpiresAt": "..."
  }
}
```

It must write one JSON object to stdout. The worker parses:

- object: preserved;
- array or primitive: wrapped as `{ "output": value }`;
- non-JSON text: `{ "output": "text" }`;
- empty output: `{}`.

The worker adds sandbox metadata and a bounded stderr tail to the output.

## Configuration

Minimum configuration:

```text
TANDEM_WORKER_URL=http://127.0.0.1:8787/api/worker
TANDEM_WORKER_TOKEN=<one-time-token>
TANDEM_WORKER_EXECUTOR=node
TANDEM_WORKER_EXECUTOR_ARGS_JSON=["executor.mjs"]
TANDEM_WORKER_REPOSITORY=C:\absolute\path\to\repository
TANDEM_SANDBOX_IMAGE=node:22-bookworm-slim
```

The image must exist locally because the sandbox uses `--pull=never`.

Useful worker options:

```text
TANDEM_WORKER_ROLES=researcher,coder,reviewer,synthesizer
TANDEM_WORKER_CONCURRENCY=1
TANDEM_WORKER_LEASE_SECONDS=30
TANDEM_WORKER_POLL_INTERVAL_MS=500
TANDEM_WORKER_HEARTBEAT_INTERVAL_MS=10000
TANDEM_WORKER_REQUEST_TIMEOUT_MS=10000
TANDEM_WORKER_TASK_TIMEOUT_MS=600000
TANDEM_WORKER_WORKFLOW_ID=
```

See [07-PARAMETERS-AND-DEFAULTS.md](07-PARAMETERS-AND-DEFAULTS.md) for the full
inventory.

## Repository Mount

The worker validates `TANDEM_WORKER_REPOSITORY` as an absolute existing
directory. The sandbox then mounts it at `/workspace` read-only.

Consequences:

- the executor can inspect files;
- the executor cannot modify the host repository directly;
- the executor can write only to `/tmp`, which is a bounded temporary
  filesystem;
- output must return through stdout JSON or another explicit mechanism;
- a task that needs to apply a change should propose a patch or return content,
  not assume it can write to the host checkout.

## Error Handling

| Condition | Result |
| --- | --- |
| Invalid token | `401`, worker stops on terminal auth error |
| Worker disabled | `404` or `401`, worker stops |
| No ready task | `204`, worker polls again |
| Claim role outside registration | `403` |
| Stale lease | `409` |
| Container runtime missing | fail closed |
| Executor exits nonzero | sandbox error, worker posts failure |
| Heartbeat fails | task controller aborts, worker posts failure |
| Worker receives `SIGINT`/`SIGTERM` | stops claiming, aborts active tasks, posts cancellation |

## Security Design

### Secrets

- raw bearer tokens are returned only at registration;
- raw lease tokens are returned only in a claim;
- both are stored as hashes;
- provider credentials remain server-side;
- the sandbox process receives a small environment allowlist.

### Authorization

- worker is globally resolved by token hash;
- all task operations are constrained to its workspace;
- claim roles must be a subset of registered roles;
- attempt ownership is checked before heartbeat, completion, or failure.

### Sandbox

The worker refuses to start if the registered capability is not `container`.
The actual sandbox behavior is documented in
[06-SANDBOX-THREAT-MODEL.md](06-SANDBOX-THREAT-MODEL.md).

## Operational Checks

Before starting a worker:

1. API server is running.
2. Worker was registered by a workspace owner.
3. Raw token is in the worker environment.
4. Docker Desktop or Podman is running.
5. Sandbox image exists locally.
6. Repository path is absolute and readable.
7. Executor command exists inside the image.
8. Worker roles match the tasks you expect.
9. Worker concurrency is below host capacity.

## Owner Management Surface

Workspace owners can open the **Workers** view in the application shell. The
view is intentionally an inspection and control surface, not the security
boundary. The server still enforces owner authorization on every inventory,
attestation, signing-key, revoke, and disable request.

The fleet view shows:

- heartbeat-derived health (`Online`, `Stale lease`, or `Disabled`);
- role and label capabilities;
- advertised maximum concurrency;
- executor and sandbox mode;
- active and revoked signing keys;
- current container-attestation runtime, image reference, and image digest.

`Online` means the last heartbeat is within the worker's lease window. It does
not mean that the worker is currently executing a task. `Stale lease` means the
heartbeat is older than that window and the control plane may reclaim work.
An absent or expired attestation is displayed as missing trust evidence; it is
not silently treated as a successful container check.

Owners can disable a worker or revoke a signing key after an explicit
confirmation. Disabling a worker removes it from the active inventory, disables
its bearer token, and invalidates its trust material. Revoking a key
invalidates attestations backed by that key. The server performs these
operations transactionally so a partially completed security operation is not
reported as success.

If one of the two detail requests fails, the UI retains whichever response
succeeded and shows a contextual warning rather than collapsing the entire
worker row. This is deliberate: operational evidence should be preserved even
when a secondary trust endpoint is unavailable.

## Tests and Gaps

Automated tests cover:

- token authentication;
- role restriction;
- claim behavior;
- lease ownership;
- completion and failure;
- worker stop behavior;
- owner worker listing and disable behavior;
- signing-key revocation and attestation invalidation;
- worker UI partial-detail recovery;
- response size limits;
- sandbox argument construction;
- output parsing;
- fail-closed runtime detection.

The tests mock network and process boundaries. No real Docker or Podman
container test has run in this workspace. Treat Windows bind mounts, image
availability, and container-engine differences as deployment risks until a
real integration test passes.

## Why HTTP Polling

The current worker protocol uses authenticated HTTP polling. It is simple,
inspectable, and compatible with local and remote processes.

It is not a push-based scheduler and not a high-throughput message broker.
Claim polling adds latency and database load. A queue system such as
PostgreSQL `SKIP LOCKED` or a purpose-built broker is a later scaling step.

## Why Workers Do Not Call the Provider Directly

Keeping provider credentials on the server:

- prevents credential spread to remote hosts;
- centralizes usage accounting;
- centralizes provider selection;
- avoids granting a worker a model API key just to run code;
- makes sandbox and model execution separate concerns.

If worker-side model calls become necessary, add an authenticated provider
gateway with quotas and audit records. Do not place the provider key in worker
environment variables without an explicit security review.
