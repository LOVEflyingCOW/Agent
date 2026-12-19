# Tandem Agent Workspace

**A local-first, inspectable workspace for multi-agent software work.**

<p align="center">
  <img src="./tandem-final-1440.png" alt="Tandem Agent Workspace showing a multi-agent coding conversation" width="100%" />
</p>

Tandem combines a polished browser workspace with a durable agent runtime:
Solo, Team, and dependency-aware DAG runs; real child-process specialists;
SQLite or PostgreSQL-backed tasks, leases, checkpoints, and replay;
authenticated remote workers; Docker/Podman sandboxing for worker execution;
repository proposals; knowledge retrieval; and bounded multimodal attachments.

This repository is an **engineering preview**. It is intentionally more than a
prompt wrapper. The default local mode uses SQLite and child-process
specialists. An optional Docker Compose profile runs two API replicas, three
independent workers, PostgreSQL, a repository authority, and a sandbox broker
on one host. That profile is real distributed coordination, not multi-host
high availability. These boundaries are documented explicitly below.

`Node.js 24+` | `React 19` | `Express 5` | `PostgreSQL or SQLite` | `Docker Compose`

## Contents

- [Why Tandem](#why-tandem)
- [Capabilities and boundaries](#capabilities-and-boundaries)
- [Screenshots](#screenshots)
- [Quick start](#quick-start)
- [Distributed Compose](#distributed-compose)
- [Environment setup](#environment-setup)
- [First workspace](#first-workspace)
- [Usage](#usage)
- [Agent modes and execution](#agent-modes-and-execution)
- [Architecture](#architecture)
- [Configuration](#configuration)
- [Remote workers and sandboxing](#remote-workers-and-sandboxing)
- [API and observability](#api-and-observability)
- [Knowledge, attachments, and repository changes](#knowledge-attachments-and-repository-changes)
- [Data and persistence](#data-and-persistence)
- [Testing and verification](#testing-and-verification)
- [Performance and stress evidence](#performance-and-stress-evidence)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)
- [Documentation map](#documentation-map)
- [Implementation and license](#implementation-and-license)

## Why Tandem

Many agent demos simulate a team by sending the same request with four
different system prompts. Tandem takes a more inspectable approach:

- **Real execution boundaries:** Team and DAG specialist steps run in separate
  Node child processes. The UI can show process IDs and lifecycle events, not
  just made-up agent labels.
- **Data-defined workflows:** A DAG run carries a bounded `taskGraph` with
  nodes, dependencies, roles, retry policy, and concurrency. The graph is
  validated, persisted, and streamed to the browser.
- **Durable runtime state:** Local mode persists workflows, task attempts,
  leases, checkpoints, and ordered events in SQLite. Distributed mode moves the
  same workflow authority to PostgreSQL so two API replicas can share it.
- **Separate worker security boundary:** Remote workers claim fenced work and
  execute through Docker or Podman with no network, a read-only root
  filesystem, dropped capabilities, non-root execution, and resource limits. In
  distributed mode, only the broker receives the Docker socket.
- **Approval-based repository changes:** Repository edits become reviewable
  proposals. Applying a proposal checks its baseline and requires explicit
  owner approval.
- **Provider portability:** Use Ollama, OpenAI, or another OpenAI-compatible
  endpoint without changing the application UI or agent runtime.
- **Local-first operation:** The default application needs Node, a model
  endpoint, and one SQLite file. PostgreSQL, Redis, and a message broker are not
  required for local mode.

## Capabilities and Boundaries

| Capability            | Implemented in Tandem                                                                           | Honest boundary                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Browser workspace     | Chat, projects, knowledge, agents, workflows, workers, settings, command palette                | Desktop-first operational UI with a responsive mobile layout                   |
| Solo mode             | One focused coding agent                                                                        | Still depends on the configured model provider                                 |
| Team mode             | Researcher, coder, reviewer, and synthesizer handoffs in isolated child processes               | Fixed sequential team, not an unrestricted self-organizing swarm               |
| DAG mode              | Autonomous planning or a caller-supplied bounded DAG, with validated parallel execution         | No unrestricted replanning after a run starts                                  |
| Durable tasks         | SQLite or PostgreSQL queues with fenced attempts, retries, dead letters, and a durable model-effect outbox | External exactly-once behavior requires the provider to honor idempotency keys |
| Checkpoint and replay | Durable workflow snapshots and ordered event replay                                             | State replay, not deterministic provider-token replay                          |
| Distributed workers   | Two API replicas and three workers coordinate through PostgreSQL and fenced task attempts       | Single-host Compose profile; not a multi-host scheduler                        |
| Repository authority  | One service owns repository and journal volumes, baseline checks, and serialized writes         | One logical writer limits write throughput                                      |
| Container sandbox     | Broker-mediated Docker runner with digest allowlist, cleanup receipt, and fail-closed startup  | Hardened container boundary, not a formally audited microVM; Podman unverified  |
| Repository tools      | Bounded reads, tree/list operations, search, proposals, approval, apply, audit history          | No unrestricted generated-code terminal                                        |
| Knowledge             | Hybrid lexical plus embedding retrieval with local/remote embedding providers                   | Local feature hashing is approximate; no large-corpus relevance benchmark      |
| Attachments           | Bounded text, PDF, DOCX, XLSX, PPTX, ZIP, and image parsing                                    | OCR, audio, video, and arbitrary binary formats remain unsupported              |
| Identity              | Sessions, CSRF protection, owner/viewer roles, MFA, reauthentication, rate limits, audit events | Single-workspace-oriented tenancy; see the identity boundaries document        |
| Observability         | Metrics, structured logs, health endpoints, SSE lifecycle tracking, service health checks       | Process-local metrics unless external collection is added                      |

## Screenshots

| Agent topology and dependencies                              | Real specialist process activity                                             |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| ![DAG topology in Tandem](./tandem-execution-graph-1440.png) | ![Process-backed agent runtime in Tandem](./tandem-process-runtime-1440.png) |

| Repository proposals and history                                         | Mobile workspace                                   |
| ------------------------------------------------------------------------ | -------------------------------------------------- |
| ![Repository proposal history in Tandem](./tandem-code-history-1440.png) | ![Tandem mobile workspace](./tandem-final-390.png) |

[Open the complete 22-view annotated product page guide](./PROJECT_DOCUMENTATION/PAGE-GUIDE/README.md)
for numbered diagrams of every primary page, settings tab, and meaningful
workspace dialog.

## Quick Start

### Prerequisites

- **Node.js 24 or newer**
- **npm** with the repository lockfile
- A live model provider, or demo mode for a UI-only walkthrough
- Docker Desktop with Compose for the default `all` and `distributed` startup
  modes; optional for `local`
- Optional: Podman for a remote sandbox worker
- Optional: Microsoft Edge for the Windows browser E2E test

Verify the runtime first:

```powershell
node --version
npm.cmd --version
```

`node:sqlite` and `process.loadEnvFile()` are required, which is why Node 24 is
the minimum supported version.

### One-click startup: existing local resources only

From PowerShell at the repository root, run:

```powershell
.\start-tandem.cmd
```

The launcher checks the local environment first and starts only resources that
already exist on this machine. It never runs `npm install`, `npm ci`,
`docker build`, `docker pull`, or `ollama pull`, and it never creates, edits, or
deletes `.env`, models, images, containers, or volumes.

| Command                                      | What it checks and starts                                                       |
| -------------------------------------------- | ------------------------------------------------------------------------------- |
| `.\start-tandem.cmd`                         | Native API, Vite workspace, Ollama when needed, and the Docker Compose stack    |
| `.\start-tandem.cmd --mode=local`            | Native API, Vite workspace, and the configured local model provider only       |
| `.\start-tandem.cmd --mode=distributed`      | Docker Compose stack only                                                      |
| `.\start-tandem.cmd --mode=check`            | Full preflight for `all`; starts nothing                                        |
| `.\start-tandem.cmd --mode=local --check`    | Preflight for the native local environment only                                 |
| `.\start-tandem.cmd --mode=distributed --check` | Preflight for Docker, Compose, images, and the distributed port             |

`npm.cmd run start:all` is the equivalent npm entry point. A normal preflight
checks Node 24 and `node:sqlite`, installed packages, `.env`, native and
distributed ports, the configured provider, local Ollama manifests and every
referenced model blob, Docker CLI/engine/Compose, the Compose service
configuration, and every required local image. A healthy Tandem API or Vite
workspace that is already listening is reused instead of started twice.

If anything is missing, the launcher prints the failed check and a manual
command, then exits without starting any service. For a one-time manual
bootstrap, run only the commands that apply to your machine:

```powershell
# 1. Install Node.js 24+ manually, reopen PowerShell, and verify it.
node --version
npm.cmd --version

# 2. Install the locked npm dependencies once.
npm.cmd ci

# 3. Create .env once if it is missing, then review it.
if (-not (Test-Path -LiteralPath ".env")) {
  Copy-Item -LiteralPath ".env.example" -Destination ".env"
}

# 4. Install Ollama manually, then download the configured model once.
ollama pull qwen2.5-coder:3b

# 5. Install and start Docker Desktop manually. Prepare local images once.
docker build -f Dockerfile.distributed -t tandem-distributed-runtime:local .
docker build -f Dockerfile.specialist -t tandem-specialist:local .
docker pull pgvector/pgvector:pg16
docker pull node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
```

The pinned Node image is the sandbox allowlist image used by Compose. If the
configured Ollama models live outside the default directory, set
`OLLAMA_MODELS` so the launcher can verify the same local model store.

When the launcher starts the native services, keep that window open. Press
`Ctrl+C` to stop the native API, Vite, and any provider process that this
invocation started. Docker Desktop and Compose containers are left running;
stop them with `docker compose stop`, which preserves named volumes. If a
provider is already running and no native service needed starting, the
launcher reports the detached background service and exits successfully.

### Run the UI in demo mode

From the repository root:

```powershell
npm.cmd ci
Copy-Item .env.example .env
```

Edit `.env` and set:

```dotenv
TANDEM_MODEL_PROVIDER=demo
```

Start the development servers:

```powershell
npm.cmd run dev
```

Open:

- Web UI: <http://127.0.0.1:5173>
- API: <http://127.0.0.1:8787>
- OpenAPI document: <http://127.0.0.1:8787/api/openapi.json>

Vite serves the frontend on port `5173` and proxies `/api` requests to the API
on `8787`.

Demo mode exercises the UI and deterministic runtime. It does **not** perform
real specialist inference and cannot resume a failed model-backed DAG step.
Configure a live provider when you need actual coding, repository, or workflow
execution.

### Shell equivalents

The commands above use PowerShell. On macOS or Linux, use `npm ci` and
`cp .env.example .env` in place of `npm.cmd ci` and `Copy-Item`.

## Distributed Compose

The optional distributed profile runs on one host and requires Docker Desktop
or another Docker engine with Compose:

```powershell
docker compose up -d --build
docker compose ps
```

The distributed API publishes its readiness endpoint at
<http://127.0.0.1:18787/readyz>; it is not the workspace UI. Open the Vite
workspace at <http://127.0.0.1:5173> during development, or the built
application at <http://127.0.0.1:8787> after `npm.cmd run build`.

Check the distributed readiness response:

```powershell
Invoke-RestMethod http://127.0.0.1:18787/readyz | ConvertTo-Json -Depth 6
```

The stack contains:

- one PostgreSQL authority;
- a one-shot bootstrap service;
- `api-a` and `api-b`;
- `worker-a`, `worker-b`, and `worker-c`;
- one repository authority;
- one sandbox broker.

Run the end-to-end smoke test:

```powershell
npm.cmd run smoke:distributed
```

The smoke creates a fanout DAG, checks REST and SSE ordering, verifies
incremental replay, runs a real digest-pinned sandbox, cancels a running task,
and checks dead-letter persistence. It uses the deterministic demo provider by
default:

```dotenv
TANDEM_DISTRIBUTED_MODEL_PROVIDER=demo
```

The separate live-provider smoke exercises model tasks through an API gateway,
the durable effect outbox, and independent workers:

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

For Ollama running on the Docker host, the container cannot reach it through
`127.0.0.1`; use an address such as `host.docker.internal:11434`.

The scope check verifies that only `api-a` and `api-b` receive
`TANDEM_MODEL_API_KEY`. Workers use the authenticated model gateway and never
hold the provider credential directly.

Compose includes development tokens so the local stack starts without extra
setup. Replace `TANDEM_DISTRIBUTED_PUBLIC_TOKEN`,
`TANDEM_DISTRIBUTED_INTERNAL_TOKEN`, all three worker tokens, and
`TANDEM_POSTGRES_PASSWORD` before exposing the API beyond the local machine.
The complete variable set is in [.env.example](./.env.example).

Stop the services without deleting PostgreSQL or repository volumes:

```powershell
docker compose down
```

This profile is single-host coordination, not multi-host high availability.
See
[33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md)
for the service boundaries and verified evidence.

## Environment Setup

The API loads `.env` from the repository root. Restart the server after changing
provider settings.

### Ollama

The example environment is configured for a local Ollama model:

```dotenv
TANDEM_MODEL_PROVIDER=ollama
TANDEM_MODEL=qwen2.5-coder:3b
TANDEM_MODEL_BASE_URL=http://127.0.0.1:11434/v1
```

Prepare and run Ollama:

```powershell
ollama pull qwen2.5-coder:3b
ollama serve
```

If Ollama is already running as a desktop service, the final command may not be
necessary. Then start Tandem with `npm.cmd run dev`.

### OpenAI

```dotenv
TANDEM_MODEL_PROVIDER=openai
TANDEM_MODEL=gpt-4.1-mini
TANDEM_MODEL_BASE_URL=https://api.openai.com/v1
TANDEM_MODEL_API_KEY=your-api-key
```

Do not commit `.env` or API keys.

### Another OpenAI-compatible endpoint

```dotenv
TANDEM_MODEL_PROVIDER=compatible
TANDEM_MODEL=your-model
TANDEM_MODEL_BASE_URL=http://127.0.0.1:9000/v1
TANDEM_MODEL_API_KEY=your-key-if-required
```

The endpoint must expose an OpenAI-compatible chat-completions API. For
embedding-backed knowledge search, configure the separate
`TANDEM_EMBEDDING_*` variables described in
[.env.example](./.env.example).

If `TANDEM_MODEL_PROVIDER` is absent, the provider bridge falls back to OpenAI
when `OPENAI_API_KEY` exists; otherwise it uses demo mode. Explicit configuration
is easier to audit.

### Heterogeneous model routing

The four specialists may use different model names on the same configured
provider endpoint:

```dotenv
TANDEM_RESEARCHER_MODEL=qwen2.5-coder:3b
TANDEM_CODER_MODEL=qwen2.5-coder:7b
TANDEM_REVIEWER_MODEL=qwen2.5-coder:7b
TANDEM_SYNTHESIZER_MODEL=qwen2.5-coder:3b
```

These variables select model names. They do not select separate credentials or
independent provider endpoints.

### Production-like local run

```powershell
npm.cmd run build
npm.cmd start
```

Open <http://127.0.0.1:8787>. The production API serves the built files from
`dist/`. Rebuild after frontend changes; `npm.cmd start` does not build them for
you.

## First Workspace

1. Open the development or production URL.
2. Select **Register**.
3. Enter a display name, email, and password.
4. Submit the form. The first registered user owns the starter workspace.

Registration validation:

- Display name: 2 to 80 characters
- Email: valid address, no longer than 254 characters
- Password: 12 to 128 characters

Sessions use an HTTP-only session cookie. Mutating requests also require the
non-HTTP-only `tandem_csrf` cookie value in the `X-CSRF-Token` header. The
browser client handles this automatically.

After registration, create a conversation, choose a context and run mode, write
a request, and select **Send** or press `Ctrl/Cmd+Enter`.

## Usage

### Context modes

- **Workspace** includes repository and project context in the request.
- **Knowledge** includes retrieved knowledge items in the request.

The composer exposes the current context and run mode before you send.

### Chat attachments

The UI accepts up to 6 files per message and 4 MiB per file. The server accepts
up to 12 attachment records in a chat request.

Accepted UI types:

```text
images, PDF, TXT, Markdown, CSV, JSON, TypeScript, TSX, JavaScript, JSX
```

Attachment handling is intentionally bounded:

- Images are sent to the model only when the configured model accepts image
  input and `TANDEM_MODEL_VISION=1`, or the model-name heuristic recognizes
  vision support.
- Non-image attachment names are included in the request, but arbitrary chat
  attachments are not universally parsed.
- PDF files are not OCRed or text-extracted by the chat path.
- Audio, video, spreadsheets, presentations, archives, and general office
  documents are not parsed.

For searchable text content, use the Knowledge view instead of attaching a file
to chat.

### Repository proposals

The coder can inspect repository files through bounded tools and prepare a
repository proposal. A proposal is not an immediate write:

1. Review the proposed files and baseline.
2. Approve the proposal.
3. Apply it explicitly.
4. The apply step checks that the repository baseline has not changed.

Viewer users can inspect proposals but cannot edit, approve, or apply them.
Proposal creation, approval, rejection, expiry, apply, and failure are recorded
as audit events.

## Agent Modes and Execution

### Solo

One focused agent handles the request. Repository tools remain available, but
there is no specialist handoff.

### Team

Team mode runs four roles in sequence:

```text
researcher -> coder -> reviewer -> synthesizer
```

Each specialist runs in a separate Node child process with an isolated request
boundary. This is real process separation, but it is **not** a container
boundary.

### DAG

DAG mode has two entry paths. A caller may supply a validated `taskGraph`, or it
may request DAG mode without a graph and let the autonomous planner produce a
strict, bounded topology. Ready nodes run concurrently up to the graph's
`maxConcurrency`, while dependency rules prevent out-of-order work.

`createDefaultTaskGraph()` defines a five-node reviewable graph used by the
frontend contracts and available as an explicit graph payload:

```text
              +--> architecture --+
scope --------|                    +--> review --> synthesize
              +--> risk ----------+
```

The reviewable graph has five nodes, depth 4, and `maxConcurrency: 3`.
`architecture` and `risk` become eligible after `scope`; `review` waits for
both; `synthesize` waits for `review`.

The composer's DAG button intentionally sends no fixed graph. It requests
`agentMode: "dag"`, and the server planner creates a live 2-8 node graph. If the
planner is unavailable, invalid, timed out, or cancelled, the runtime uses a
deterministic four-node researcher/coder/reviewer/synthesizer fallback. The
browser E2E therefore verifies four tasks for the current fallback path, while
the explicit reviewable graph remains covered by frontend and HTTP contracts.

The runtime exposes ordered SSE events including `workflow_event`, `task`,
`agent`, `token`, `tool_start`, `tool_end`, `error`, and `done`. DAG workflows
also have durable HTTP inspection, event replay, resume, and cancel endpoints.

The DAG path is selected when a request contains `options.taskGraph`. A minimal
request body has this shape:

```json
{
  "message": "Add request validation and tests.",
  "options": {
    "agentMode": "dag",
    "contextMode": "workspace",
    "taskGraph": {
      "name": "Reviewable delivery",
      "maxConcurrency": 2,
      "nodes": [
        {
          "key": "scope",
          "role": "researcher",
          "title": "Scope the change",
          "dependsOn": []
        },
        {
          "key": "implement",
          "role": "coder",
          "title": "Prepare the implementation proposal",
          "dependsOn": ["scope"]
        },
        {
          "key": "review",
          "role": "reviewer",
          "title": "Review correctness and regressions",
          "dependsOn": ["implement"]
        },
        {
          "key": "synthesize",
          "role": "synthesizer",
          "title": "Summarize the verified result",
          "dependsOn": ["review"]
        }
      ]
    }
  }
}
```

Programmatic callers must also send the session cookie, CSRF header, and the
currently selected workspace header where applicable. The checked OpenAPI
document is the authoritative route and schema reference.

## Architecture

The default local path is:

```text
React workspace
    |
    | authenticated HTTP + server-sent events
    v
Express API
    |
    +-- sessions, CSRF, roles, rate limits, audit, usage
    +-- SQLite schema 11 and inline DAG scheduling
    +-- model-provider bridge and role-based model routing
    +-- repository tools and approval-based proposals
    +-- knowledge ingestion and hybrid retrieval
    |
    +-- local child-process specialists
    |
    +-- authenticated remote worker protocol
             |
             v
        Docker sandbox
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
  sole repository writer     sole Docker socket
```

The API replicas own public routes, provider credentials, worker control, and
SSE fan-out. Workers own claimed attempts. The repository authority serializes
all repository writes, and the sandbox broker is the only service with Docker
runtime access.

### Project layout

| Path                                  | Responsibility                                                       |
| ------------------------------------- | -------------------------------------------------------------------- |
| `src/`                                | React workspace, composer, agent panel, workflow views, worker views |
| `server/index.mjs`                    | Node HTTP entry point, environment loading, startup, shutdown        |
| `server/app.mjs`                      | Express routes, authentication middleware, SSE chat, operator APIs   |
| `server/multi-agent-orchestrator.mjs` | Team and DAG orchestration and child-process specialists             |
| `server/agent-worker.mjs`             | Process-isolated specialist entry point                              |
| `server/task-graph.mjs`               | Graph normalization, readiness, and validation helpers               |
| `server/task-runtime.mjs`             | Durable claims, leases, retries, recovery, and execution             |
| `server/database.mjs`                 | SQLite schema migrations and workspace persistence                   |
| `server/distributed/`                 | PostgreSQL store, event hub, worker loop, and internal services      |
| `server/distributed/sandbox-broker.mjs` | Narrow Docker control plane and cleanup evidence                  |
| `server/distributed/repository-authority.mjs` | Sole repository writer and baseline-conflict boundary       |
| `server/worker-api.mjs`               | Remote worker protocol                                               |
| `scripts/remote-worker.mjs`           | Claim, heartbeat, sandbox execution, and completion                  |
| `scripts/smoke-distributed.mjs`       | REST, SSE, sandbox, replay, cancellation, and dead-letter smoke      |
| `server/sandbox.mjs`                  | Fail-closed Docker/Podman command construction and lifecycle         |
| `server/provider.mjs`                 | Ollama/OpenAI-compatible provider bridge                             |
| `server/repository.mjs`               | Repository reads, search, proposal, approval, and apply logic        |
| `server/semantic-search.mjs`          | Embedding providers and hybrid retrieval                             |
| `compose.yaml`                        | Two-API, three-worker, PostgreSQL distributed topology               |
| `scripts/`                            | Browser E2E, visual QA, remote worker, and stress experiments        |
| `PROJECT_DOCUMENTATION/`              | Architecture, operation, learning, and boundary documents            |

The API server owns workspace identity, provider credentials, durable state,
SSE delivery, and operator APIs. Remote workers receive task data and lease
tokens, not model-provider credentials.

## Configuration

The selected defaults below describe the current repository. The complete,
annotated environment template is [.env.example](./.env.example), and effective
limits are catalogued in
[07-PARAMETERS-AND-DEFAULTS.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/07-PARAMETERS-AND-DEFAULTS.md).

### Core and persistence

| Variable                          | Default              | Purpose                                    |
| --------------------------------- | -------------------- | ------------------------------------------ |
| `HOST`                            | `127.0.0.1`          | API bind address                           |
| `PORT`                            | `8787`               | API and production web port                |
| `TANDEM_DATA_DIR`                 | `<repo>/server/data` | SQLite, repositories, and transaction data |
| `TANDEM_LOG_REQUESTS`             | `0`                  | Request logging toggle                     |
| `TANDEM_SHUTDOWN_TIMEOUT_MS`      | `10000`              | Graceful shutdown drain                    |
| `TANDEM_HOUSEKEEPING_INTERVAL_MS` | `3600000`            | Cleanup and retention interval             |

### Distributed Compose and worker runtime

| Variable                                | Compose/default                                      | Purpose                                      |
| --------------------------------------- | ---------------------------------------------------- | -------------------------------------------- |
| `TANDEM_POSTGRES_IMAGE`                 | `pgvector/pgvector:pg16`                             | PostgreSQL image                             |
| `TANDEM_POSTGRES_PASSWORD`              | local placeholder                                    | PostgreSQL password                          |
| `TANDEM_STORE`                          | `sqlite` locally, `postgres` in Compose              | Selects one state authority                  |
| `TANDEM_PG_MIGRATION_URL`               | bootstrap-only migration URL                         | Schema migration and runtime-role provisioning |
| `TANDEM_PG_RUNTIME_URL`                 | restricted runtime URL in runtime services           | Application database access                  |
| `TANDEM_PG_RUNTIME_ROLE`                | `tandem_runtime`                                     | Restricted runtime role name                 |
| `TANDEM_PG_RUNTIME_PASSWORD`            | development placeholder                              | Restricted runtime role password             |
| `TANDEM_DISTRIBUTED_MODEL_PROVIDER`     | `demo`                                               | Provider used by Compose API replicas        |
| `TANDEM_DISTRIBUTED_HOST_PORT`          | `18787`                                              | Published API host port                      |
| `TANDEM_DISTRIBUTED_WORKSPACE_ID`       | `ws-distributed-demo`                                | Default distributed workspace                |
| `TANDEM_BOOTSTRAP_WORKSPACE_ID`         | `ws-distributed-demo`                                | Fixture workspace ID                         |
| `TANDEM_BOOTSTRAP_WORKSPACE_NAME`       | `Distributed Agent Workspace`                        | Fixture workspace name                       |
| `TANDEM_BOOTSTRAP_REPOSITORY_KEY`       | `distributed-agent-workspace`                        | Fixture repository key                       |
| `TANDEM_DISTRIBUTED_PUBLIC_TOKEN`       | development placeholder                              | Public API bearer token                      |
| `TANDEM_DISTRIBUTED_INTERNAL_TOKEN`     | development placeholder                              | Repository/broker internal authentication    |
| `TANDEM_DISTRIBUTED_WORKER_A_TOKEN`     | development placeholder                              | Worker A bearer token                        |
| `TANDEM_DISTRIBUTED_WORKER_B_TOKEN`     | development placeholder                              | Worker B bearer token                        |
| `TANDEM_DISTRIBUTED_WORKER_C_TOKEN`     | development placeholder                              | Worker C bearer token                        |
| `TANDEM_WORKER_INSTANCE_ID`             | per service                                          | Worker metrics and claim identity            |
| `TANDEM_DISTRIBUTED_WORKER_TOKEN`       | per service                                          | Worker control-plane bearer token            |
| `TANDEM_WORKER_CONTROL_URL`             | API service URL                                      | Worker API base URL                          |
| `TANDEM_REPOSITORY_URL`                 | `http://repository-authority:8790`                   | Repository authority endpoint                |
| `TANDEM_SANDBOX_BROKER_URL`             | `http://sandbox-broker:8791`                         | Sandbox broker endpoint                      |
| `TANDEM_WORKER_CAPACITY`                | `2`                                                  | Concurrent attempts per Compose worker       |
| `TANDEM_WORKER_ROLES`                   | all four specialist roles                            | Eligible task roles                          |
| `TANDEM_WORKER_LEASE_SECONDS`           | `30`                                                 | Attempt lease duration                       |
| `TANDEM_WORKER_HEARTBEAT_INTERVAL_MS`   | `5000`                                               | Lease renewal interval                       |
| `TANDEM_WORKER_SHUTDOWN_TIMEOUT_MS`     | `15000`                                              | Graceful worker drain limit                  |
| `TANDEM_EVENT_HUB_POLL_INTERVAL_MS`     | `150`                                                | Shared event tail interval                   |
| `TANDEM_EVENT_HUB_BATCH_SIZE`           | `500`                                                | Event tail batch size                        |
| `TANDEM_DISTRIBUTED_MAX_STREAMS`        | `1000`                                               | Per-replica distributed SSE ceiling           |
| `TANDEM_SANDBOX_ALLOWED_IMAGES`         | pinned `node@sha256:...`                             | Exact broker image allowlist                 |
| `TANDEM_SANDBOX_VOLUME_NAME`            | `tandem-sandbox-work`                                | Disposable broker work volume                |
| `TANDEM_SANDBOX_WORK`                   | `/var/lib/tandem/sandbox-work`                       | Broker work root                             |
| `TANDEM_SANDBOX_SNAPSHOTS`              | `/var/lib/tandem/sandbox-snapshots`                  | Broker input snapshot root                   |

The Compose defaults are for local development. Use unique random tokens and
secrets outside an isolated workstation. `TANDEM_STORE=postgres` never falls
back to SQLite when the database is unavailable.

### Model provider

| Variable                   | Default or example          | Purpose                                     |
| -------------------------- | --------------------------- | ------------------------------------------- |
| `TANDEM_MODEL_PROVIDER`    | `ollama` in `.env.example`  | `ollama`, `openai`, `compatible`, or `demo` |
| `TANDEM_MODEL`             | `qwen2.5-coder:3b`          | Default model name                          |
| `TANDEM_MODEL_BASE_URL`    | `http://127.0.0.1:11434/v1` | OpenAI-compatible base URL                  |
| `TANDEM_MODEL_API_KEY`     | empty                       | Provider credential                         |
| `TANDEM_MODEL_TIMEOUT_MS`  | `120000`                    | Provider request timeout                    |
| `TANDEM_MODEL_VISION`      | `0`                         | Enable image inputs for a compatible model  |
| `TANDEM_RESEARCHER_MODEL`  | inherits `TANDEM_MODEL`     | Researcher model override                   |
| `TANDEM_CODER_MODEL`       | inherits `TANDEM_MODEL`     | Coder model override                        |
| `TANDEM_REVIEWER_MODEL`    | inherits `TANDEM_MODEL`     | Reviewer model override                     |
| `TANDEM_SYNTHESIZER_MODEL` | inherits `TANDEM_MODEL`     | Synthesizer model override                  |

### Agent graph and admission

| Variable                               | Default   | Purpose                           |
| -------------------------------------- | --------- | --------------------------------- |
| `TANDEM_TASK_GRAPH_MAX_NODES`          | `32`      | Maximum graph nodes               |
| `TANDEM_TASK_GRAPH_MAX_DEPTH`          | `12`      | Maximum dependency depth          |
| `TANDEM_TASK_GRAPH_MAX_DEPENDENCIES`   | `12`      | Dependencies per node             |
| `TANDEM_TASK_GRAPH_MAX_CONCURRENCY`    | `8`       | Environment concurrency ceiling   |
| `TANDEM_TASK_GRAPH_MAX_ATTEMPTS`       | `5`       | Attempt ceiling                   |
| `TANDEM_TASK_GRAPH_MAX_RETRY_DELAY_MS` | `60000`   | Retry-delay ceiling               |
| `TANDEM_ADMISSION_CHAT_CAPACITY`       | `64`      | Durable chat-stream admission     |
| `TANDEM_ADMISSION_WORKFLOW_CAPACITY`   | `16`      | Durable workflow-stream admission |
| `TANDEM_SSE_MAX_BUFFERED_BYTES`        | `1048576` | Slow-client buffer limit          |

### Knowledge and repository

| Variable                      | Default    | Purpose                      |
| ----------------------------- | ---------- | ---------------------------- |
| `TANDEM_EMBEDDING_PROVIDER`   | `auto`     | `local`, `remote`, or `auto` |
| `TANDEM_EMBEDDING_BASE_URL`   | empty      | Remote embedding endpoint    |
| `TANDEM_EMBEDDING_MODEL`      | empty      | Remote embedding model       |
| `TANDEM_EMBEDDING_DIMENSIONS` | `192`      | Local embedding dimensions   |
| `TANDEM_EMBEDDING_TIMEOUT_MS` | `10000`    | Remote embedding timeout     |
| `TANDEM_REPOSITORY_MAX_FILES` | `1000`     | Indexed repository files     |
| `TANDEM_REPOSITORY_MAX_BYTES` | `52428800` | Indexed repository bytes     |

### Security and retention

| Variable                          | Default             | Purpose                         |
| --------------------------------- | ------------------- | ------------------------------- |
| `TANDEM_SESSION_HOURS`            | `168`               | Session lifetime                |
| `TANDEM_COOKIE_SECURE`            | deployment-specific | Secure cookie flag behind HTTPS |
| `TANDEM_ALLOWED_ORIGINS`          | empty               | Allowed browser origins         |
| `TANDEM_ADMIN_EMAILS`             | empty               | Metrics/admin access            |
| `TANDEM_OPERATOR_EMAILS`          | empty               | Metrics/operator access         |
| `TANDEM_WORKFLOW_RETENTION_DAYS`  | `90`                | Workflow history retention      |
| `TANDEM_AGENT_RETENTION_DAYS`     | `90`                | Agent run retention             |
| `TANDEM_KNOWLEDGE_RETENTION_DAYS` | `30`                | Knowledge retention             |
| `TANDEM_AUDIT_RETENTION_DAYS`     | `365`               | Audit retention                 |

Read
[07-PARAMETERS-AND-DEFAULTS.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/07-PARAMETERS-AND-DEFAULTS.md)
before raising graph concurrency or retry limits. Validation ceilings,
environment ceilings, and SQLite/PostgreSQL persistence clamps are separate
layers.

## Remote Workers and Sandboxing

Local specialists are child processes. A remote worker provides a stronger
runtime boundary by executing tasks inside Docker or Podman.

Worker requirements:

- Docker or Podman is installed and running.
- The sandbox image already exists locally. The runner uses `--pull=never`.
- The worker has a repository path and an explicit executor command.
- The worker is registered by the workspace owner.
- The worker receives a one-time bearer token.

Example worker configuration:

```dotenv
TANDEM_WORKER_URL=http://127.0.0.1:8787/api/worker
TANDEM_WORKER_TOKEN=one-time-registration-token
TANDEM_WORKER_ROLES=researcher,coder,reviewer,synthesizer
TANDEM_WORKER_CONCURRENCY=1
TANDEM_WORKER_EXECUTOR=node
TANDEM_WORKER_EXECUTOR_ARGS_JSON=["executor.mjs"]
TANDEM_WORKER_REPOSITORY=C:\absolute\path\to\repository
TANDEM_SANDBOX_RUNTIME=auto
TANDEM_SANDBOX_IMAGE=node:22-bookworm-slim
```

Start the worker:

```powershell
npm.cmd run worker
```

The worker refuses to run unless its registration reports a container sandbox.
There is no host-execution fallback.

Fixed sandbox controls include:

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

The UI can inspect and disable workers and revoke worker signing keys. Worker
registration itself is an owner-only API operation.

Worker attestation is software-signed nonce verification. It is not TPM-backed
or hardware-rooted remote attestation. Real container and named-volume
lifecycle tests pass locally with Docker 29.3.1 and rootless Podman
5.8.10/5.8.11. Hosted Podman execution remains unverified.

The standalone remote-worker registration flow above is the local SQLite
application path. The distributed Compose profile uses `worker-a`,
`worker-b`, and `worker-c` with bootstrap-created tokens. Those workers claim
tasks from PostgreSQL-backed API replicas, send repository changes to the
repository authority, and ask the sandbox broker to run containers. They do not
receive provider credentials or the Docker socket.

See
[03-DISTRIBUTED-WORKERS.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/03-DISTRIBUTED-WORKERS.md),
[06-SANDBOX-THREAT-MODEL.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/06-SANDBOX-THREAT-MODEL.md),
and
[26-SANDBOX-BOUNDARIES.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/26-SANDBOX-BOUNDARIES.md)
for the complete protocol and threat model.

## API and Observability

The checked OpenAPI document is available while the API is running at
<http://127.0.0.1:8787/api/openapi.json> and is generated from
`server/openapi.mjs`.

Useful endpoints:

| Method | Path                              | Purpose                             |
| ------ | --------------------------------- | ----------------------------------- |
| `GET`  | `/api/health/live`                | Process liveness                    |
| `GET`  | `/api/health/ready`               | Database and schema readiness       |
| `POST` | `/api/chat`                       | Authenticated chat and SSE stream   |
| `GET`  | `/api/agent-workflows`            | List durable workflows              |
| `GET`  | `/api/agent-workflows/:id`        | Inspect workflow and tasks          |
| `GET`  | `/api/agent-workflows/:id/events` | Incremental event replay            |
| `POST` | `/api/agent-workflows/:id/resume` | Resume a durable workflow           |
| `POST` | `/api/agent-workflows/:id/cancel` | Cancel a workflow                   |
| `POST` | `/api/workers/register`           | Register an owner-controlled worker |
| `GET`  | `/api/workers`                    | Inspect workers                     |
| `GET`  | `/api/knowledge/search`           | Hybrid knowledge search             |
| `GET`  | `/api/metrics`                    | Operator metrics scrape             |
| `POST` | `/api/repository/proposals`       | Prepare a repository proposal       |

Basic health check:

```powershell
curl.exe http://127.0.0.1:8787/api/health/live
curl.exe http://127.0.0.1:8787/api/health/ready
```

Important: readiness checks database availability and schema state. It reports
provider configuration metadata but does not perform a live model inference.
A ready API can still reject a chat if the model URL is unreachable, credentials
are invalid, or the selected model does not exist.

`/api/metrics` requires an authenticated email listed in
`TANDEM_ADMIN_EMAILS` or `TANDEM_OPERATOR_EMAILS`. Metrics are process-local
unless you add an external collector and aggregation layer.

## Knowledge, Attachments, and Repository Changes

### Knowledge ingestion

The Knowledge view accepts bounded text files and builds a searchable,
workspace-scoped index:

- Maximum text file: 1 MiB
- Target chunk size: 900 characters
- Chunk overlap: 120 characters
- Retrieval combines lexical matching with embedding similarity
- Embeddings may be local, remote, or automatic
- Remote embedding failures fall back to the local index and report the fallback

The local embedding path uses deterministic feature hashing. It is useful for
small local corpora, but no large-corpus relevance benchmark has been published
for this implementation.

### Chat attachments

Chat attachments and knowledge ingestion are separate paths:

| Boundary             | Chat attachments           | Knowledge ingestion                |
| -------------------- | -------------------------- | ---------------------------------- |
| UI count             | 6 files                    | Knowledge-specific controls        |
| Per-file limit       | 4 MiB                      | 1 MiB text                         |
| Server request count | 12 records                 | Bounded knowledge items            |
| Text extraction      | Not universal              | Supported text formats are chunked |
| Images               | Optional model vision path | Not a vision-indexing pipeline     |

Do not treat chat attachments as universal document intelligence. For structured
search over text, ingest the content into Knowledge first.

See
[29-MULTIMODAL-PARSER-BOUNDARIES.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/29-MULTIMODAL-PARSER-BOUNDARIES.md)
for exact formats and behavior.

## Data and Persistence

By default, durable data is stored under `server/data/`:

```text
server/data/
  tandem.sqlite
  repositories/
  transactions/
```

Set `TANDEM_DATA_DIR` to move all durable data elsewhere:

```dotenv
TANDEM_DATA_DIR=C:\tandem-data
```

SQLite stores workspace state, sessions, conversations, agent runs, workflows,
tasks, attempts, leases, events, knowledge, proposals, usage, and audit records.
The database uses WAL mode and transactional claims, but it remains a
single-host control plane.

For a consistent online backup, stop the server or copy these files as one set:

```text
tandem.sqlite
tandem.sqlite-wal
tandem.sqlite-shm
```

Do not copy only the main SQLite file while the API is writing.

In distributed mode, PostgreSQL schema 6 is the workflow authority. The
Compose stack also creates named volumes for PostgreSQL data, repository files,
repository transaction journals, sandbox snapshots, and disposable sandbox
work. Repository and sandbox volumes are separate on purpose: workers never
share the authoritative repository tree.

```powershell
docker volume ls
docker compose down
```

`docker compose down` leaves named volumes intact. Removing volumes is a
separate destructive operation and should be limited to disposable test data.
There is no automatic SQLite/PostgreSQL dual-write or reverse migration after
PostgreSQL accepts writes.

## Testing and Verification

### Standard commands

| Command                              | What it checks                                          |
| ------------------------------------ | ------------------------------------------------------- |
| `npm.cmd run typecheck`              | Server `checkJs` contracts and TypeScript projects      |
| `npm.cmd run typecheck:server`       | Server-only static type contracts                       |
| `npm.cmd run test`                   | Backend and frontend unit/integration suites            |
| `npm.cmd run test:backend`           | Backend unit, HTTP, workflow, and sandbox contracts     |
| `npm.cmd run test:web`               | Frontend component and view tests                       |
| `npm.cmd run test:postgres:embedded` | PostgreSQL store contracts against an isolated database |
| `npm.cmd run test:distributed`       | Distributed store, bootstrap, and effect-outbox contracts |
| `npm.cmd run test:e2e`               | Production build plus headless Microsoft Edge E2E       |
| `npm.cmd run build`                  | TypeScript build and Vite production bundle             |
| `npm.cmd run verify`                 | Lint, typecheck, all standard tests, build, and docs     |
| `npm.cmd run smoke:distributed`      | Live Compose HTTP, SSE, replay, sandbox, and recovery    |
| `npm.cmd run smoke:distributed:provider` | Protected live-provider DAG through distributed gateways |
| `npm.cmd run verify:compose-provider-scope` | Provider-key isolation across Compose services       |
| `npm.cmd run audit:docs`             | Markdown links inside `PROJECT_DOCUMENTATION`           |
| `npm.cmd run qa:visual`              | Visual QA capture workflow                              |

Run the main gate:

```powershell
npm.cmd run verify
```

Run browser E2E:

```powershell
npm.cmd run test:e2e
```

### Latest recorded repository results

These are verification snapshots, not guarantees for a different host. The
standard gate and browser path were rerun on 2026-12-18:

- Backend: 172 tests discovered; 163 passed; 9 environment-gated tests skipped.
- Frontend: 26 tests passed across 5 files.
- Build: 1,852 transformed modules and 32 chunks. The initial entry is 259.15
  kB (81.22 kB gzip), the shared chunk is 168.98 kB (51.44 kB gzip), and the
  lazy workspace chunk is 54.74 kB (16.29 kB gzip).
- PostgreSQL: 9 embedded-PostgreSQL contract tests passed, including the
  outbox crash-recovery contract.
- Distributed store/bootstrap/HTTP/configuration/effect: 32 tests discovered;
  27 passed and 5 PostgreSQL-gated contracts were covered by the separate
  embedded run.
- Sandbox containers: 11 focused tests passed with 0 skipped on Docker 29.3.1
  and rootless Podman 5.8.10/5.8.11, including real container, named-volume,
  and cancellation lifecycle coverage.
- Specialist containers: 5 focused tests passed with 0 skipped on both Docker
  29.3.1 and rootless Podman.
- Distributed Compose smoke: passed on schema 6 with 19 tasks, three workers,
  40 REST events, 40 SSE events, replay, real sandbox cleanup, cancellation,
  and a persisted dead letter.
- Browser E2E: passed in headless Microsoft Edge on 2026-12-18, including DAG
  persistence, reload, resume, replay, cancellation cleanup, worker
  management, and EPERM-free temporary-profile teardown.
- Recorded production dependency audit: 0 vulnerabilities.

The browser E2E covers registration, a production-frontend autonomous DAG chat,
four persisted child-process PIDs, ordered SSE events, conversation reload,
resume of a failed synthesizer, event replay, and cancellation with provider
cleanup and process reaping.

The real-container lifecycle tests are implemented but skipped by the standard
gate unless an image is supplied through `TANDEM_SANDBOX_TEST_IMAGE` or
`TANDEM_SPECIALIST_TEST_IMAGE`. Docker and rootless Podman have both been
exercised locally; the optional hosted Podman job has not.

`.github/workflows/ci.yml` configures locked-install verification, documentation
and dependency audits, a distributed Compose smoke job, optional Windows browser
and Ubuntu real-container jobs, and a protected live-provider job. GitHub
The mandatory hosted path is recorded in run `50219528262`: `Verify` and
`Distributed Compose Smoke` passed. The final audited source and hosted rerun
are recorded in
[37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md).
The optional browser, container, and live-provider jobs were not run in that
observation and are not claimed as hosted successes.

## Performance and Stress Evidence

The benchmark scripts are experiments, not service-level agreements. Do not run
them against a production data directory or an API serving real users.

| Command                          | Experiment                            |
| -------------------------------- | ------------------------------------- |
| `npm.cmd run bench:quick`        | Quick HTTP API load profile           |
| `npm.cmd run bench:sse:quick`    | Quick long-lived SSE capacity profile |
| `npm.cmd run bench:dag`          | DAG concurrency and process cleanup   |
| `npm.cmd run bench:scale`        | Scaled HTTP experiment                |
| `npm.cmd run bench:breaking`     | Breaking-point experiment             |
| `npm.cmd run bench:sse:frontier` | Single-process SSE frontier sweep     |

Recorded host-specific results:

- A stronger 2026-12-18 pass measured the team-mode memory breaker, DAG
  fan-out through 32 completed DAGs and 128 specialists, and cancellation or
  disconnect cleanup. These are bounded measurements, not QPS limits or
  capacity guarantees.
- A one-process Solo SSE sweep passed through 512 concurrent streams.
- The same experiment degraded at 768 streams.
- A 4,096-stream run completed only as a breaking-point experiment.
- Four process-isolated DAG workflows ran 16 overlapping specialist workers
  with health p99 at 45.8 ms and no surviving worker process afterward.
- An 8,192-stream run was skipped because available memory was below the chosen
  safety margin.

These numbers measure event-loop responsiveness, event interval behavior,
admission, and cleanup under synthetic load. For this product, long-lived SSE
responsiveness and cancellation behavior matter more than a simple
request-per-second number.

The latest environment and capacity evidence is in
[38-EXTERNAL-ENVIRONMENT-EVIDENCE.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md).
The earlier solo-stream methodology remains in
[13-STRESS-VALIDATION.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/13-STRESS-VALIDATION.md).

## Troubleshooting

| Symptom                                  | Check                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `node:sqlite` import fails               | Install Node.js 24+ and run the import smoke test from the Windows runbook                         |
| API starts in demo mode unexpectedly     | Set `TANDEM_MODEL_PROVIDER` explicitly and restart the API                                         |
| Ollama calls fail                        | Confirm `ollama serve`, the model name, and the `/v1` base URL                                     |
| API is ready but chat inference fails    | `/api/health/ready` does not call the model; inspect provider credentials, URL, and model name     |
| `EADDRINUSE`                             | Change `PORT` or stop the process using `8787`                                                     |
| Browser mutations return `403`           | Confirm session and `tandem_csrf` cookie presence; the browser client adds `X-CSRF-Token`          |
| Registration is rejected                 | Use a 2-80 character name and a 12-128 character password                                          |
| Demo resume returns `503`                | Resume requires a configured live model provider                                                   |
| DAG resume conflicts                     | Use the agent run ID belonging to the workflow and the correct event cursor                        |
| Worker refuses to start                  | Confirm container registration, Docker/Podman availability, and a local sandbox image              |
| Sandbox image is missing                 | Pre-pull or build the image; Tandem never pulls it implicitly                                      |
| SSE disconnects under load               | Review admission capacities, slow-client buffering, reverse-proxy timeouts, and client consumption |
| SQLite reports a busy or locked database | Keep one writer authority per data directory; do not share a non-WAL copy across hosts             |
| Production page is blank                 | Run `npm.cmd run build` before `npm.cmd start`                                                     |
| PDF attachment has no parsed text        | Chat attachments do not OCR PDFs; ingest supported text into Knowledge                             |

The detailed operational guide is
[10-OPERATIONS-AND-TROUBLESHOOTING.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/10-OPERATIONS-AND-TROUBLESHOOTING.md).
For Windows-specific setup, use
[12-WINDOWS-RUNBOOK.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/12-WINDOWS-RUNBOOK.md).

## Known Limitations

- The local SQLite mode is a single-host control plane. The distributed profile
  uses PostgreSQL for durable workflow coordination, but the current Compose
  deployment is still single-host and does not provide PostgreSQL failover or
  multi-host high availability.
- The repository authority and sandbox broker are deliberately single-instance
  trust boundaries. API replicas and workers can be restarted independently,
  but duplicating either trust boundary does not currently create HA.
- Workers do not hold provider credentials, the Docker socket, or authoritative
  repository write access. This narrows privilege but leaves the API gateways,
  repository authority, sandbox broker, Docker daemon, and host inside the
  trusted computing base.
- Accepted task completion is fenced once, but external model and tool effects
  are effectively once only when the external receiver enforces the stable
  `Idempotency-Key`; otherwise transport retries retain at-least-once behavior.
- The model-effect outbox persists successful provider results and replays them
  instead of repeating a completed call. Lease recovery and owner-token fencing
  prevent stale workers from committing a replacement result.
- Checkpoint and event replay restore durable state; they do not replay
  deterministic provider tokens.
- The standard Compose smoke uses the deterministic demo provider. The
  protected live-provider smoke is implemented and local-ready, but a successful
  hosted run still requires a configured GitHub environment secret and an
  observed workflow result.
- Worker attestation is software-signed, not TPM-backed or hardware-rooted.
- Container isolation is defense-in-depth, not a formally audited OS,
  container, or microVM boundary. Docker 29.3.1 was exercised locally; Podman
  and multi-host container scheduling remain untested.
- The broker and workers do not provide unrestricted tenant isolation across a
  hostile host. Tenant authorization is enforced in application contracts and
  tests, not by separate physical infrastructure.
- Chat attachment parsing and knowledge extraction are bounded. There is no
  universal document-intelligence pipeline.
- Embedding retrieval has relevance tests but no large-corpus benchmark.
- Browser E2E coverage is Microsoft Edge on Windows only. The optional hosted
  browser, container, and live-provider jobs have not been observed.
- Stress results are host-specific experiments, not capacity or availability
  guarantees.
- There is no unrestricted generated-code terminal, multi-host scheduler,
  distributed SQLite, or hardware-backed worker identity.

## Documentation Map

The current runtime source of truth is
[PROJECT_DOCUMENTATION/production-runtime-upgrade](./PROJECT_DOCUMENTATION/production-runtime-upgrade/README.md).

| Document                                                                                                                                      | Focus                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [00-BUILD-LOG.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/00-BUILD-LOG.md)                                                         | Build chronology and verification snapshot |
| [01-ARCHITECTURE-AND-FLOW.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/01-ARCHITECTURE-AND-FLOW.md)                                 | Components and request paths               |
| [02-DAG-AND-DYNAMIC-TOPOLOGY.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/02-DAG-AND-DYNAMIC-TOPOLOGY.md)                           | Graph model and scheduling                 |
| [03-DISTRIBUTED-WORKERS.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/03-DISTRIBUTED-WORKERS.md)                                     | Worker protocol                            |
| [04-LEASES-RETRIES-AND-RECOVERY.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/04-LEASES-RETRIES-AND-RECOVERY.md)                     | Task ownership and recovery                |
| [05-CHECKPOINTS-REPLAY-AND-RESUME.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/05-CHECKPOINTS-REPLAY-AND-RESUME.md)                 | Durable replay and resume                  |
| [06-SANDBOX-THREAT-MODEL.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/06-SANDBOX-THREAT-MODEL.md)                                   | Container boundary                         |
| [07-PARAMETERS-AND-DEFAULTS.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/07-PARAMETERS-AND-DEFAULTS.md)                             | Effective parameters and clamps            |
| [08-ALTERNATIVES-AND-TRADE-OFFS.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/08-ALTERNATIVES-AND-TRADE-OFFS.md)                     | Why the current architecture was selected  |
| [09-BUG-HISTORY.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/09-BUG-HISTORY.md)                                                     | Bugs found and fixes                       |
| [10-OPERATIONS-AND-TROUBLESHOOTING.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/10-OPERATIONS-AND-TROUBLESHOOTING.md)               | Operation and recovery                     |
| [11-LEARNING-GUIDE.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/11-LEARNING-GUIDE.md)                                               | Guided source study                        |
| [12-WINDOWS-RUNBOOK.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/12-WINDOWS-RUNBOOK.md)                                             | Windows setup and diagnostics              |
| [13-STRESS-VALIDATION.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/13-STRESS-VALIDATION.md)                                         | Stress profiles and results                |
| [14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md) | Frontend and sandbox verification          |
| [15-PRODUCTION-HARDENING-BACKLOG.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/15-PRODUCTION-HARDENING-BACKLOG.md)                   | Remaining production work                  |
| [16-METRICS-CONTRACT.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/16-METRICS-CONTRACT.md)                                           | Metrics names and semantics                |
| [17-BROWSER-E2E.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/17-BROWSER-E2E.md)                                                     | Browser E2E evidence                       |
| [18-SERVER-TYPE-CONTRACTS.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/18-SERVER-TYPE-CONTRACTS.md)                                 | Static server contracts                    |
| [19-CI-PIPELINE.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/19-CI-PIPELINE.md)                                                     | CI design                                  |
| [24-SEMANTIC-SEARCH.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/24-SEMANTIC-SEARCH.md)                                             | Knowledge retrieval                        |
| [25-RUNTIME-BOUNDARIES.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/25-RUNTIME-BOUNDARIES.md)                                       | Overall runtime limits                     |
| [29-MULTIMODAL-PARSER-BOUNDARIES.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/29-MULTIMODAL-PARSER-BOUNDARIES.md)                   | Attachment and parser limits               |
| [30-PRODUCTION-BACKLOG-IMPLEMENTATION.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/30-PRODUCTION-BACKLOG-IMPLEMENTATION.md)         | Production backlog delivery                |
| [31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/31-SINGLE-HOST-DISTRIBUTED-FEASIBILITY.md)     | Distributed-profile feasibility            |
| [32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md) | Distributed implementation plan |
| [33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md)       | Distributed runtime evidence and boundaries |
| [34-P0-PROVIDER-AND-EFFECT-CONTRACTS.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/34-P0-PROVIDER-AND-EFFECT-CONTRACTS.md)           | Provider smoke and durable effect outbox |
| [35-P1-PRODUCTION-HARDENING.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/35-P1-PRODUCTION-HARDENING.md)                           | P1 production hardening closeout          |
| [36-P2-PRODUCTION-HARDENING.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md)                           | P2 production hardening closeout          |
| [37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](./PROJECT_DOCUMENTATION/production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md) | Final audit, release decision, and limits |

## Implementation and License

Tandem is original integration work built with standard open-source libraries,
operating-system facilities, and AI assistance. It is not a copy of another
agent product's repository. The distinct parts are the workspace model, runtime
contracts, orchestration, durable state model, worker protocol, sandbox wrapper,
tests, and operating documentation assembled here.

The project uses Express, React, TypeScript, Vite, Zod, Node's built-in SQLite
API, Docker/Podman command-line interfaces, and OpenAI-compatible provider APIs.

No root `LICENSE` file is currently included. Do not assume permission to
redistribute this repository until the owner adds an explicit license.
