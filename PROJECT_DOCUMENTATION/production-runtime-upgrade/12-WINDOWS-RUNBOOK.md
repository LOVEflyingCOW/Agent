# Windows Runbook

## Scope

This is the native Windows PowerShell runbook for Tandem Agent Workspace.
It covers:

- Node.js 24 and the built-in `node:sqlite` module;
- the API and Vite web application;
- local process-isolated specialists;
- a registered remote worker;
- Docker Desktop or Podman sandbox execution;
- tests, build, shutdown, cancellation, and cleanup.

Use `npm.cmd`, not the bare `npm` command. Do not use Bash, WSL shell
commands, or Unix path syntax. WSL is not required by this runbook.

The Docker Desktop or Podman installation may use Windows virtualization,
WSL 2, or a Linux VM internally. The commands you run remain PowerShell
commands. If virtualization or the container engine is unavailable, the
remote-worker path must fail closed rather than falling back to host
execution.

## Prerequisites

| Requirement                                     | Check                                          |
| ----------------------------------------------- | ---------------------------------------------- |
| Node.js 24 or newer                             | `node --version`                               |
| `node:sqlite` available                         | Node import smoke test below                   |
| npm                                             | `npm.cmd --version`                            |
| Local model provider                            | Ollama, OpenAI, or another compatible endpoint |
| Container runtime for remote workers            | Docker Desktop or Podman                       |
| Enough disk space for the image and SQLite data | At least 2 GiB free                            |

Open PowerShell at the project root:

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent
```

### Check Node and SQLite

```powershell
node --version
npm.cmd --version
node -e "import('node:sqlite').then(({ DatabaseSync }) => { const db = new DatabaseSync(':memory:'); db.exec('SELECT 1'); db.close(); console.log('node:sqlite ok'); })"
```

The Node version must be 24 or newer. A Node build without `node:sqlite`
cannot run the current persistence layer.

## Install the Application

```powershell
npm.cmd install
if (-not (Test-Path .env)) {
  Copy-Item .env.example .env
}
```

Do not replace an existing `.env`. Review it before starting the server.

## Configure the API

The checked-in example selects local Ollama:

```dotenv
TANDEM_MODEL_PROVIDER=ollama
TANDEM_MODEL=qwen2.5-coder:3b
TANDEM_MODEL_BASE_URL=http://127.0.0.1:11434/v1
TANDEM_MODEL_VISION=0
PORT=8787
TANDEM_DATA_DIR=
TANDEM_MODEL_TIMEOUT_MS=120000
TANDEM_LOG_REQUESTS=0
```

For an OpenAI-compatible provider, keep the API key on the server:

```dotenv
TANDEM_MODEL_PROVIDER=openai
TANDEM_MODEL=gpt-4.1-mini
TANDEM_MODEL_BASE_URL=https://api.openai.com/v1
TANDEM_MODEL_API_KEY=replace-with-a-secret
```

Do not put provider keys in worker environment variables. The worker protocol
is designed so provider credentials remain on the API server.

The most important runtime limits are:

```dotenv
# Optional durable graph ceilings
# TANDEM_TASK_GRAPH_MAX_NODES=32
# TANDEM_TASK_GRAPH_MAX_DEPTH=12
# TANDEM_TASK_GRAPH_MAX_DEPENDENCIES=12
# TANDEM_TASK_GRAPH_MAX_CONCURRENCY=8
# TANDEM_TASK_GRAPH_MAX_ATTEMPTS=5
# TANDEM_TASK_GRAPH_MAX_RETRY_DELAY_MS=60000

# Optional operational settings
# TANDEM_SSE_MAX_BUFFERED_BYTES=1048576
# TANDEM_SHUTDOWN_TIMEOUT_MS=10000
```

The normalized graph concurrency fallback is `4`. The default environment
ceiling is `8`, the environment source maximum is `64`, and SQLite stores no
more than `32`.

## One-Click Start With Existing Local Resources

After the manual prerequisites above and the container images described below
exist on the machine, start the workspace from the repository root:

```powershell
.\start-tandem.cmd
```

The launcher performs preflight before any service starts. It checks Node.js
24 and `node:sqlite`, installed npm packages, `.env`, free or reusable native
and distributed ports, the configured model provider, the local Ollama
executable and every referenced model blob, Docker CLI, Docker engine, Docker
Compose, the Compose service definition, and all required local images. A
healthy native API or Vite workspace is reused. If a prerequisite fails, the
launcher prints the failed check and the manual fix, then exits without
starting anything.

The launcher never runs `npm install`, `npm ci`, `docker build`, `docker pull`,
or `ollama pull`. Prepare missing resources once by hand:

```powershell
# Native application
npm.cmd ci
if (-not (Test-Path -LiteralPath ".env")) {
  Copy-Item -LiteralPath ".env.example" -Destination ".env"
}

# Local model
ollama pull qwen2.5-coder:3b

# Docker images used by the Compose stack and sandbox
docker build -f Dockerfile.distributed -t tandem-distributed-runtime:local .
docker build -f Dockerfile.specialist -t tandem-specialist:local .
docker pull pgvector/pgvector:pg16
docker pull node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
```

Select a narrower startup mode when needed:

```powershell
.\start-tandem.cmd --mode=local
.\start-tandem.cmd --mode=distributed
.\start-tandem.cmd --mode=check
.\start-tandem.cmd --mode=local --check
.\start-tandem.cmd --mode=distributed --check
```

- `all` starts the native API, Vite, configured Ollama when it is stopped, and
  the Compose stack.
- `local` starts only the native API, Vite, and configured local provider.
- `distributed` starts only the Compose stack.
- `check` runs preflight without starting any service.

The Compose command is pinned to `docker compose up -d --no-build --pull never`,
so a missing image stops startup instead of causing a pull or build. Compose
containers continue in the background. Stop them with `docker compose stop`;
named volumes are preserved. With `all` or `local`, pressing `Ctrl+C` stops
the native API, Vite, and any provider process started by that invocation,
while leaving Docker Desktop and Compose containers running. Detached provider
processes are reported explicitly and do not keep an otherwise idle launcher
window open.

## Start Ollama

If Ollama is already running as a service, skip `ollama serve`.

```powershell
ollama --version
ollama pull qwen2.5-coder:3b
ollama serve
```

Run `ollama serve` in its own PowerShell window. It blocks until stopped.
Verify the local provider from another window:

```powershell
Invoke-RestMethod http://127.0.0.1:11434/api/tags | ConvertTo-Json -Depth 4
```

If the selected model is not installed, the API may be live while agent work
is not ready for that model.

## Start the Development Application

From the project root:

```powershell
npm.cmd run dev
```

This starts:

- API: `http://127.0.0.1:8787`
- Web application: `http://127.0.0.1:5173`

Open `http://127.0.0.1:5173` in a browser. Create the first account in the
browser and remember the email and password. The first account owns the
starter workspace and can register workers.

Check both health surfaces:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/api/health/live | ConvertTo-Json -Depth 5
Invoke-RestMethod http://127.0.0.1:8787/api/health/ready | ConvertTo-Json -Depth 8
```

`/api/health/live` proves that the process is alive. `/api/health/ready`
proves that the database and provider are ready enough to serve. A live
process can still return `503` from readiness.

## Start a Production-Like Local Build

After the development flow works:

```powershell
npm.cmd run build
npm.cmd start
```

The API serves the built application at:

```text
http://127.0.0.1:8787
```

The latest recorded build passed with 32 emitted chunks and no Vite
large-chunk warning. The entry and shared JavaScript chunks are 259.15 kB and
168.98 kB.

## Container Runtime Setup

The remote-worker path requires Docker or Podman. It never runs the executor
directly on the host.

### Docker Desktop

Install Docker Desktop from Docker's official installer or, when available in
the configured winget source, with:

```powershell
winget install --id Docker.DockerDesktop -e
```

Open Docker Desktop from the Start menu and wait until the engine reports
running. Then verify:

```powershell
docker version
docker info --format '{{.ServerVersion}}'
```

If Docker Desktop reports that virtualization or WSL 2 is unavailable, enable
virtualization in firmware and install the required Windows virtualization
feature through the supported Windows setup flow. Do not treat a failed
container runtime as permission to execute the worker on the host.

### Podman

Install Podman using its official Windows installer or the applicable winget
package. Initialize and start the Podman machine:

```powershell
podman machine init
podman machine start
podman version
podman info
```

`podman machine init` only needs to run once. If the machine already exists,
use `podman machine start`.

### Prepare the Sandbox Image

The sandbox always passes `--pull=never`. The image must already exist
locally. This is deliberate: a missing image must fail rather than cause an
implicit network fetch.

Docker:

```powershell
docker pull node:22-bookworm-slim
docker image inspect node:22-bookworm-slim --format '{{.Id}}'
```

Podman with a fully qualified image name:

```powershell
podman pull docker.io/library/node:22-bookworm-slim
podman image inspect docker.io/library/node:22-bookworm-slim --format '{{.Id}}'
```

Use the exact local image name when setting `TANDEM_SANDBOX_IMAGE`. If the
image is absent, the worker reports a sandbox failure and does not fall back.

## Create a Local Executor Contract

The sandbox mounts the repository read-only at `/workspace` and runs the
configured command with `/workspace` as its working directory. The executor
receives one JSON task object on stdin and must write one JSON object to
stdout.

For an infrastructure smoke test, create `tandem-worker-executor.mjs` in the
repository with an executor that validates the contract without attempting
to modify files:

```javascript
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  input += chunk;
}

const payload = JSON.parse(input || "{}");
const task = payload.task || {};
const result = {
  ok: true,
  workerId: payload.workerId,
  taskKey: task.key,
  role: task.role,
  title: task.title,
};

process.stdout.write(JSON.stringify(result));
```

This sample proves stdin, stdout, container startup, sandbox limits, task
completion, and lease cleanup. It is not a model executor. Replace it with a
real executor when remote tasks must perform domain work. A real executor
must still return bounded JSON and must not assume that `/workspace` is
writable.

## Register a Worker

Worker registration is owner-only. The registration response returns the raw
bearer token exactly once. The server stores only its SHA-256 hash.

Use this PowerShell flow after the API is running and the first account exists.
Replace the email and password placeholders in your terminal; do not commit
real credentials.

```powershell
$baseUrl = "http://127.0.0.1:8787"
$apiBase = "$baseUrl/api"
$ownerEmail = "owner@example.com"
$ownerPassword = "replace-with-the-account-password"

$loginBody = @{
  email = $ownerEmail
  password = $ownerPassword
} | ConvertTo-Json

$session = Invoke-RestMethod `
  -Uri "$apiBase/auth/login" `
  -Method Post `
  -ContentType "application/json" `
  -Body $loginBody `
  -SessionVariable webSession

$workspaceId = $session.workspaces[0].id
$csrfCookie = $webSession.Cookies.GetCookies([Uri]$baseUrl) |
  Where-Object { $_.Name -eq "tandem_csrf" } |
  Select-Object -First 1

if (-not $csrfCookie) {
  throw "The login response did not establish the CSRF cookie."
}

$csrfToken = $csrfCookie.Value
$workspaceHeaders = @{
  "X-Workspace-Id" = $workspaceId
  "X-CSRF-Token" = $csrfToken
}

$registration = @{
  name = "windows-coder-1"
  leaseSeconds = 30
  capabilities = @{
    roles = @("researcher", "coder", "reviewer", "synthesizer")
    labels = @("windows", "local")
    maxConcurrency = 2
    sandbox = "container"
  }
} | ConvertTo-Json -Depth 6

$registered = Invoke-RestMethod `
  -Uri "$apiBase/workers/register" `
  -Method Post `
  -WebSession $webSession `
  -Headers $workspaceHeaders `
  -ContentType "application/json" `
  -Body $registration

$workerToken = $registered.token
$registered.worker
```

Keep `$workerToken` in the current worker shell or a secret manager. Do not
put it in the repository, logs, screenshots, or this runbook. If it is lost,
revoke the worker and register a new one.

The `sandbox` value must be `container`. A worker registered as
`process-only` is rejected by `scripts/remote-worker.mjs`, because the remote
worker has no host-execution fallback.

## Start the Remote Worker

Run the following in a separate PowerShell window at the project root. Set the
token from the registration step in that shell.

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent

$env:TANDEM_WORKER_URL = "http://127.0.0.1:8787/api/worker"
$env:TANDEM_WORKER_TOKEN = "paste-the-one-time-token-here"
$env:TANDEM_WORKER_ROLES = "researcher,coder,reviewer,synthesizer"
$env:TANDEM_WORKER_CONCURRENCY = "2"
$env:TANDEM_WORKER_LEASE_SECONDS = "30"
$env:TANDEM_WORKER_POLL_INTERVAL_MS = "500"
$env:TANDEM_WORKER_HEARTBEAT_INTERVAL_MS = "10000"
$env:TANDEM_WORKER_REQUEST_TIMEOUT_MS = "10000"
$env:TANDEM_WORKER_TASK_TIMEOUT_MS = "600000"
$env:TANDEM_WORKER_EXECUTOR = "node"
$env:TANDEM_WORKER_EXECUTOR_ARGS_JSON = '["tandem-worker-executor.mjs"]'
$env:TANDEM_WORKER_REPOSITORY = (Get-Location).Path
$env:TANDEM_SANDBOX_RUNTIME = "docker"
$env:TANDEM_SANDBOX_IMAGE = "node:22-bookworm-slim"
$env:TANDEM_SANDBOX_MEMORY = "512m"
$env:TANDEM_SANDBOX_CPUS = "1"
$env:TANDEM_SANDBOX_PIDS_LIMIT = "128"
$env:TANDEM_SANDBOX_TMPFS_SIZE = "64m"

npm.cmd run worker
```

For Podman, change:

```powershell
$env:TANDEM_SANDBOX_RUNTIME = "podman"
$env:TANDEM_SANDBOX_IMAGE = "docker.io/library/node:22-bookworm-slim"
```

The worker startup sequence is:

1. Detect the selected container runtime.
2. Call `GET /api/worker/me`.
3. Verify `capabilities.sandbox` is `container`.
4. Start the worker heartbeat loop.
5. Poll for eligible tasks.
6. Run each claimed task in the sandbox.
7. Complete or fail the attempt with its lease token.

### Verify the Worker

In a third PowerShell window, use the existing login session and workspace
headers:

```powershell
$workers = Invoke-RestMethod `
  -Uri "$apiBase/workers" `
  -WebSession $webSession `
  -Headers @{ "X-Workspace-Id" = $workspaceId }

$workers.workers | Format-Table id,name,status,lastHeartbeatAt,leaseSeconds

$me = Invoke-RestMethod `
  -Uri "$apiBase/worker/me" `
  -Headers @{ Authorization = "Bearer $workerToken" }

$me.worker | ConvertTo-Json -Depth 8
```

`$apiBase`, `$webSession`, `$workspaceId`, and `$workerToken` must be set in
that shell. A copied token is a secret; do not paste it into a shared browser
or chat.

## Start a Graph Request

The browser exposes team mode and the workflow surfaces. A durable graph can
also be submitted through the authenticated API by including
`options.taskGraph` in a chat request. The graph is bounded by:

- default 32 nodes;
- default depth 12;
- default 12 dependencies per node;
- normalized concurrency fallback 4;
- default environment concurrency ceiling 8;
- SQLite persistence clamp 32.

Use the UI first to confirm provider inference. Use a small independent graph
before testing parallel branches. Do not start with dozens of model-backed
nodes just to test scheduling.

## Inspect Workflows

List workflows owned by the active workspace:

```powershell
$workflows = Invoke-RestMethod `
  -Uri "$apiBase/agent-workflows" `
  -WebSession $webSession `
  -Headers @{ "X-Workspace-Id" = $workspaceId }

$workflows.workflows | Format-Table id,status,graphKey,createdAt,updatedAt
```

Inspect one workflow:

```powershell
$workflowId = $workflows.workflows[0].id

Invoke-RestMethod `
  -Uri "$apiBase/agent-workflows/$workflowId" `
  -WebSession $webSession `
  -Headers @{ "X-Workspace-Id" = $workspaceId } |
  ConvertTo-Json -Depth 12
```

Inspect the ordered event replay:

```powershell
Invoke-RestMethod `
  -Uri "$apiBase/agent-workflows/$workflowId/events?after=0&limit=500" `
  -WebSession $webSession `
  -Headers @{ "X-Workspace-Id" = $workspaceId } |
  ConvertTo-Json -Depth 12
```

`after` is exclusive. Use the highest observed `sequence` as the next
`after` value. Replay is durable state and event history, not deterministic
provider-token regeneration.

## Cancel or Resume

Cancellation:

```powershell
Invoke-RestMethod `
  -Uri "$apiBase/agent-workflows/$workflowId/cancel" `
  -Method Post `
  -WebSession $webSession `
  -Headers $workspaceHeaders |
  ConvertTo-Json -Depth 10
```

Resume only after inspecting the workflow:

```powershell
$resumeBody = @{ after = 0 } | ConvertTo-Json

Invoke-RestMethod `
  -Uri "$apiBase/agent-workflows/$workflowId/resume" `
  -Method Post `
  -WebSession $webSession `
  -Headers $workspaceHeaders `
  -ContentType "application/json" `
  -Body $resumeBody |
  ConvertTo-Json -Depth 10
```

Resume can return `409` while a live lease exists. Do not edit the SQLite
database to bypass fencing. Wait for lease expiry, stop a known-dead worker,
or cancel the workflow according to the desired outcome.

## Tests and Build

Run these after implementation or dependency changes:

```powershell
npm.cmd test
npm.cmd run test:backend
npm.cmd run test:web
npm.cmd run build
npm.cmd run test:e2e
```

The last recorded verification was:

```text
Backend:  172 discovered, 163 passed, 0 failed, 9 environment-gated skips
Frontend: 5 files passed, 26 tests passed, 0 failed
Build:    1,852 modules transformed, 32 chunks, production build passed
Vite:     no large-chunk warning
Entry JS: 259.15 kB (81.22 kB gzip)
Shared JS: 168.98 kB (51.44 kB gzip)
Server:   typecheck:server and aggregate typecheck passed
Browser:  DAG success, reload persistence, resume, cancellation, provider
          cleanup, worker management, and worker reaping passed
```

The skipped backend test is the gated real-container lifecycle test. Run it
only after the container engine and exact test image are available:

```powershell
docker pull node:24-slim
docker build -f Dockerfile.specialist -t tandem-specialist:local .
$env:TANDEM_SANDBOX_TEST_IMAGE = "node:24-slim"
$env:TANDEM_SPECIALIST_TEST_IMAGE = "tandem-specialist:local"
$env:TANDEM_SANDBOX_RUNTIME = "docker"
npm.cmd run test:backend
Remove-Item Env:TANDEM_SANDBOX_TEST_IMAGE
Remove-Item Env:TANDEM_SPECIALIST_TEST_IMAGE
Remove-Item Env:TANDEM_SANDBOX_RUNTIME
```

On 2026-12-09, Docker Desktop's Linux engine was unavailable, so the mocked
sandbox lifecycle tests passed and the real-container test remained skipped.
On 2026-12-16, Docker Engine 29.3.1 reported Linux/amd64 with 16 CPUs, the
real sandbox and specialist tests passed 13 of 13 together, and the
Docker-backed full backend suite passed 133 of 134 tests with only the
PostgreSQL integration test skipped when no test database URL was supplied.
The self-contained browser E2E launches its own API, fake provider, temporary
database, and headless Edge profile. Detailed evidence is in
[17-BROWSER-E2E.md](17-BROWSER-E2E.md).

The repository does not need to rerun those tests merely to read these docs.
If you change runtime code, rerun them and record the new result.

Optional focused checks:

```powershell
npm.cmd run bench:quick
npm.cmd run bench:sse:quick
npm.cmd audit --audit-level=moderate
```

The QPS benchmark is not the primary agent-product metric. For concurrent
streams, inspect first-token latency, token-event interval p99, health p99,
completion count, and cancellation cleanup.

### Stress Validation

Start with the bounded smoke profiles:

```powershell
npm.cmd run bench:sse:quick
npm.cmd run bench:dag
```

The first command exercises solo or team stream behavior according to the
selected profile. The second verifies that process-isolated DAG branches
actually overlap and that specialist workers are reaped.

`npm.cmd run bench:sse:frontier` is a large breaking-point experiment, not a
routine smoke test. Its default profile can open thousands of streams. Run it
only on an isolated machine, check available memory first, and preserve the
result even when it is degraded. The recorded `4,096`-stream run completed but
failed interactive-health expectations; `8,192` streams were not tested
because the host lacked the chosen safety margin.

The authoritative methods, current numbers, failed artifacts, and non-claims
are in
[13-STRESS-VALIDATION.md](13-STRESS-VALIDATION.md). A completed stress run is
not automatically a passing capacity result, and a passing stress assertion is
not an SLA.

For browser QA, start the production server first:

```powershell
npm.cmd run build
npm.cmd start
```

In another PowerShell window:

```powershell
$env:TANDEM_APP_URL = "http://127.0.0.1:8787"
npm.cmd run qa:visual
Remove-Item Env:TANDEM_APP_URL
```

## Shutdown

### Stop the Worker

In the worker PowerShell window, press `Ctrl+C` once. The worker should:

1. Stop claiming new tasks.
2. Abort active sandbox commands.
3. Report failure or cancellation when it has a live fence.
4. Stop its heartbeat loop.
5. Exit.

Wait for the container process to be reaped. If a task is active, allow the
configured timeout path to finish. Do not repeatedly press `Ctrl+C` and assume
the container is gone.

### Stop the API

Press `Ctrl+C` once in the API window. Graceful shutdown drains for up to the
configured shutdown timeout. The default is 10 seconds, clamped to 1 to 60
seconds. Startup reconciliation handles incomplete workflows after a forced
stop, but reconciliation is not a substitute for a deliberate resume.

### Check for Orphan Containers

Docker:

```powershell
docker ps --filter "name=tandem-" --format "table {{.ID}}\t{{.Names}}\t{{.Status}}"
```

Podman:

```powershell
podman ps --filter "name=tandem-" --format "table {{.ID}}\t{{.Names}}\t{{.Status}}"
```

If a container remains after its worker has stopped, inspect its logs and
remove only the confirmed container ID:

```powershell
docker logs <container-id>
docker rm --force <container-id>
```

Do not remove the database, repository, or unrelated containers to clean up a
single failed sandbox attempt.

## Cleanup

The application stores durable data under `TANDEM_DATA_DIR` or the configured
default. It also keeps proposal and workflow metadata in SQLite. The
repository is mounted read-only in the remote sandbox.

For a cold backup:

1. Stop the API and all workers.
2. Copy `tandem.sqlite`, `tandem.sqlite-wal`, and `tandem.sqlite-shm` as a
   set.
3. Keep the repository and any artifact storage consistent with the backup.
4. Restore into a separate data directory before replacing working data.

Do not copy only the main SQLite file while WAL writes are active and treat it
as a valid snapshot.

To stop the local provider, press `Ctrl+C` in the `ollama serve` window or
stop the provider service using its normal service controls.

## Common PowerShell Errors

| Symptom                               | Likely cause                                                      | Action                                                     |
| ------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------- |
| `npm` is not recognized               | PowerShell command resolution                                     | Use `npm.cmd`                                              |
| `node:sqlite` import fails            | Node is too old or built without SQLite                           | Install Node.js 24+                                        |
| `EADDRINUSE`                          | Port already in use                                               | Inspect the listener and choose another port               |
| Readiness returns `503`               | Database or provider is not ready                                 | Check `.env`, model, and provider process                  |
| Login returns `401`                   | Wrong account password                                            | Use the account created in the browser                     |
| Register returns `400`                | Missing workspace header or invalid body                          | Send `X-Workspace-Id` and the exact registration schema    |
| Register returns `403`                | Missing or invalid CSRF token                                     | Read `tandem_csrf` from the logged-in cookie jar           |
| Worker returns `401`                  | Token was lost, copied incorrectly, or worker was revoked         | Register a new worker                                      |
| Worker says sandbox is not container  | Registration used `process-only`                                  | Revoke and register with `sandbox: "container"`            |
| Worker says container runtime missing | Docker/Podman is not running                                      | Start the engine and verify `docker info` or `podman info` |
| Image not found                       | The image is absent and `--pull=never` is mandatory               | Pull or load the exact local image                         |
| Repository path unavailable           | Worker path is relative, missing, or has unsupported characters   | Use an absolute existing directory                         |
| Bind mount failure                    | Docker Desktop sharing or Windows path configuration              | Enable sharing and retry with the same absolute path       |
| Task never starts                     | No worker has the required role or dependencies are incomplete    | Inspect workers, roles, task status, and events            |
| Claim returns `204`                   | No eligible task is ready                                         | This is normal; wait for work or inspect dependencies      |
| Completion returns `409`              | Lease expired, token is stale, or another worker owns the attempt | Do not bypass fencing; inspect and resume                  |
| Port is already occupied              | Another local process or old server                               | `Get-NetTCPConnection -LocalPort 8787`                     |

## Final Checklist

- [ ] `node --version` is 24 or newer.
- [ ] `node:sqlite` opens an in-memory database.
- [ ] `.env` is configured and not committed.
- [ ] `/api/health/live` returns success.
- [ ] `/api/health/ready` returns success.
- [ ] The browser opens at `http://127.0.0.1:5173` in development.
- [ ] A small team request completes through the local specialist path.
- [ ] Docker Desktop or Podman reports a running engine.
- [ ] The exact sandbox image is present locally.
- [ ] The worker is registered with `sandbox: "container"`.
- [ ] `GET /api/worker/me` returns the registered worker.
- [ ] A test graph task reaches completion with a claim and lease.
- [ ] Cancellation leaves the workflow terminal and the worker stopped.
- [ ] `npm.cmd test` and `npm.cmd run build` have been rerun after code
      changes.

Return to the [production runtime overview](README.md) or read the
[learning guide](11-LEARNING-GUIDE.md).
