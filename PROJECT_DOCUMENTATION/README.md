# Tandem Agent Workspace

> **Historical documentation notice, 2026-12-08:** This page records the
> product stage before the durable production-runtime upgrade. The current
> source of truth is
> [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).
> Claims below about schema version `4`, `35/35` tests, sequential-only team
> execution, no durable worker platform, no leases or queue, no replay or
> resume, and no container sandbox describe the earlier design. The current
> local runtime uses SQLite schema version `11` and distributed PostgreSQL
> schema version `6`, parallel bounded DAG execution, authenticated remote
> workers, durable leases and retries, checkpoints and event replay, and a
> fail-closed remote container sandbox. The latest recorded regression run
> discovered 172 backend tests: 163 passed and 9 environment-gated tests were
> skipped. The frontend suite passed 26 tests in 5 files. The separately gated
> Docker and rootless Podman suites each passed 11 sandbox tests and 5
> specialist-container tests. See
> [production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md](production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md)
> for the current DAG, resume, replay, frontend, and sandbox evidence, and
> [production-runtime-upgrade/16-METRICS-CONTRACT.md](production-runtime-upgrade/16-METRICS-CONTRACT.md)
> for runtime metric semantics, bounds, authorization, and restart behavior.
> The P2 bundle, contract, lint, semantic-search, and hosted-boundary closeout
> is in
> [production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md](production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md).
> The final production audit, release decision, and remaining production
> boundaries are in
> [production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md).
> The latest external runtime, security, failure-recovery, and capacity evidence
> is separated by verification class in
> [production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md](production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md).
> Server boundary contracts and their honest compiler limits are in
> [production-runtime-upgrade/18-SERVER-TYPE-CONTRACTS.md](production-runtime-upgrade/18-SERVER-TYPE-CONTRACTS.md).
> The configured one-workflow CI pipeline and its unexecuted hosted-job
> boundary are in
> [production-runtime-upgrade/19-CI-PIPELINE.md](production-runtime-upgrade/19-CI-PIPELINE.md).
> The production build and browser path passed four real child-process,
> reload-persistence, resume, cancellation, and process-reaping assertions in
> [production-runtime-upgrade/17-BROWSER-E2E.md](production-runtime-upgrade/17-BROWSER-E2E.md).
>
> Current boundary records:
>
> - [22-EMPTY-CATCH-AUDIT.md](production-runtime-upgrade/22-EMPTY-CATCH-AUDIT.md)
> - [23-OPENAPI-RESPONSE-CONTRACTS.md](production-runtime-upgrade/23-OPENAPI-RESPONSE-CONTRACTS.md)
> - [24-SEMANTIC-SEARCH.md](production-runtime-upgrade/24-SEMANTIC-SEARCH.md)
> - [25-RUNTIME-BOUNDARIES.md](production-runtime-upgrade/25-RUNTIME-BOUNDARIES.md)
> - [26-SANDBOX-BOUNDARIES.md](production-runtime-upgrade/26-SANDBOX-BOUNDARIES.md)
> - [27-ATTESTATION-BOUNDARIES.md](production-runtime-upgrade/27-ATTESTATION-BOUNDARIES.md)
> - [28-IDENTITY-TENANCY-BOUNDARIES.md](production-runtime-upgrade/28-IDENTITY-TENANCY-BOUNDARIES.md)
> - [29-MULTIMODAL-PARSER-BOUNDARIES.md](production-runtime-upgrade/29-MULTIMODAL-PARSER-BOUNDARIES.md)
>
> **Historical-state addendum, 2026-12-06:** The team path at this stage ran four
> sequential specialists in four isolated child processes. The parent owns
> credentials, model calls, tools, persistence, cancellation, and cleanup.
> Schema version 4 records four specialist executions and three handoffs.
> Read [real-multi-agent-runtime/README.md](real-multi-agent-runtime/README.md)
> as the historical record for the product description below. Statements describing
> role orchestration inside one runtime, a single-process architecture, schema
> version 3, or `23/23` tests are superseded.
>
> **Historical concurrency addendum, 2026-12-07:** The primary product measurement is
> concurrent SSE behavior rather than raw QPS. The tested normal-goodput
> envelope was 32 streams at this historical stage; health p99 crossed one
> second at 64. The Synthesizer streams provider deltas immediately, slow
> clients are bounded by buffered bytes, and the repository tree uses
> asynchronous traversal with an mtime-keyed directory cache. The latest
> host-specific DAG and team-mode evidence is in
> [production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md](production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md).
> The earlier solo-stream frontier remains in
> [production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md):
> `64` through `512` streams passed the stress assertions, `768` degraded,
> and `4,096` was a degraded breaking-point experiment rather than supported
> normal capacity. Short-request HTTP results remain in
> [PERFORMANCE-AND-STRESS.md](PERFORMANCE-AND-STRESS.md).

Tandem is a working local AI agent workspace for coding and research. It combines a React 19 frontend with an Express API, authenticated workspace membership, and a provider-neutral live model runtime. The current local verification environment uses Ollama with `qwen2.5-coder:3b`.

For the complete configuration inventory, a guided source-reading path, the recorded bug history, and a native PowerShell runbook, read [LEARNING_GUIDE.md](LEARNING_GUIDE.md).

It provides:

- Registration, login, server sessions, CSRF validation, owner/viewer workspaces, and account controls.
- Streaming chat with real local model inference or a deterministic offline demo runtime.
- A bounded model/tool loop with repository tree, search, read, and proposal tools.
- Four process-isolated specialists (Researcher, Coder, Reviewer, and Synthesizer) with persisted execution and handoff records.
- SQLite-backed workspace snapshots, workflow history, agent runs, tool traces, knowledge chunks, and repository proposals.
- Reviewable code proposals with persisted history, repository quota, two-step rejection, expiry handling, linked lifecycle audit events, explicit human approval, baseline hashes, stale-file detection, and apply.
- Live workflow execution where every step calls the configured model; demo workflows remain scripted.
- Text knowledge ingestion, hybrid lexical and semantic retrieval, and retrieved-source context in chat.
- Image previews and conditional image submission when the configured model declares vision support.
- Request-correlated streaming, provider-backed readiness, explicit run cancellation, interrupted-run reconciliation, and bounded model deadlines.
- Projects, specialists, settings, command palette, trace inspection, and responsive layouts.

This is a real local runtime, not a production service. The live path has performed model inference and repository tool calls against the local repository. Team mode forks four bounded child processes in sequence; the parent retains provider credentials, tool authority, persistence, cancellation, and cleanup. Repository access uses path containment and protected paths, not an OS-level sandbox. Accounts and workspace memberships authorize access; `x-workspace-id` remains a tenant resource selector, not a credential.

The application was built through original integration work in this workspace using React, Express, SQLite, open-source libraries, project documentation, the attached architecture reference, and AI assistance. It is not a verbatim copy of a website or GitHub repository; common patterns come from the frameworks and public documentation.

## Quick Start

Recommended runtime: Node.js 24. Node.js must provide the built-in `node:sqlite` module.

```powershell
npm.cmd install
Copy-Item .env.example .env
npm.cmd run dev
```

Open:

- App: `http://127.0.0.1:5173`
- API health: `http://127.0.0.1:8787/api/health`

Create an account on first launch. Tandem signs the account in, provisions a starter workspace, and stores durable workspace data under that authenticated membership.

The checked-in `.env.example` selects Ollama:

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

Install Ollama, pull the model, and start its local service before running Tandem:

```powershell
ollama pull qwen2.5-coder:3b
ollama serve
```

OpenAI and other OpenAI-compatible servers use the same boundary:

```dotenv
TANDEM_MODEL_PROVIDER=openai
TANDEM_MODEL=gpt-4.1-mini
TANDEM_MODEL_BASE_URL=https://api.openai.com/v1
TANDEM_MODEL_API_KEY=
```

For a generic compatible server, set `TANDEM_MODEL_PROVIDER=compatible`, its model name, and its base URL. To run without a model, use `TANDEM_MODEL_PROVIDER=demo`; this streams deterministic plans and workflows without inference.

`TANDEM_DATA_DIR` is optional. When omitted, the SQLite database is stored at `server/data/tandem.sqlite`. `TANDEM_MODEL_TIMEOUT_MS` bounds each provider call between 10 ms and 300 seconds. Set `TANDEM_LOG_REQUESTS=1` to emit one structured JSON completion log per API request. Images are sent only when `TANDEM_MODEL_VISION=1` or the model name matches a supported vision family; otherwise the model is told that image contents were omitted.

## Scripts

| Command                       | Purpose                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `npm.cmd run dev`             | Start the Express API and Vite frontend together                                                                    |
| `npm.cmd run dev:api`         | Start only the Express API with watch mode                                                                          |
| `npm.cmd run dev:web`         | Start only the Vite frontend                                                                                        |
| `npm.cmd test`                | Run the backend Node suite and the frontend Vitest suite                                                            |
| `npm.cmd run test:backend`    | Run the Node API/runtime suites and the distributed configuration contract tests                                    |
| `npm.cmd run test:web`        | Run only the frontend component and contract tests                                                                  |
| `npm.cmd run test:e2e`        | Build, then drive the durable DAG, reload, resume, and cancellation path in headless Edge                           |
| `npm.cmd run audit:docs`      | Verify relative Markdown links, heading fragments, URL encoding, and duplicate heading slugs                        |
| `npm.cmd run build`           | Type-check and build the production frontend                                                                        |
| `npm.cmd run qa:visual`       | Exercise proposal lifecycle and keyboard behavior, capture desktop/mobile screenshots, and check overflow with Edge |
| `npm.cmd run bench:quick`     | Run the quick closed-loop capacity sweep with isolated API and k6 processes                                         |
| `npm.cmd run bench`           | Run the full endpoint capacity sweep                                                                                |
| `npm.cmd run stress`          | Run the sustained burn profile up to the overload boundary                                                          |
| `npm.cmd run bench:sse:quick` | Measure first token, token intervals, health latency, and completion under 8 to 64 concurrent streams               |
| `npm.cmd run bench:sse`       | Run the higher-pressure 64, 96, and 128 stream sweep                                                                |
| `npm.cmd run preview`         | Preview the Vite production build                                                                                   |
| `npm.cmd start`               | Start Express; serve the existing `dist` build when present                                                         |

The benchmark commands require k6 at `C:\Program Files\k6\k6.exe` or an explicit
`K6_PATH`. The harness creates a temporary database, authenticated workspace,
and repository fixture; it does not load-test the development database.

## Architecture

```text
Browser
  React + TypeScript
    App.tsx
      session restoration, account state, workspace selection
    authClient
      registration, login, logout, CSRF headers
    Sidebar
      workspace switcher, role display, account menu
    Components
      workspace, agents, projects, workflows, library, review drawer
    localStorage
      fast local cache, selected workspace, dirty-sync recovery
    SSE parser
      /api/chat and /api/workflows/:id/run
          |
          | HTTP
          v
Express API
  auth middleware
    opaque server session, HttpOnly cookie, CSRF validation
    workspace membership and owner/viewer authorization
  auth.mjs
    scrypt password hashing and session-token handling
  node:sqlite WorkspaceStore
    users, sessions, workspace memberships, audit and usage events
    workspace snapshots and revisions
    workflow runs and step state
    agent runs and tool traces
    knowledge chunks
    repository proposals
  RepositoryService
    path containment, text reads, search
    proposal creation, explicit approval, hash validation, apply
  provider.mjs
    Ollama, OpenAI, generic OpenAI-compatible, and demo resolution
    provider health probes and Chat Completions requests
    fragmented streaming response parser and immediate delta callbacks
  sse.mjs
    complete SSE framing and bounded slow-client backpressure
  multi-agent-orchestrator.mjs
    four sequential child processes, handoffs, streaming, cancellation, cleanup
  runtime.mjs
    demo stream, bounded live model/tool loop, live workflow stream
    request IDs, client aborts, provider deadline, persisted traces
```

Key source files:

- `src/App.tsx`: application state, hydration, chat, workflow, and sync wiring.
- `src/workspace-client.ts`: typed browser client for authentication, workspace, knowledge, workflow, and repository APIs.
- `src/components/Sidebar.tsx`: workspace switcher, account menu, access role, and sign-out.
- `src/components/CodeDrawer.tsx`: proposal review, history, quota, rejection, approval, audit, and apply flow.
- `src/components/WorkflowsView.tsx`: workflow editing, execution, and history UI.
- `server/app.mjs`: Express routes and stream orchestration.
- `server/auth.mjs`: password hashing, cookies, sessions, CSRF validation, and authorization middleware.
- `server/migrations.mjs`: versioned schema migrations for identity, audit, retention, and production metadata.
- `server/provider.mjs`: provider configuration, health probing, and OpenAI-compatible chat requests.
- `server/sse.mjs`: complete event framing, buffered-byte limits, and slow-client destruction.
- `server/multi-agent-orchestrator.mjs`: process-isolated specialist execution, streaming, cancellation, and cleanup.
- `server/database.mjs`: SQLite snapshots, workflow/agent history, traces, proposals, and lexical retrieval.
- `server/repository.mjs`: contained repository tools and proposal transactions.
- `server/runtime.mjs`: demo, live model/tool loop, and live workflow streaming.
- `server/api-*.test.mjs`: domain-split integration coverage for authentication, chat, team/DAG execution, workers, operations, knowledge, repository, and provider behavior.

## Persistence Model

The server is authoritative for durable workspace state. The frontend keeps a versioned `localStorage` cache under the authenticated user/workspace scope so the shell can recover unsaved work and keep a useful local render cache. Authorization is always checked by the server; browser state is not trusted as an access decision.

The sync sequence is:

1. The browser loads its cached snapshot.
2. It restores the server session and selects a workspace from the authenticated membership list.
3. It requests the SQLite snapshot using the selected `x-workspace-id`.
4. The server verifies membership before returning or writing workspace data.
5. If the local cache is dirty and the user is an owner, the browser saves with the observed revision.
6. If the server snapshot is newer, the browser refreshes and reports a conflict.
7. Normal owner edits are debounced and saved with CSRF and optimistic revision checks.

The database stores:

- Users, password hashes, server sessions, workspace memberships, audit events, and usage events.
- One versioned, user-owned workspace snapshot per workspace.
- Workflow runs with persisted step statuses, a linked agent run, and completion results.
- Agent runs with runtime, provider, model, status, result, and tool-call count.
- Tool traces with arguments, result summaries, errors, sequence, and timing.
- Knowledge chunks with workspace and source item scoping.
- Repository proposals and their file contents, baseline hashes, and creation time.

This design was chosen because the frontend domain is still changing. Identity and membership have focused normalized tables, while the evolving product document remains a versioned snapshot. A table for every UI entity would create migration overhead before those boundaries are stable.

## Implemented Agent Tools

Repository tools support:

- Listing text files while excluding dependencies, build output, data, and protected files.
- Reading files up to 512 KiB.
- Searching text files for literal matches.
- Creating a reviewable proposal with baseline and result hashes.
- Rejecting approval unless `approved: true` is present.
- Rejecting proposals from another workspace.
- Rejecting stale proposals if a file changes after review.
- Applying approved files through temporary files and renames.

The repository root is path-contained and rejects traversal, absolute paths, symbolic links, environment files, lockfiles, dependencies, and application data. Proposal, approval, and apply mutations require an authenticated workspace owner. This is an application boundary, not an operating-system sandbox.

## Knowledge Retrieval

The library accepts supported text files up to 1 MiB. Uploaded content is split into roughly 900-character chunks with 120-character overlap, stored in SQLite, and searched with a deterministic lexical scorer.

Chat performs retrieval when memory or knowledge context is enabled. Matching chunks are sent to the runtime as untrusted reference material. The demo answer names the retrieved source, and the live prompt instructs the model to cite relevant source names.

The current retrieval path combines lexical scoring with local feature-hash
embeddings and an optional OpenAI-compatible remote embedding path. Migration
9 backfills existing chunks, remote failures fall back to local embeddings
with a disclosed status, and the scoring components are returned for
inspection. It still does not provide reranking, OCR, or a vector database;
those are separate capabilities.

## Workflow Runtime

Workflow runs use Server-Sent Events:

```text
event: step
data: {"index":0,"status":"running","label":"Inspect the change"}

event: result
data: {"summary":"Workflow completed..."}
```

Runs are created in SQLite before streaming, linked to an agent run, updated as steps progress, and completed with a durable result. The workflow screen loads a workflow's history through `GET /api/workflows/:id/runs`, aggregate history through `GET /api/workflow-runs`, and persisted tool traces through `GET /api/agent-runs/:runId`.

In live mode, every workflow step calls the configured model through the bounded tool loop. In demo mode, steps use timed scripted progress and explicitly report that no inference occurred. A client disconnect aborts the active step, persists the run as `cancelled`, and marks the active step cancelled. Active chat and workflow runs also expose Stop controls. Stopping aborts the browser stream, requests cancellation of the linked server run, and ignores late SSE callbacks from that run. The runtime still does not provide a cron scheduler, background worker, retry policy, checkpoint continuation, resumable streams, or external integrations.

Every API response includes `X-Request-Id`. A valid caller-supplied `x-request-id` is preserved; otherwise the server creates a UUID. The same ID is included in error payloads and SSE metadata so a browser event can be matched to server output.

## Failure-Awareness Boundary

The availability work is a deliberately small slice informed by Chapter 3, "通用的服务可用性治理手段", in _亿级流量系统架构设计与实战_. The implementation borrows the control principles of retries, timeouts, isolation, and degraded readiness without pretending the local MVP has the traffic or operational telemetry needed for an enterprise availability platform.

- `/api/health/live` reports whether the process can serve HTTP.
- `/api/health/ready` and `/api/health` run `SELECT 1` against SQLite and return `503` when durable storage is unavailable.
- Chat and workflow SSE streams listen for client disconnects and abort in-process work.
- Live model requests have a bounded deadline and use the client abort signal.
- A disconnected workflow is persisted as `cancelled`, not left `running` or mislabeled `failed`.
- Stop controls cancel active chat and workflow work and preserve the distinction between failed and cancelled terminal states.
- Startup reconciliation closes workflow runs, agent runs, steps, and tool traces left active by a previous process.
- SSE writes are ignored after the response is closed or ended, and responses
  that exceed the buffered-byte limit are destroyed to trigger cleanup instead
  of growing memory without a bound.

At that historical stage, queues, distributed rate limiting, circuit breakers,
provider retries, and distributed tracing were not added. Each required shared
state, background workers, traffic data, or operational infrastructure that the
single-process MVP did not yet have. See
[IMPLEMENTATION_LOG.md](IMPLEMENTATION_LOG.md#why-bounded-failure-awareness-instead-of-the-full-enterprise-stack)
for the historical decision record and
[production-runtime-upgrade/README.md](production-runtime-upgrade/README.md)
for the durable queue, lease, retry, replay, resume, worker, and sandbox work
that followed.

## Main API

| Method                 | Route                                  | Purpose                                                |
| ---------------------- | -------------------------------------- | ------------------------------------------------------ |
| `GET`                  | `/api/health`                          | Database-backed readiness and runtime metadata         |
| `GET`                  | `/api/health/ready`                    | Readiness alias with `503` on database failure         |
| `GET`                  | `/api/health/live`                     | Process liveness without a database probe              |
| `POST`                 | `/api/auth/register`                   | Create an account and issue a session                  |
| `POST`                 | `/api/auth/login`                      | Authenticate and issue a session                       |
| `POST`                 | `/api/auth/logout`                     | Revoke the current session                             |
| `GET`                  | `/api/auth/session`                    | Restore the authenticated user and memberships         |
| `GET`, `POST`          | `/api/workspaces`                      | List or create user-owned workspaces                   |
| `GET`, `PUT`, `DELETE` | `/api/workspace`                       | Scoped workspace snapshot                              |
| `GET`, `POST`          | `/api/workspace/members`               | List or add owner/viewer memberships                   |
| `DELETE`               | `/api/workspace/members/:userId`       | Remove a workspace member                              |
| `POST`                 | `/api/chat`                            | Plan, agent, token, task, artifact, and done events    |
| `POST`                 | `/api/workflows/:id/run`               | Streamed workflow execution                            |
| `GET`                  | `/api/workflows/:id/runs`              | Durable run history                                    |
| `GET`                  | `/api/workflow-runs`                   | Aggregate workflow-run history                         |
| `GET`                  | `/api/agent-runs`                      | Agent-run history, optionally filtered by conversation |
| `GET`                  | `/api/agent-runs/:runId`               | Agent run and persisted tool traces                    |
| `POST`                 | `/api/agents/runs/:runId/cancel`       | Request cancellation of an active agent run            |
| `POST`                 | `/api/knowledge`                       | Chunk and index a text source                          |
| `GET`                  | `/api/knowledge/search`                | Hybrid lexical and semantic knowledge search           |
| `DELETE`               | `/api/knowledge/:itemId`               | Remove indexed source chunks                           |
| `GET`                  | `/api/repository/tree`                 | List readable repository files                         |
| `GET`                  | `/api/repository/file`                 | Read a contained text file                             |
| `GET`                  | `/api/repository/search`               | Search repository text                                 |
| `POST`                 | `/api/repository/proposals`            | Create a reviewable file proposal                      |
| `GET`                  | `/api/repository/proposals/:id`        | Inspect a proposal                                     |
| `GET`                  | `/api/repository/proposals`            | List workspace proposal history                        |
| `GET`                  | `/api/repository/quota`                | Read repository file and byte quota usage              |
| `POST`                 | `/api/repository/proposals/:id/apply`  | Apply an approved, non-stale proposal                  |
| `POST`                 | `/api/repository/proposals/:id/reject` | Reject a pending proposal                              |
| `GET`                  | `/api/audit-events`                    | Owner-only workspace audit history                     |
| `GET`                  | `/api/usage`                           | Owner-only token and cost summary                      |

All API routes except health, registration, and login require a valid `tandem_session` cookie. Workspace-scoped requests also require `x-workspace-id`, and the server verifies that the authenticated user is a member. Mutations require the `tandem_csrf` value in `x-csrf-token`; owner-only routes reject viewers with `403`. All responses include `X-Request-Id`; callers may supply `x-request-id` using 8-128 letters, numbers, dots, underscores, colons, or hyphens.

## Current Boundaries

- Local MFA, recovery codes, reauthentication, and session revocation are
  implemented. Email verification, password-reset delivery, invitation
  delivery, external identity providers, and enterprise SSO are not
  implemented.
- Only `owner` and `viewer` roles exist. Viewer mutation controls and read-only hydration are implemented. Settings provide owner-controlled member management plus owner-only audit and usage panels.
- Rate-limit counters are process-local; public deployment still needs a shared or edge rate-limit layer.
- Repository proposal history persists in SQLite. The Code Drawer displays repository quota, two-step rejection, expiry and failure states, and linked owner-only lifecycle audit events. Viewers can inspect history but cannot reject or apply proposals.
- Multi-file apply is validated up front and uses temporary writes, but it is not a complete filesystem transaction.
- At this historical stage, team execution used four sequential child processes.
  It did not provide parallel specialists, crash-resumable workers, or an OS
  sandbox against a malicious child process.
- At this historical stage, workflows were not scheduled after the request
  finished. Explicit cancellation and terminal-state recovery were implemented,
  but interrupted runs were closed rather than resumed from a checkpoint.
- Non-image attachment contents are not parsed for the live text prompt; PDFs can be previewed but are not OCRed.
- The live path uses an OpenAI-compatible Chat Completions boundary with a bounded deadline but no provider retries or fallback.
- The model verified at that stage did not support vision, so images were
  previewed but omitted from the model request.
- The model/tool loop is capped at five rounds and twelve tool calls per run and does not execute generated programs or terminal commands.
- Request logs are optional JSON lines. The current runtime exports
  Prometheus metrics; distributed traces, shared rate limits, and circuit
  breakers remain absent.
- The earlier single-chunk build triggered Vite's 500 KiB advisory. The current
  build lazy-loads the workspace shell and nine major product surfaces, emits
  32 chunks, and has no large-chunk warning.

## Verification

Historical checks at this stage:

```text
npm.cmd test
tests 35
pass 35
fail 0

npm.cmd run build
Type-check and production build pass
1849 modules transformed
dist/assets/index-BKM1iWid.css  114.37 kB
(the historical main bundle exceeded Vite's 500 kB advisory)

npm.cmd run bench:sse:quick
8 streams: 8/8 completed, token-interval p99 32.8 ms, health p99 28.8 ms
16 streams: 16/16 completed, token-interval p99 34.6 ms, health p99 77.2 ms
32 streams: 32/32 completed, token-interval p99 69.3 ms, health p99 363.5 ms
64 streams: 64/64 completed, token-interval p99 55.3 ms, health p99 1,024.6 ms

$env:TANDEM_APP_URL="http://127.0.0.1:8787"; npm.cmd run qa:visual
proposal lifecycle: pending, rejected, applied, quota, and linked audit events
accessibility: dialog focus, Escape restoration, shortcut isolation, and command navigation
desktop: 1440 viewport/document width, required surfaces and drawer inside viewport
mobile: 390 viewport/document width, no clipping or horizontal overflow

npm.cmd audit --audit-level=moderate
found 0 vulnerabilities
```

At that historical stage, the local health response reported `mode: "live"`,
`provider.provider: "ollama"`, `provider.model: "qwen2.5-coder:3b"`,
`provider.supportsTools: true`, `provider.health: "configured"`,
`checks.database: "up"`, and schema `4`. The team path persisted four
specialist executions and three handoffs. A verified run
(`06093518-d443-4030-8bb9-13f25c0cf067`) completed through the real Ollama
runtime and persisted a completed `repository_tree` tool trace.

The test suite covers registration/login/session restoration, CSRF enforcement and logout revocation, owner/viewer authorization, independent public/authenticated rate limits, audit and usage records, public production shell delivery with authenticated APIs, readiness and liveness, request correlation, workspace revisions and isolation, knowledge replacement and search, workflow SSE and history, disconnect cancellation, startup recovery of interrupted runs and tool traces, repository traversal and protection, durable proposal restart behavior, proposal approval and stale detection, chat knowledge retrieval, live-provider timeout handling, Ollama tool execution, malformed Ollama tool-intent rejection, four process-isolated specialists, parent-only tool authority, worker crashes, cancellation, and child secret isolation. The separate browser QA check exercises proposal creation, rejection confirmation, approval, apply, quota, linked lifecycle audits, process IDs and handoffs, dialog focus restoration, overlay shortcut isolation, command-palette keyboard navigation, and desktop/mobile overflow.

At that stage, `npm.cmd audit --audit-level=moderate` reported
`0 vulnerabilities`. The production build transformed `1849` modules and
emitted Vite's advisory for the main JavaScript chunk above 500 KiB. That
warning was a bundle-optimization follow-up, not a build failure.

`qa:visual` requires Microsoft Edge and a running app. It defaults to `http://127.0.0.1:8787`; set `TANDEM_APP_URL` when checking another server or port. It registers a unique account, verifies starter-workspace creation, reuses the authenticated session, applies real DevTools device metrics rather than a resized desktop window, and writes `tandem-final-1440.png`, `tandem-final-390.png`, `tandem-code-history-1440.png`, and `tandem-code-history-390.png`. This is a focused Edge browser regression check, not a full cross-browser Playwright suite.

Capacity testing is split by workload. At the historical Stage 9 checkpoint,
32 concurrent SSE streams completed with token-interval p99 69.3 ms and health
p99 363.5 ms; at 64 streams all completed but health p99 rose to 1,024.6 ms.
The current frontier record supersedes that envelope: `64` through `512`
streams passed the recorded stress assertions, `768` was the first degraded
level, and `4,096` completed only as a degraded breaking-point experiment.
`8,192` was not attempted. Short-request HTTP testing still measured a 4,500
requests/second open-loop liveness boundary and a 400/s repository-tree run.
See
[production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md),
[CONCURRENCY-AND-SSE-VALIDATION.md](CONCURRENCY-AND-SSE-VALIDATION.md), and
[PERFORMANCE-AND-STRESS.md](PERFORMANCE-AND-STRESS.md).

See [IMPLEMENTATION_LOG.md](IMPLEMENTATION_LOG.md) for the operation record, architectural alternatives, and bug history. See [PROJECT_BUILD_REPORT.md](PROJECT_BUILD_REPORT.md) for the full project build report.
