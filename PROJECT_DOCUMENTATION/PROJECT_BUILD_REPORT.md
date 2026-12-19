# Tandem Agent Workspace - Project Build Report

> **Historical documentation notice, 2026-12-08:** This report records the
> earlier local runtime. The current source of truth is
> [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).
> Schema version `4`, `35/35` tests, sequential-only execution, one process
> without a worker fleet, and statements that durable queues, leases, retries,
> checkpoint resume, replay, or an OS sandbox did not exist are historical.
> The current runtime uses local SQLite schema version `11` and distributed
> PostgreSQL schema version `5`. It implements the bounded parallel DAG,
> durable task queue, leases and retries, checkpoint replay and resume,
> authenticated remote workers, and fail-closed container sandbox. The latest
> aggregate verification discovered 172 backend tests: 163 passed and 9
> environment-gated tests were skipped. The frontend suite passed 26 tests in
> 5 files, and the production build emitted 32 chunks with no large-chunk
> warning. The final audit is in
> [production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md).
> Current external environment and capacity evidence is in
> [production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md](production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md).

> **History note, 2026-12-06:** This report retains earlier design history and
> bug analysis. Statements about a single orchestration runtime,
> coordinator/engineer personas, no separate operating-system processes,
> schema version 3, and `23/23` tests describe superseded stages only. At that
> historical stage, the live team path ran four sequential isolated child
> processes and persisted four executions plus three handoffs under schema
> version 4. Start with
> [real-multi-agent-runtime/README.md](real-multi-agent-runtime/README.md).

Status: Stage 8 complete - authenticated local agent runtime with process-isolated specialists, proposal lifecycle, accessibility coverage, capacity verification, and release-boundary review; not production-ready  
Last updated: 2026-12-07  
Project root: `C:\Users\LEgion\Desktop\backend\Agent`

## 1. Product Objective

Tandem is an agent workspace inspired by flagship coding and research assistants such as Claude and DeepSeek. The objective was to build a usable product slice that demonstrates the core surfaces of a modern agent platform:

- Coding and implementation planning.
- Multi-agent division of labor.
- Automated workflows.
- Multimodal input.
- Project and knowledge context.
- Reviewable code changes.
- Persistent workspace state.
- Observable task, agent, and workflow progress.
- Authenticated user-owned workspaces with owner/viewer access.

The MVP was not intended to claim production autonomy or enterprise security. The implementation goal was to connect the visible product interactions to real server behavior wherever that could be done safely and locally.

The resulting application is a React 19 and TypeScript frontend served by Vite, with an Express 5 API. It has scrypt-backed accounts, opaque server sessions, CSRF checks, and workspace memberships. It runs in deterministic demo mode when requested and connects to Ollama, OpenAI, or another OpenAI-compatible server through a provider-neutral boundary. The current verified environment uses Ollama with `qwen2.5-coder:3b`.

The project was built through original integration work in this workspace using React, Express, SQLite, open-source libraries, project documentation, the attached architecture reference, and AI assistance. It is not a verbatim copy of a website or GitHub repository. Common framework patterns and public library APIs are reused; the composition, integration, decision record, and defects are specific to this project.

## 2. Delivered Capabilities

| Area              | Delivered behavior                                                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication    | Registration, login, logout, session restoration, scrypt password hashing, HttpOnly cookies, CSRF validation, and session revocation                                                               |
| Access control    | User-owned workspaces with owner/viewer memberships and server-side owner guards                                                                                                                   |
| Chat              | Streaming assistant responses and recent conversation history                                                                                                                                      |
| Multi-agent       | Coordinator, researcher, engineer, and reviewer role events and task handoffs                                                                                                                      |
| Run modes         | Team and solo modes persisted per conversation                                                                                                                                                     |
| Context modes     | Workspace context and knowledge-library context                                                                                                                                                    |
| Tasks             | Streamed plan, owner, and status changes                                                                                                                                                           |
| Composer          | Text, files, images, drag-and-drop, count and size limits                                                                                                                                          |
| Multimodal        | Image previews and conditional image submission when the configured model declares vision support                                                                                                  |
| Code review       | Editable artifact draft, repository proposal, persisted history, quota, two-step rejection, expiry states, approval, linked lifecycle audit, apply, and conflict detection                         |
| Repository        | Contained text tree, file read, literal search, protected paths, and size limits                                                                                                                   |
| Workflows         | Create, edit, run, toggle, stream steps, and inspect durable run history                                                                                                                           |
| Projects          | Create, search, filter, and open project conversations                                                                                                                                             |
| Agents            | View and add specialist definitions                                                                                                                                                                |
| Knowledge         | Upload supported text, chunk and index it, search it, and remove it                                                                                                                                |
| Persistence       | SQLite users, sessions, memberships, workspace snapshots, workflow runs, agent runs, tool traces, knowledge chunks, repository proposals, audit records, usage records, and browser recovery cache |
| Failure awareness | Request correlation, liveness/readiness, client disconnect propagation, provider deadline, explicit chat/workflow cancellation, and interrupted-run reconciliation                                 |
| Settings          | Memory, citations, network policy, approval policy, runtime, and sync status                                                                                                                       |
| Navigation        | Sidebar, keyboard-operable command palette, modal shortcut isolation, and mobile overlays                                                                                                          |
| Runtime           | Real local Ollama runtime, optional OpenAI or compatible provider, and deterministic demo mode                                                                                                     |

## 3. Technology Stack

| Layer              | Technology                                                                      |
| ------------------ | ------------------------------------------------------------------------------- |
| Frontend           | React 19 and TypeScript                                                         |
| Build tool         | Vite 6                                                                          |
| Styling            | Hand-written CSS in `src/styles.css`                                            |
| Icons              | Lucide React                                                                    |
| Markdown           | React Markdown and Remark GFM                                                   |
| API                | Express 5                                                                       |
| Durable storage    | Node built-in `node:sqlite`                                                     |
| Identity           | Node `crypto` scrypt hashing, opaque server sessions, HttpOnly/SameSite cookies |
| Authorization      | Workspace membership middleware and owner/viewer roles                          |
| Request validation | Zod schemas at the API boundary                                                 |
| Browser cache      | Versioned `localStorage`                                                        |
| Streaming          | Server-Sent Events over `fetch` and `ReadableStream`                            |
| Model boundary     | Provider-neutral OpenAI-compatible Chat Completions                             |
| Development runner | `concurrently` and Node watch mode                                              |
| API tests          | Node built-in test runner                                                       |

The project intentionally uses a small dependency set. It uses a small custom authentication layer built on Node cryptography rather than an identity framework. It does not include an ORM, hosted identity provider, job queue, vector database, agent framework, or cloud infrastructure.

Verified development environment:

- Windows with native PowerShell.
- Node.js 24.18.0.
- npm 11.16.0.
- Ollama with `qwen2.5-coder:3b` for the verified live path.
- No working WSL2/Hyper-V runtime.

## 4. System Architecture

```text
+--------------------------------------------------------------------------------+
| Browser                                                                        |
|                                                                                |
|  React 19 + TypeScript                                                         |
|    App.tsx                                                                     |
|      session restoration, registration, login, expiry handling                 |
|      workspace selection and workspace hydration                               |
|      conversation, agent, chat, and workflow state                             |
|    workspace-client.ts                                                         |
|      auth client, CSRF-aware mutations, workspace-scoped requests              |
|    Components                                                                  |
|      auth shell, sidebar, workspace, agents, projects, workflows, library      |
|    storage.ts + localStorage                                                   |
|      user/workspace-scoped render cache and dirty-sync metadata                |
|    lib.ts                                                                      |
|      SSE parser, attachment conversion, text-file ingestion                    |
|                                                                                |
|                         HTTP POST / GET / PUT / DELETE                         |
+-----------------------------------+--------------------------------------------+
                                    |
                                    v
+--------------------------------------------------------------------------------+
| Express API                                                                    |
|                                                                                |
|  auth.mjs                                                                      |
|    scrypt password hashing and timing-safe verification                        |
|    opaque session/CSRF token handling and authorization middleware             |
|                                                                                |
|  app.mjs                                                                       |
|    route validation, JSON handling, SSE framing, error mapping                 |
|    auth routes, cookie sessions, CSRF checks, owner/viewer guards              |
|    request IDs, liveness/readiness, client abort binding                       |
|                                                                                |
|  migrations.mjs                                                                |
|    versioned schema changes for identity, audit, retention, soft delete         |
|                                                                                |
|  database.mjs                                                                  |
|    WorkspaceStore                                                             |
|      users, sessions, workspaces, and memberships                              |
|      workspace snapshots + optimistic revisions                               |
|      workflow runs, agent runs, and tool traces                                |
|      knowledge chunks + lexical retrieval                                     |
|      durable repository proposals                                             |
|      audit events and usage events                                             |
|                                                                                |
|  repository.mjs                                                                |
|    RepositoryService                                                           |
|      contained tree/read/search                                               |
|      proposal hash validation                                                  |
|      explicit approval and apply                                               |
|                                                                                |
|  provider.mjs                                                                  |
|    provider resolution for demo, Ollama, OpenAI, and compatible servers        |
|    bounded model-list health probe                                             |
|    Chat Completions requests and tool-call normalization                       |
|                                                                                |
|  runtime.mjs                                                                   |
|    deterministic demo chat                                                    |
|    bounded live model/tool loop                                                |
|    live and demo workflow execution with abort-aware cancellation               |
|    provider deadline combined with the client abort signal                     |
+--------------------------------------------------------------------------------+
```

In production mode, Express can also serve the compiled `dist` directory.

## 5. How The Project Was Built

### 5.1 Preserve The Existing Product Surface

The existing application already used an appropriate workspace-first composition: navigation, conversation, active tasks, specialists, review drawer, project views, workflows, library, and settings.

The implementation preserved that direction instead of replacing it with a marketing page or a new design system. The work focused on turning prototype interactions into connected behavior.

Constraints:

- The first screen must be the usable workspace.
- Existing visual density and dashboard organization should remain.
- Common flows should work without a model key.
- Large state and backend dependencies should only be added when they solve a concrete MVP problem.

### 5.2 Centralize The Domain Model

The shared types are in `src/types.ts`. The frontend, seed data, browser client, and API event payloads use the same concepts:

| Type                    | Purpose                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| `Conversation`          | Conversation identity, project, messages, tasks, and run options               |
| `Message`               | User or assistant content, timestamp, attachments, pending state, and artifact |
| `Attachment`            | File metadata and optional preview data                                        |
| `Agent`                 | Specialist identity, role, status, model label, and specialties                |
| `Task`                  | Task owner and queued/working/done state                                       |
| `Artifact`              | Reviewable code output and path                                                |
| `Workflow`              | Trigger, cadence, enabled state, steps, and success rate                       |
| `Project`               | Project grouping and progress metadata                                         |
| `LibraryItem`           | Knowledge item metadata, optional local content, and index state               |
| `WorkspaceSnapshot`     | Versioned collection of durable frontend state                                 |
| `ChatRunOptions`        | Team/solo and workspace/knowledge selections                                   |
| `WorkspaceSettings`     | Memory, citations, approvals, and network policy                               |
| `WorkspaceRecord`       | Persisted snapshot plus server revision and timestamps                         |
| `WorkflowRunRecord`     | Durable workflow status, steps, result, and timestamps                         |
| `AgentRunRecord`        | Durable runtime, provider, model, status, result, and tool-call count          |
| `ToolTraceRecord`       | Persisted tool arguments, result, error, sequence, and timings                 |
| `KnowledgeSearchResult` | Retrieved source name, chunk, score, and snippet                               |
| `RepositoryProposal`    | Reviewable files with content, hashes, and diff counts                         |

### 5.3 Make Conversations The Source Of Product State

Each conversation owns its messages, tasks, artifact references, and last run options. This prevents task or assistant state from visually leaking into another selected conversation.

Transient interface state remains in React memory:

- Current prompt and unsent attachments.
- Streaming state.
- Open overlays and drawers.
- Toast message.
- Current workflow progress.

Durable workspace state is represented by `WorkspaceSnapshot`:

- Conversations and active conversation.
- Agents.
- Workflows.
- Projects.
- Library items.
- Settings.
- Schema version.

### 5.4 Introduce Durable Persistence Safely

The first hardening step replaced browser-only authority with a SQLite-backed server snapshot.

Server behavior:

- New workspaces are inserted with revision `1`.
- Updates require the revision the browser last observed.
- A stale revision receives HTTP `409` with the current revision.
- Writes use `BEGIN IMMEDIATE` to avoid a read/write race between concurrent requests.
- Deletion also removes associated workflow runs and knowledge chunks.

Browser behavior:

- `usePersistentState` still provides a fast local render cache.
- Attachment data URLs are stripped before persistence.
- A dirty marker is written before debounced server sync.
- On reload, dirty local state is recovered if the server accepts the revision.
- If the server has a newer revision that cannot be recovered, the UI loads the server state and reports a conflict.
- If the API is unavailable, the workspace stays usable and displays offline status.

The browser cache is not presented as the durable product database. SQLite is authoritative when the API is available.

### 5.5 Use Server-Sent Events

The frontend and server share a small SSE event protocol.

`streamSse` in `src/lib.ts`:

- Reads `response.body`.
- Decodes chunks incrementally.
- Buffers incomplete event blocks.
- Parses `event:` and `data:` lines.
- Emits parsed events to the UI.
- Supports `AbortController` cancellation.

Chat events:

| Event      | Purpose                                         |
| ---------- | ----------------------------------------------- |
| `meta`     | Runtime mode, model label, and request identity |
| `plan`     | Initial task plan and ownership                 |
| `agent`    | Specialist status changes                       |
| `token`    | Incremental answer text                         |
| `task`     | Task status changes                             |
| `artifact` | Reviewable code output                          |
| `error`    | Runtime failure detail                          |
| `done`     | Stream completion                               |

Workflow events:

| Event    | Purpose                                     |
| -------- | ------------------------------------------- |
| `meta`   | Workflow name and durable run ID            |
| `step`   | Index, label, and queued/running/done state |
| `result` | Summary result                              |
| `error`  | Workflow failure                            |
| `done`   | Stream completion                           |

SSE was selected because chat and workflow output are one-way streams. WebSockets would add bidirectional protocol and connection lifecycle work without solving an MVP requirement.

### 5.6 Add A Bounded Failure-Awareness Slice

The attached reference, _亿级流量系统架构设计与实战_, discusses service availability controls in Chapter 3, pages 141-178. The applicable themes are retries, idempotency, timeouts, circuit breakers, bulkhead isolation, rate limiting, and graceful degradation.

Those patterns describe large distributed systems. This MVP is one Express process with one SQLite file, no worker fleet, no scheduler, and no production traffic. The implementation therefore selected only controls that fix observable local failure paths:

| Control                | Implemented behavior                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Request correlation    | Accept a valid `x-request-id` or generate a UUID, return `X-Request-Id`, and include the ID in health, errors, and SSE metadata |
| Liveness               | `/api/health/live` reports that the HTTP process can respond                                                                    |
| Readiness              | `/api/health` and `/api/health/ready` run `SELECT 1` against SQLite and return `503` when storage is down                       |
| Request logging        | `TANDEM_LOG_REQUESTS=1` emits one structured JSON line when a request finishes                                                  |
| Disconnect propagation | Request abort and response close events feed an `AbortController` used by chat and workflow execution                           |
| Provider deadline      | Live model calls use `TANDEM_MODEL_TIMEOUT_MS`, clamped to 10 ms-300 s and combined with the client signal                      |
| Durable cancellation   | A disconnected workflow marks the active step and run `cancelled` in SQLite                                                     |
| Stream safety          | SSE output is skipped after the response is destroyed or ended                                                                  |

The health endpoint changed because an `ok: true` response that did not touch the database was misleading. The runtime changed because closing a browser stream should end server work. The provider path changed because a remote request must not outlive the product's patience indefinitely.

This is not high availability. A restart still loses in-flight execution, and readiness checks only one local dependency. A queue, retry policy, fallback, circuit breaker, trace collector, or distributed rate limiter would require operational signals and infrastructure that the MVP does not have.

### 5.7 Add Authentication Incrementally

Stage 2 added accounts and workspace access without replacing the existing workspace-first application. The server now owns the complete identity path:

1. Registration validates a display name, email, and password of at least 12 characters.
2. Passwords are hashed with scrypt using a per-user random salt.
3. Login verifies the password with `timingSafeEqual` and issues a random opaque session token.
4. Only a SHA-256 hash of the session token is stored in SQLite. The raw token is sent in an HttpOnly `tandem_session` cookie.
5. A separate random CSRF token is stored as a hash and exposed through `tandem_csrf`; mutations must echo it in `X-CSRF-Token`.
6. `x-workspace-id` selects a resource, but access is granted only when the authenticated user has a row in `workspace_members`.
7. Owners can mutate workspace data; viewers can read it. Owner-level routes reject viewers with HTTP `403`.
8. Logout revokes the server session. Expiry is enforced on every session lookup, and the frontend returns to sign-in on authentication failure.

The frontend gained a real authentication shell, session restoration, workspace switching, starter-workspace provisioning, account menu, role display, and sign-out. The first account created against an older database can claim existing anonymous workspace records so their local data is not stranded.

Why this approach:

- Opaque server sessions support revocation and do not expose a reusable bearer credential to JavaScript.
- HttpOnly cookies reduce token theft from browser storage.
- CSRF validation is small because the API and frontend are same-origin in normal use.
- Membership middleware fits the existing tenant key and avoids rewriting every storage method into a new auth domain.
- Incremental adoption preserved the verified runtime, repository, knowledge, and workflow behavior.

Alternatives rejected:

- A full rewrite: high regression cost without changing the security properties achieved here.
- Anonymous workspace IDs as security: the ID is sent on every request and cannot be a secret.
- JWT in `localStorage`: easier client state, but weaker containment and revocation.
- A hosted OAuth/SSO service now: appropriate for enterprise identity later, but unnecessary for the current local deployment.
- Passwords stored with browser-side hashing or reversible encryption: both are weaker than server-side scrypt hashes.

The remaining identity work is MFA, email verification, password reset, invitations, enterprise SSO, secret management, and shared rate-limit state. It is recorded as later-stage work rather than presented as complete.

## 6. Workspace Persistence

### 6.1 Database Tables

`workspaces`:

```sql
id TEXT PRIMARY KEY
name TEXT NOT NULL
state_json TEXT NOT NULL
revision INTEGER NOT NULL
repository_key TEXT NOT NULL
created_at TEXT NOT NULL
updated_at TEXT NOT NULL
deleted_at TEXT
```

`users`:

```sql
id TEXT PRIMARY KEY
email TEXT NOT NULL COLLATE NOCASE UNIQUE
display_name TEXT NOT NULL
password_hash TEXT NOT NULL
created_at TEXT NOT NULL
updated_at TEXT NOT NULL
disabled_at TEXT
```

`sessions`:

```sql
id TEXT PRIMARY KEY
user_id TEXT NOT NULL
csrf_hash TEXT NOT NULL
created_at TEXT NOT NULL
expires_at TEXT NOT NULL
last_seen_at TEXT NOT NULL
revoked_at TEXT
user_agent TEXT
ip_address TEXT
```

`workspace_members`:

```sql
workspace_id TEXT NOT NULL
user_id TEXT NOT NULL
role TEXT NOT NULL CHECK(role IN ('owner', 'viewer'))
created_at TEXT NOT NULL
PRIMARY KEY(workspace_id, user_id)
```

`audit_log`:

```sql
id TEXT PRIMARY KEY
workspace_id TEXT
actor_user_id TEXT
action TEXT NOT NULL
resource_type TEXT NOT NULL
resource_id TEXT
metadata_json TEXT NOT NULL
request_id TEXT
created_at TEXT NOT NULL
```

`usage_events`:

```sql
id TEXT PRIMARY KEY
workspace_id TEXT NOT NULL
user_id TEXT NOT NULL
provider TEXT NOT NULL
model TEXT NOT NULL
input_tokens INTEGER NOT NULL DEFAULT 0
output_tokens INTEGER NOT NULL DEFAULT 0
total_tokens INTEGER NOT NULL DEFAULT 0
estimated_cost_micros INTEGER NOT NULL DEFAULT 0
created_at TEXT NOT NULL
```

`workflow_runs`:

```sql
id TEXT PRIMARY KEY
workspace_id TEXT NOT NULL
agent_run_id TEXT
workflow_id TEXT NOT NULL
workflow_name TEXT NOT NULL
trigger TEXT NOT NULL
status TEXT NOT NULL
steps_json TEXT NOT NULL
result TEXT
started_at TEXT NOT NULL
completed_at TEXT
```

`agent_runs`:

```sql
id TEXT PRIMARY KEY
workspace_id TEXT NOT NULL
conversation_id TEXT
mode TEXT NOT NULL
provider TEXT NOT NULL
model TEXT NOT NULL
status TEXT NOT NULL
input TEXT
result TEXT
error TEXT
tool_call_count INTEGER NOT NULL DEFAULT 0
started_at TEXT NOT NULL
completed_at TEXT
```

`tool_traces`:

```sql
id INTEGER PRIMARY KEY AUTOINCREMENT
workspace_id TEXT NOT NULL
run_id TEXT NOT NULL
call_id TEXT NOT NULL
sequence INTEGER NOT NULL
name TEXT NOT NULL
status TEXT NOT NULL
arguments_json TEXT NOT NULL
result_json TEXT
error TEXT
started_at TEXT NOT NULL
completed_at TEXT
```

`knowledge_chunks`:

```sql
id INTEGER PRIMARY KEY AUTOINCREMENT
workspace_id TEXT NOT NULL
item_id TEXT NOT NULL
name TEXT NOT NULL
content TEXT NOT NULL
chunk_index INTEGER NOT NULL
created_at TEXT NOT NULL
```

`repository_proposals`:

```sql
id TEXT PRIMARY KEY
workspace_id TEXT NOT NULL
proposal_json TEXT NOT NULL
created_at TEXT NOT NULL
status TEXT NOT NULL DEFAULT 'pending'
expires_at TEXT
approved_by TEXT
approved_at TEXT
applied_at TEXT
deleted_at TEXT
```

Indexes support session lookup, workspace membership, workflow and agent history by workspace/time, tool traces by run/sequence, knowledge lookup by workspace/source, proposal lookup by workspace/time/status, and audit history by workspace/time. Migrations are applied transactionally and recorded in `schema_migrations`.

### 6.2 Identity, Sessions, And Workspace Authorization

The browser no longer treats a generated workspace ID as an authentication credential. The account flow is:

```text
POST /api/auth/register or /api/auth/login
  -> HttpOnly session cookie
  -> readable CSRF cookie
  -> authenticated user and workspace membership list

GET /api/auth/session
  -> restores the account and available workspaces

GET/PUT /api/workspace
  Cookie: tandem_session=...
  x-workspace-id: workspace-id
  x-csrf-token: ... (mutations only)
```

The server validates the session hash, checks workspace membership, and applies the owner guard before a mutation reaches the store or repository service. A missing or expired session returns `401`; a missing/invalid CSRF token returns `403`; a viewer mutation returns `403`; an unauthorized workspace lookup is hidden as `404`.

`x-workspace-id` remains a resource selector because one authenticated user can own or view multiple workspaces. It is never accepted as proof of identity.

Session lifetime is configurable with `TANDEM_SESSION_HOURS`, defaulting to seven days and clamped to one hour through thirty days. Cookies use `SameSite=Strict`; `Secure` is enabled in production or through `TANDEM_COOKIE_SECURE`.

The current boundary is still local deployment. Production identity operations such as email verification, password recovery, MFA, invitations, SSO, session-management UI, and shared rate limiting are not implemented.

### 6.3 Why A Snapshot

The frontend model is still evolving. Creating normalized tables for conversations, messages, tasks, projects, agents, workflow definitions, and library metadata would require a migration each time the domain shape changes.

A versioned snapshot provides:

- Transactional durable state.
- Simple browser hydration.
- Clear optimistic concurrency.
- Less premature schema design.

The tradeoff is whole-snapshot writes for the evolving product document. Focused normalized tables were added where independent behavior required them: users, sessions, memberships, audit records, usage events, workflow runs, agent runs, tool traces, searchable knowledge chunks, and repository proposals.

## 7. Repository Tool Boundary

### 7.1 Read And Search

`RepositoryService` walks the repository with limits:

- Maximum visited entries: 800.
- Maximum depth: 8.
- Maximum readable file size: 512 KiB.
- Text extensions only.
- Ignored paths: `.git`, `.idea`, `.next`, `.vite`, `dist`, `node_modules`, and `server/data`.
- Protected files: `.env`, `.env.local`, `.env.production`, `package-lock.json`, and other `.env*` files.
- Symbolic links are skipped from the tree and rejected during explicit access.

Search is literal and case-insensitive. It returns path, line, column, and a trimmed preview.

### 7.2 Proposal Model

A proposal contains:

- Workspace ID.
- Proposal ID.
- Creation time.
- One or more files.
- Previous content retained on the server for rollback.
- New content.
- Baseline hash.
- Result hash.
- Approximate additions and deletions.

Proposal limits:

- One to twenty files.
- Text files only.
- Maximum 512 KiB per proposed file.
- Duplicate paths rejected.
- Protected paths rejected.
- Persisted in SQLite so a proposal can survive an API restart.

### 7.3 Approval And Apply

Apply requires:

1. Valid workspace identity.
2. A proposal owned by that workspace.
3. Explicit `approved: true`.
4. A baseline hash that still matches the repository.

The service writes all proposed content to temporary files first, then renames them into place. If a file changed, apply fails with HTTP `409` before writing. If a later filesystem step fails, rollback is attempted with the stored previous content.

This is a strong local review boundary, but it is not a complete filesystem transaction. A dedicated patch transaction layer is still needed for production.

### 7.4 Why Not Direct Writes

Direct generated writes are easier to demo, but they remove user review and make stale overwrites likely. The proposal model makes the change visible, approval explicit, and file drift detectable.

The chosen design also avoids pretending that a small path-validation layer is an execution sandbox. It accurately reports the boundary as `path-contained`.

## 8. Multi-Agent And Model Runtime

### 8.1 Demo Mode

Demo mode is selected with `TANDEM_MODEL_PROVIDER=demo`, or when no explicit live provider is configured. It:

- Produces a plan based on the prompt.
- Emits visible specialist events.
- Streams a deterministic answer.
- Updates task statuses.
- Emits a reviewable artifact.
- Adds retrieved knowledge references when available.
- Reports uploaded attachment count.

This makes the full UI testable without network access or model cost.

### 8.2 Live Mode

Live mode is selected when the Express process has a valid provider configuration. `server/provider.mjs` supports:

- `ollama` with a local OpenAI-compatible endpoint.
- `openai` with an API key.
- `compatible` for another OpenAI-compatible server.

The server:

- Converts image attachments into image URL parts only when the resolved model declares vision support.
- Sends image parts when supported and attachment names otherwise.
- Sends recent text history.
- Sends run mode and context mode instructions.
- Sends retrieved knowledge as untrusted reference material.
- Offers repository tree, search, read, and proposal tools to models that support tools.
- Executes at most five model rounds and twelve validated tool calls in one run.
- Persists the agent run and each tool trace in SQLite.
- Relays output through the same SSE protocol as demo mode.
- Stops the provider fetch when the client disconnects or the configured deadline expires.

Provider selection and credentials stay on the server and never enter the browser bundle. A legacy `OPENAI_API_KEY` is read only when the OpenAI provider is selected and no provider-specific key is configured.

`TANDEM_MODEL_TIMEOUT_MS` defaults to 120 seconds and is clamped between 10 ms and 300 seconds. A timeout produces an SSE `error` event with the same request ID as the stream metadata. Retry and fallback remain deferred because they need a policy for duplicate cost, idempotency, provider choice, and user-visible recovery.

### 8.3 What "Multi-Agent" Means Here

The current feature is visible role orchestration:

- Coordinator scopes work.
- Researcher gathers context.
- Engineer executes.
- Reviewer checks the result.

It demonstrates the workflow contract and product interaction model. It is not four independent autonomous processes, separate model sessions, or isolated tool environments.

An independent-agent runtime would require:

- Durable run state.
- A message bus or handoff protocol.
- Per-agent tool permissions.
- Isolation and resource limits.
- Retry and cancellation.
- Observability and cost tracking.

Those are intentionally deferred.

## 9. Multimodal Input

The composer supports text, files, images, and drag-and-drop.

Attachment behavior:

- Images and PDFs receive a data URL for preview.
- Images are passed to live model requests only when the resolved model supports vision.
- Text-only live models receive attachment names and an explicit omission notice.
- Other files retain name, type, and size metadata.
- Persisted conversation state strips large data URLs.
- Composer limits prevent unreasonable upload counts and file sizes.

Current limits:

- Non-image file contents are not parsed into the live text prompt.
- PDF pages can be previewed but are not OCRed.
- Binary content is not restored after a reload.

The multimodal path is real when a vision-capable provider is configured. The current verified Ollama model is text-only, so it previews images but does not inspect their pixels. This is not a complete document-understanding pipeline.

## 10. Knowledge Ingestion And Retrieval

### 10.1 Ingestion

The frontend accepts supported text files up to 1 MiB and rejects empty or NUL-containing content.

The server:

- Requires source ID, name, and content.
- Normalizes line endings.
- Splits content into roughly 900-character chunks.
- Uses 120-character overlap.
- Prefers a nearby newline or sentence boundary.
- Replaces existing chunks for the same workspace/source.
- Returns chunk count, character count, and index time.

### 10.2 Search

Search tokenizes the query, scores term occurrences, boosts source-name matches, returns snippets, and limits results.

The current implementation is deterministic lexical retrieval. It was selected over embeddings because:

- It runs with no model key.
- It has no vector database dependency.
- It is inspectable in tests.
- It avoids hidden provider costs in demo mode.

Limits:

- No semantic similarity.
- No stemming beyond simple tokenization.
- No reranking.
- Scans all workspace chunks.
- English/Chinese token support is basic.

### 10.3 Chat Context

Before a chat request, the frontend retrieves knowledge when memory or knowledge context is enabled.

Retrieved chunks are sent to the runtime and included as:

- Source name.
- Chunk number.
- Snippet.

The demo response lists retrieved references. The live system prompt instructs the model to treat them as untrusted reference material and cite source names when relevant.

Seed library rows are idempotently indexed during hydration. Deleted seed rows are not recreated, and indexed status is set from actual server ingestion success.

## 11. Workflow Automation

Workflow definitions support:

- Name.
- Trigger description.
- Cadence label.
- Ordered steps.
- Enabled state.
- Success rate.
- Last-run label.

Execution:

1. The UI validates that another run is not active.
2. The request sends the current workflow definition and workspace ID.
3. The server creates a durable workflow run and linked agent run.
4. In live mode, each step calls the configured model through the bounded tool loop.
5. Tool calls and their results are persisted as traces.
6. The runtime streams each step as running and done with actual elapsed time.
7. Step and result state are persisted.
8. The UI updates the run panel and loads aggregate history or persisted traces when opened.

If the client disconnects during a step, the abort-aware sleep stops, the active step is persisted as `cancelled`, and the run is closed with a cancellation result. This is in-process cancellation, not durable job recovery.

Demo execution uses scripted timed progress and explicitly reports that no inference occurred. The live path performs real model inference per step. `TANDEM_FAST_TIMING=1` disables demo delays for tests.

Current workflow boundaries:

- No cron scheduler.
- No external worker.
- No retry policy.
- No checkpoint continuation or acknowledged worker recovery.
- No resumable connection.
- No integration credentials.
- No external action execution beyond the configured model and repository tools.

The browser exposes Stop controls for active chat and workflow runs. They abort the local stream, request cancellation of the linked server-owned run, and prevent stale SSE callbacks from restoring the stopped view. Cancellation is still in-process and cannot resume work after a process restart.

The term "automated" currently means streamed, model-backed workflow execution with durable run records. It does not mean unattended scheduled execution after the request ends.

## 12. Artifact And Apply Flow

The artifact drawer supports:

- Current repository content lookup.
- Generated artifact fallback content.
- Editable draft.
- Proposal creation.
- Baseline hash capture.
- Diff counts from the server.
- Approval state.
- Apply request.
- Stale-file conflict display.
- Reload of the applied file.

The approval setting controls whether the review surface requires an additional approval step. The server still enforces its own explicit approval flag, so the browser cannot apply a proposal by omitting it.

## 13. API Contract

### 13.1 Health And Correlation

```http
GET /api/health
GET /api/health/ready
GET /api/health/live
```

Example:

```json
{
  "ok": true,
  "status": "ready",
  "persistence": "sqlite",
  "repository": "path-contained",
  "isolation": "workspace-directories",
  "authentication": "cookie-session",
  "mode": "live",
  "provider": {
    "mode": "live",
    "provider": "ollama",
    "providerLabel": "Ollama",
    "model": "qwen2.5-coder:3b",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "configured": true,
    "supportsTools": true,
    "supportsVision": false,
    "health": "configured"
  },
  "checks": {
    "database": "up",
    "schema": "current"
  },
  "schema": {
    "version": 3,
    "migrationCount": 3,
    "current": true
  },
  "requestId": "a9334501-e3c3-4242-81b6-9be9e8b0e360",
  "timestamp": "2026-12-04T08:22:43.945Z"
}
```

`/api/health` and `/api/health/ready` return `503` with `checks.database: "down"` when the SQLite probe fails, and require the schema to be current. The nested `provider` block reports the resolved runtime configuration and declared model capabilities; `provider.health: "configured"` does not by itself prove that the model endpoint is reachable. `/api/health/live` does not probe external dependencies and is intended to distinguish a live process from a ready dependency.

Every API response includes `X-Request-Id`. A caller may supply an ID matching `[a-zA-Z0-9][a-zA-Z0-9._:-]{7,127}`. Invalid values are replaced with a UUID. JSON errors and SSE metadata carry the same identifier.

### 13.2 Authentication And Workspace Access

```http
POST /api/auth/register
POST /api/auth/login
POST /api/auth/logout
GET  /api/auth/session
GET  /api/workspaces
POST /api/workspaces
GET  /api/workspace/members
POST /api/workspace/members
DELETE /api/workspace/members/:userId
```

Registration and login issue a `tandem_session` cookie and a `tandem_csrf` cookie. All non-public API routes require the session; mutations require `X-CSRF-Token`. Workspace routes also require an authorized `x-workspace-id`. Member creation and removal require workspace owner access.

### 13.3 Workspace

```http
GET /api/workspace
PUT /api/workspace
DELETE /api/workspace
```

PUT body:

```json
{
  "state": { "schemaVersion": 1, "conversations": [] },
  "revision": 3
}
```

`revision: 0` creates a workspace. A mismatched revision returns `409`.

### 13.4 Chat

```http
POST /api/chat
```

Body includes:

- Message.
- Attachments.
- Project ID.
- Recent history.
- Knowledge results.
- Team/solo options.
- Workspace settings.

The response is `text/event-stream`.

### 13.5 Knowledge

```http
POST   /api/knowledge
GET    /api/knowledge/search?q=term&limit=6
DELETE /api/knowledge/:itemId
```

### 13.6 Repository

```http
GET  /api/repository/tree
GET  /api/repository/file?path=src%2FApp.tsx
GET  /api/repository/search?q=workspace
GET  /api/repository/quota
GET  /api/repository/proposals
POST /api/repository/proposals
GET  /api/repository/proposals/:id
POST /api/repository/proposals/:id/apply
POST /api/repository/proposals/:id/reject
```

Apply body:

```json
{
  "approved": true
}
```

### 13.7 Workflows

```http
POST /api/workflows/:id/run
GET  /api/workflow-runs
GET  /api/workflows/:id/runs
```

### 13.8 Agent Runs, Cancellation, And Operations

```http
GET /api/agent-runs?conversationId=conversation-1
GET /api/agent-runs/:runId
POST /api/agents/runs/:runId/cancel
GET /api/audit-events
GET /api/usage
```

The detail route returns the agent run and its ordered tool traces. The cancellation route requests cancellation only for an active run in the authorized workspace. Audit and usage routes are owner-only.

## 14. Frontend Product Surfaces

The application contains:

- Registration/login gate, session restoration, expiry state, account menu, and sign-out.
- Workspace switcher with owner/viewer role indicators and workspace creation.
- Workspace conversation and composer.
- Task plan and agent status panel.
- Artifact review drawer.
- Workflow list, inspector, editor, live progress, history, and persisted trace inspection.
- Agent catalog and add-specialist form.
- Project list, search, status, progress, and conversation opening.
- Knowledge library, filters, upload, remove, and indexed count.
- Settings for runtime, sync, memory, citations, network policy, approvals, and reset.
- Command palette and keyboard shortcuts.
- Responsive sidebar, team panel, modals, and drawers.

The UI uses stable dimensions, clear focus states, explicit status labels, and narrow-screen overlays. Fresh desktop and mobile screenshots are written by `qa:visual`; older screenshots at 390, 720, 1024, and 1440 pixels remain design references.

## 15. Architectural Alternatives

### 15.1 Why SQLite And Not A Cloud Database

Chosen: built-in SQLite.

Alternatives:

- PostgreSQL.
- MongoDB.
- Browser-only storage.
- In-memory server state.

Reason:

The project is local, single-user, and needs durable state without deployment. SQLite provides transactions, indexes, and file persistence with no external service. Browser-only storage cannot support durable workflow history or server-side knowledge retrieval. In-memory state loses all runs and source chunks on restart.

### 15.2 Why A Snapshot And Not Fully Normalized Tables

Chosen: one versioned workspace snapshot plus focused run/chunk tables.

Alternative: normalize every domain entity immediately.

Reason:

The product model is still changing. Snapshot persistence keeps the first durable boundary small. Workflow runs and knowledge chunks are independent server behaviors and therefore receive their own tables.

### 15.3 Why `node:sqlite`

Alternatives:

- `better-sqlite3`.
- Prisma.
- A database server.

Reason:

The built-in avoids native package installation and extra migration machinery. The accepted tradeoff is dependence on a newer Node runtime.

### 15.4 Why SSE And Not WebSockets

Reason:

The server emits one-way progress and tokens. SSE maps directly to that use case, works through ordinary HTTP, and is easy to test by parsing the response. WebSockets would be more appropriate for collaborative editing, interactive terminal streams, or bidirectional agent commands.

### 15.5 Why Proposals And Not Immediate Writes

Reason:

Coding assistance requires review. Immediate writes make it too easy to overwrite a user change or apply an outdated plan. Hashes create a clear optimistic concurrency boundary.

### 15.6 Why Path Containment And Not Docker

Reason:

The current application reads and proposes text files. Docker adds installation, process lifecycle, resource policy, and networking complexity. Path validation solves the immediate repository boundary. It must not be represented as a secure code-execution sandbox.

### 15.7 Why Lexical Retrieval And Not Embeddings

Reason:

The app must run without external services. Deterministic lexical search is testable and sufficient for a small curated library. Embeddings are a quality improvement, not a prerequisite for proving ingestion, retrieval, and citation flow.

### 15.8 Why Visible Role Orchestration And Not An Agent Framework

Reason:

CrewAI, AutoGen, LangGraph, and similar frameworks provide useful agent abstractions, but an external framework would not by itself solve this product's durable UI protocol, provider selection, repository approval boundary, trace persistence, or execution limits. It would add dependency and lifecycle complexity before the product contract is stable.

The selected approach is one server-owned model/tool loop with visible coordinator, researcher, engineer, and reviewer responsibilities. This proves the division-of-labor interaction and persists the run as one auditable unit. The tradeoff is that it does not provide independent agents, isolated processes, separate model sessions, or parallel tool execution.

### 15.9 Why A Durable Run Record And Not A Queue

Reason:

A queue is required for unattended scheduling and retries, but not for proving streamed workflow behavior. Persisted run state gives immediate user value and creates a foundation for a future worker.

### 15.10 Why A Server Model Proxy

Reason:

The API key cannot be placed in browser code. The server resolves Ollama, OpenAI, or another compatible endpoint and reuses one Chat Completions and SSE contract. This permits a local zero-cost verification path without branching the frontend protocol.

Provider-specific SDKs would expose more vendor-specific features, but they would create separate request, error, timeout, normalization, and test paths before the product needs those differences.

### 15.11 Why Bounded Failure Awareness And Not A Full Availability Platform

Source reference:

- _亿级流量系统架构设计与实战_, Chapter 3, pages 141-178, "通用的服务可用性治理手段".

Chosen:

- Request IDs.
- Separate liveness and readiness.
- A real database readiness probe.
- Client abort propagation.
- One provider deadline.
- Durable cancellation on disconnect.
- Guarded SSE writes.

Rejected for now:

- Kafka, Redis Streams, or a durable job queue.
- Distributed rate limiting.
- Circuit breakers.
- Automatic provider retry and fallback.
- Service mesh and distributed tracing.

Reason:

Each rejected control solves an observed failure mode only when the system has the supporting conditions:

- A queue needs workers, delivery state, lease renewal, retry ownership, and dead-letter handling.
- A circuit breaker needs enough calls to tune failure thresholds and a defined fallback behavior.
- Retries need idempotency and cost policy; blindly retrying model calls can duplicate spend and output.
- Distributed rate limiting needs shared counters and traffic limits.
- Tracing needs collectors, sampling, storage, and a cross-service path.

The selected controls target current failures without pretending those larger capabilities exist. The tradeoff is that this is a better-behaved local process, not a fault-tolerant service.

### 15.12 Why Server Sessions And Not Browser-Stored JWTs

Chosen:

- Random opaque tokens issued by the server.
- A hash of the session token and CSRF token stored in SQLite.
- An HttpOnly `SameSite=Strict` session cookie.
- Session expiry and explicit revocation through logout.
- Workspace membership checked on each workspace-scoped request.

Alternatives:

- JWT in `localStorage`.
- A password header or API key stored in the browser.
- A hosted identity provider added before local roles were defined.
- A full auth framework for a small same-origin application.

Reason:

Opaque sessions are straightforward to revoke and do not require the browser to hold a reusable credential in JavaScript-readable storage. The existing Express API already owns all durable writes, so cookie validation, CSRF validation, membership lookup, and owner guards fit one request middleware path. JWT would add signing and refresh-token complexity while making immediate revocation harder for this application.

Tradeoff:

The current custom layer is intentionally small. It does not yet include MFA, password reset, invitations, SSO, session-management UI, or shared rate-limit state. A production identity review is still required before exposing the app to untrusted public users.

## 16. Bug And Problem History

The project encountered implementation, interaction, security, testing, and environment issues. The important ones are recorded here so later work does not accidentally repeat them.

### 16.1 Environment And Workflow

| ID  | Problem                                                                                                                        | Resolution                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| E01 | Bash commands attempted to start WSL, which is unavailable on this machine.                                                    | Used native PowerShell for all commands.                                                                                  |
| E02 | The project is not a Git worktree, so normal diff history is unavailable.                                                      | Maintained this report and `IMPLEMENTATION_LOG.md` as the operation record.                                               |
| E03 | A multi-file patch failed because one context block no longer matched.                                                         | Re-read the target sections and applied smaller patches. The failed operation was atomic and did not leave partial edits. |
| E04 | Vite reported a chunk over the 500 KiB advisory threshold at this historical checkpoint.                                       | Later resolved by lazy-loading the main product surfaces; the current build emits 32 chunks with no large-chunk warning.  |
| E05 | A headless Edge QA profile was created inside the workspace. Vite watched it and crashed with `EBUSY` while reading `Cookies`. | Removed the old workspace profiles and moved each visual-QA profile to the operating-system temporary directory.          |
| E06 | Several integration-pass reads accidentally selected the unavailable Bash/WSL wrapper again.                                   | Re-ran every read natively in PowerShell and recorded the repeated environment mistake.                                   |

### 16.2 Persistence And Hydration

| ID  | Problem                                                                         | Resolution                                                   |
| --- | ------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| P01 | Workspace state disappeared or could not be shared because it was browser-only. | Added SQLite snapshots and server synchronization.           |
| P02 | Concurrent saves could overwrite newer state.                                   | Added optimistic revisions and `409` conflicts.              |
| P03 | A reload could replace unsaved local work with an older server snapshot.        | Added dirty metadata, recovery save, and conflict reporting. |
| P04 | Base64 image data could exceed browser storage.                                 | Stripped data URLs from persisted conversation state.        |
| P05 | A pending assistant message could remain indefinitely after reload.             | Normalized pending messages to an interrupted state.         |

### 16.3 Artifact And Repository

| ID  | Problem                                                      | Resolution                                                                                                |
| --- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| R01 | The review drawer used hard-coded fixture files.             | Loaded artifact paths from the repository and used generated content only as fallback.                    |
| R02 | Apply changed no files.                                      | Implemented proposal, approval, hash check, temp write, rename, and apply.                                |
| R03 | A stale proposal could overwrite a file edited after review. | Stored and rechecked baseline hashes.                                                                     |
| R04 | A caller could apply without approval.                       | Required explicit `approved: true`.                                                                       |
| R05 | A proposal from one workspace could be used by another.      | Scoped proposal lookup and apply by workspace ID.                                                         |
| R06 | Traversal and protected files were not clearly blocked.      | Added relative-path normalization, root containment, protected segments, symlink checks, and file limits. |

### 16.4 Knowledge

| ID  | Problem                                                                  | Resolution                                                                               |
| --- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| K01 | Upload rows were marked indexed by a timer without server chunks.        | Set indexed state only after successful ingestion.                                       |
| K02 | Chat did not search knowledge or pass chunks to the model.               | Added retrieval before the request and knowledge injection in demo/live runtime prompts. |
| K03 | Seed library rows claimed indexed status without searchable content.     | Added seeded text, idempotent indexing, and status synchronization from actual results.  |
| K04 | A test expected a source-name match to disappear after body replacement. | Changed the assertion to verify old-body removal and new-body retrieval.                 |

### 16.5 Workflow And Runtime

| ID  | Problem                                                           | Resolution                                                            |
| --- | ----------------------------------------------------------------- | --------------------------------------------------------------------- |
| W01 | Workflow history was not exposed in the product.                  | Added history API loading and a run-history modal.                    |
| W02 | Workflow request omitted the workspace header.                    | Added shared workspace headers.                                       |
| W03 | Chat and workflow async handlers referenced an undeclared `next`. | Declared the Express parameter and returned after validation failure. |
| W04 | Edited workflow steps could be ignored.                           | Sent and validated the current definition with the run request.       |
| W05 | A second workflow run could start concurrently.                   | Added running guards in the UI.                                       |
| W06 | Solo runs could show team labels.                                 | Persisted and derived run options per conversation.                   |
| W07 | An edited workflow could retain an unrelated prior result.        | Cleared the active run when the definition was saved.                 |

### 16.6 Availability And Failure Paths

| ID  | Problem                                                                                                         | Resolution                                                                                                             |
| --- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| F01 | Readiness was effectively hardcoded and could report ready after SQLite failure.                                | Added a `SELECT 1` probe, split liveness from readiness, and returned `503` on failure.                                |
| F02 | Requests, errors, and stream events could not be correlated.                                                    | Added validated/generated request IDs to headers, JSON payloads, and SSE metadata.                                     |
| F03 | A disconnected stream did not stop in-process execution.                                                        | Bound request abort and response close to an abort signal and propagated it through runtime sleeps and loops.          |
| F04 | A live provider request had no deadline.                                                                        | Added a clamped `TANDEM_MODEL_TIMEOUT_MS` deadline combined with the client signal.                                    |
| F05 | A disconnected workflow could remain `running` or be labeled as a generic failure.                              | Added durable `cancelled` step/run states and persisted cancellation.                                                  |
| F06 | SSE writes could occur after the response had ended.                                                            | Added a response-state guard to the shared send path.                                                                  |
| F07 | The agent-cancellation API was not connected to visible chat or workflow Stop controls.                         | Added Stop actions that abort the browser stream and request cancellation of the linked server run.                    |
| F08 | A stopped or replaced stream could still apply late events to the current UI.                                   | Added per-run generation identifiers and ignored callbacks that no longer own the active run.                          |
| F09 | Workflow cancellation needed the linked agent run rather than the workflow definition identifier.               | Captured `agentRunId` from stream metadata and used it for the cancellation request.                                   |
| F10 | Cancelled messages, tasks, steps, tools, and runs could be shown as failures or remain visually active.         | Added distinct terminal-state precedence and presentation for every run surface.                                       |
| F11 | Runs, steps, and tool traces could remain `running` after the process that owned them had restarted.            | Added transactional startup reconciliation that closes interrupted records with explicit cancellation/failure reasons. |
| F12 | Session middleware ran before compiled static files, so `GET /` returned `401` JSON instead of the login shell. | Mounted `dist` and the SPA fallback before API session middleware and added a public-shell regression test.            |

### 16.7 Live Runtime And Trace UI

| ID  | Problem                                                                                                                                                            | Resolution                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| W08 | Live mode depended only on `OPENAI_API_KEY` and a hardcoded OpenAI endpoint.                                                                                       | Added explicit provider, model, base URL, key, tool, and vision configuration for Ollama, OpenAI, and compatible providers. |
| W09 | Workflow history referenced an undefined frontend value and could break the history view.                                                                          | Removed the undefined dependency and derived runtime details from the selected run and persisted trace.                     |
| W10 | The workflow UI displayed a hardcoded duration.                                                                                                                    | Used the actual `durationMs` from live execution and retained scripted timing only for demo mode.                           |
| W11 | Settings could show a connected runtime while the provider was unreachable.                                                                                        | Made the UI derive configured, reachable, and unreachable state from the server readiness response.                         |
| W12 | Reopening an artifact with an existing `proposalId` created a duplicate proposal.                                                                                  | Reused the persisted proposal when the artifact already had one.                                                            |
| W13 | Persisted tool traces had no browser surface.                                                                                                                      | Added the agent-trace drawer with tool arguments, results, status, sequence, and timing.                                    |
| W14 | The new trace drawer had no responsive layout.                                                                                                                     | Added trace modal, tool-entry, text-block, and narrow-screen styles.                                                        |
| W15 | The Code Drawer requested 200 audit events although the API caps list queries at 100, so the request returned `400` and linked proposal lifecycles appeared empty. | Aligned the drawer with the 100-event contract and verified linked proposal audits in the browser flow.                     |

Stage 4 selected request-bound abort, stream generation ownership, and startup reconciliation instead of a durable job system. That choice fits the current single-process runtime: the server can stop work it owns, the browser can reject stale callbacks, and a restart can mark unrecoverable work honestly. Resuming a restarted run would require durable checkpoints, idempotent side effects, worker leases, and delivery acknowledgement; none of those contracts exist yet. UI-only cancellation was rejected because it would hide a live server run, and automatic restart continuation was rejected because it would risk repeating tool calls without a recovery protocol.

### 16.8 Input And Accessibility

| ID  | Problem                                                                                                                                                | Resolution                                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | Large or excessive attachments had no clear boundary.                                                                                                  | Added composer count and file-size validation with feedback.                                                                                   |
| A02 | Large attachment content could destabilize persistence.                                                                                                | Removed binary data from serialized workspace state.                                                                                           |
| A03 | Small-screen overlays and controls required careful layout behavior.                                                                                   | Retained responsive breakpoints and added a reproducible visual check using real mobile device metrics and overflow assertions.                |
| A04 | Global `Ctrl+K` and `Ctrl+N` shortcuts remained active while a modal was open, allowing overlay stacking or a hidden new-task action.                  | Guarded both global shortcuts on the presence of an open `aria-modal` dialog and added browser regression coverage.                            |
| A05 | Dialog autofocus was deferred with `requestAnimationFrame`, creating a race where a browser assertion could inspect the open modal before focus moved. | Moved initial focus into `useLayoutEffect`, removed the deferred frame, and verified initial focus plus focus restoration in the browser flow. |

### 16.9 Authentication And Identity

| ID  | Problem                                                                                                           | Resolution                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| I01 | Existing browser storage could still point at legacy anonymous workspace IDs after authentication was introduced. | Added session restoration, first-account legacy workspace claiming, starter-workspace provisioning, and membership-based selection. |
| I02 | A module-scope workspace client could retain the previous workspace ID after switching workspaces.                | Constructed the client inside the authenticated workspace component from the selected workspace ID.                                 |
| I03 | Expired or revoked sessions could appear as generic API failures.                                                 | Added a shared authentication-expiry event and returned the shell to sign-in with a clear message.                                  |
| I04 | The sidebar displayed hardcoded user and workspace identity.                                                      | Replaced static values with the authenticated user, selected workspace, and membership role.                                        |
| I05 | Nullable proposal or artifact content could break assumptions in the review drawer.                               | Normalized nullish content before editing, diffing, and rendering.                                                                  |
| I06 | Visual QA assumed it could open an anonymous workspace.                                                           | Added unique-account registration, starter-workspace verification, and authenticated session reuse during layout checks.            |
| I07 | An incorrectly nested Sidebar popover broke the authenticated build.                                              | Re-read the JSX boundary and corrected the workspace/account popover nesting.                                                       |
| I08 | Desktop-to-mobile resizing could leave the team drawer in an inconsistent state.                                  | Reset the responsive overlay state when the layout crossed the mobile breakpoint.                                                   |
| I09 | Windows could retain locks on a temporary Edge profile after visual QA.                                           | Made profile cleanup best effort while preserving screenshot and layout failures.                                                   |

### 16.10 Open Problems

These were the known Stage 8 limitations, not hidden defects. They are
preserved as history; the current boundary ledger is
[production-runtime-upgrade/15-PRODUCTION-HARDENING-BACKLOG.md](production-runtime-upgrade/15-PRODUCTION-HARDENING-BACKLOG.md).

- Accounts and owner/viewer authorization exist, but MFA, email verification, password reset, invitations, SSO, and session-management UI do not.
- Rate-limit counters are process-local, and only `owner` and `viewer` roles exist.
- Viewer write suppression, read-only hydration, mutation-control enforcement, owner member management, and owner-only activity/usage views are implemented.
- Repository proposals and their lifecycle are durable. The Code Drawer displays history, quota, rejection, expiry/failure states, and linked owner-only audit events; viewers remain read-only.
- Multi-file apply is not a complete filesystem transaction.
- Live provider requests have a deadline but no retry or fallback policy.
- Workflows do not run on a schedule.
- Explicit chat/workflow cancellation and startup terminal-state reconciliation are implemented. Interrupted runs are closed rather than resumed, and there is no durable queue, retry policy, or scheduled continuation.
- Team execution uses four sequential process-isolated specialists. It does not provide parallel execution, crash-resumable workers, or an OS sandbox against a malicious child.
- The model/tool loop is capped at five rounds and twelve calls and cannot execute programs or terminal commands.
- At that historical stage, knowledge retrieval used term matching only.
- PDF content is not OCRed.
- The verified `qwen2.5-coder:3b` model is text-only, so images are omitted from its live request.
- The historical bundle needed the later lazy-loading pass.
- Browser regression checks run separately through `qa:visual`. They cover critical proposal and accessibility flows in Edge, but they are not a full cross-browser Playwright E2E suite.

## 17. Verification

### 17.1 Automated API Tests

Command:

```powershell
npm.cmd test
```

Latest result:

```text
tests 35
pass 35
fail 0
```

Coverage:

- Registration, login, session restoration, logout revocation, and CSRF enforcement.
- Owner/viewer workspace authorization and independent public/authenticated rate limits.
- Audit and usage records.
- Health reporting and truthful repository boundary.
- Liveness, database readiness failure, and request correlation.
- Workspace create, read, update, conflict, invalid identity, isolation, and deletion.
- Knowledge ingestion, replacement, search, deletion, and isolation.
- Workflow SSE events, durable step state, completed history, and workspace validation.
- Workflow disconnection and durable `cancelled` state.
- Startup recovery of interrupted workflow, agent, step, and tool records.
- Public production shell delivery with workspace APIs remaining authenticated.
- Repository tree/read/search, traversal rejection, and protected paths.
- Proposal restart durability, approval, cross-workspace rejection, protected edits, successful apply, and stale rejection.
- Chat workspace validation, event sequence, artifact event, and reference inclusion.
- Live provider timeout, abort propagation, and correlated SSE error.
- Ollama tool-shaped JSON execution, persisted tool traces, and malformed tool-intent rejection.
- Four process-isolated specialists, distinct PIDs, three ordered handoffs, per-role model routing, parent-only tool authority, forced worker crash handling, cancellation, and child secret isolation.
- Asynchronous repository-tree traversal, mtime-keyed directory-cache reuse,
  in-flight rebuild coalescing, and directory-link containment.
- Complete SSE frame writes, slow-client buffer destruction, fragmented
  provider-stream parsing, early Synthesizer deltas, and bounded worker
  cancellation.

### 17.2 Production Build

Command:

```powershell
npm.cmd run build
```

Latest result:

```text
1849 modules transformed
dist/assets/index-BKM1iWid.css  114.37 kB
dist/assets/index-BdW9MgkM.js   589.34 kB
```

At this historical checkpoint, the build succeeded while reporting a
bundle-size warning above 500 KiB. Later lazy loading resolved it.

### 17.3 Manual Product QA

The implementation was exercised through the workspace UI and API:

- Account registration, login, session restoration, workspace switching, role display, and sign-out.
- Chat streaming and task transitions.
- Real local Ollama inference with repository tool activity.
- Image attachment and preview.
- Artifact review, proposal history, quota, two-step rejection, approval, apply, linked lifecycle audit, expiry state, and stale conflict.
- Knowledge upload, search, source removal, and chat references.
- Workflow edit, model-backed run, completion, history, and trace inspection.
- Restart reconciliation of interrupted run history.
- Specialist and project creation.
- Settings, focus restoration, and reset.
- Command palette keyboard navigation and modal shortcut isolation.
- Sidebar and team panels at mobile and desktop widths.

The final smoke pass uses the running local app and API health check.

During live verification, `/api/health`, `/api/health/live`, and `/api/health/ready` each returned HTTP `200` with a request ID. The readiness response reported `status: "ready"`, `mode: "live"`, `provider.provider: "ollama"`, `provider.model: "qwen2.5-coder:3b"`, `provider.supportsTools: true`, `provider.supportsVision: false`, `provider.health: "configured"`, `checks.database: "up"`, and schema version `4`.

A verified run (`06093518-d443-4030-8bb9-13f25c0cf067`) completed through the real Ollama runtime in workspace `local-verification20261202`. It called the `repository_tree` tool, persisted the agent run and a completed tool trace, and identified the `scripts`, `server`, and `src` directories.

### 17.4 Browser And Accessibility QA

Command:

```powershell
$env:TANDEM_APP_URL="http://127.0.0.1:8787"; npm.cmd run qa:visual
```

The command requires a running local app and Microsoft Edge. It defaults to the compiled app URL `http://127.0.0.1:8787`; `TANDEM_APP_URL` selects another target such as the Vite development server on port `5173`. It launches a headless Edge instance with a temporary OS profile, connects through the DevTools protocol, applies emulated device metrics, and writes fresh screenshots.

Using `Emulation.setDeviceMetricsOverride` matters because a narrow desktop window is not the same as a mobile device viewport. The previous manual screenshot pass could produce a misleading result when only the window bounds changed.

The check registers a unique test account, verifies starter-workspace provisioning, and reuses the authenticated session for both viewports. It no longer shortcuts the sign-in boundary. The expanded flow creates a pending proposal, checks repository quota and a linked audit event, confirms rejection with two clicks, creates a second proposal, approves and applies it, then verifies persisted applied/rejected cards and their lifecycle audits.

The same run verifies initial dialog focus, Escape close and trigger focus restoration, `Ctrl+K`/`Ctrl+N` suppression while Settings and the Code Drawer are open, and command-palette Arrow/Home/End/Enter navigation.

Latest result:

```text
authenticated setup: unique account registered, starter workspace selected

proposal lifecycle: pending quota/audit, two-click rejection, approval, apply, applied/rejected history
accessibility: dialog focus, Escape restoration, shortcut isolation, command navigation

desktop: viewport 1440, document 1440
topbar, conversation, user bubble, artifact card, and composer inside viewport
code history drawer: 1412 px wide and contained

mobile: viewport 390, document 390
conversation: left 14, right 376
user bubble: left 36, right 376
artifact card: left 49, right 376
composer: left 9, right 381
code history drawer: 376 px wide and contained
no clipping or horizontal overflow
```

Outputs:

- `tandem-final-1440.png`
- `tandem-final-390.png`
- `tandem-code-history-1440.png`
- `tandem-code-history-390.png`

The check fails on a missing required surface, incomplete proposal state, missing linked audit evidence, wrong process or handoff counts, failed keyboard behavior, a negative or out-of-viewport box, zero width, or a document wider than the emulated viewport. It complements the API suite and covers the critical proposal, process-isolation, and dialog flows. It is still a focused Edge DevTools regression script rather than a cross-browser Playwright suite or security test.

### 17.5 Performance And Stress Verification

Commands:

```powershell
node --check scripts\stress-api.mjs
npm.cmd run bench:quick
npm.cmd run bench
npm.cmd run stress
```

The harness starts the API and k6 as separate child processes and uses a
temporary SQLite database, authenticated user/workspace, and 576-file
repository fixture. Closed-loop tests identify short-window peak throughput.
Open-loop constant-arrival-rate tests are the authoritative capacity boundary
because they preserve offered load during overload.

Latest measured results:

| Scope                                         | Stable result                                    | Failure boundary                                      |
| --------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------- |
| Liveness, 30-second open loop                 | 4,500 requests/second, p99 18.7 ms, zero dropped | 4,750 requests/second, 311 dropped, p99 113.1 ms      |
| Liveness, short closed loop                   | 6,474.4 requests/second at 100 VUs and 4 seconds | 6,400 VUs collapsed under connection admission        |
| Readiness                                     | About 3,500 requests/second                      | Latency and network errors rise at higher concurrency |
| Authenticated session                         | About 2,570 requests/second                      | Closed-loop only in the recorded sweep                |
| Workspace JSON                                | 900 requests/second, p99 19 ms, zero dropped     | 1,000 target, p99 180.5 ms, 89 dropped                |
| Repository tree before the async/cache change | 50 requests/second, p99 63.2 ms, zero dropped    | 60 target, p99 1,089.4 ms                             |

The API process reaches about one CPU core while total machine CPU remains near
22 to 25 percent. This is a single API process ceiling, not the limit of the
16-logical-CPU host. The first bottleneck is HTTP connection admission, not
the whole host. Multi-core clustering is deferred because SQLite ownership,
rate-limit counters, active-run registry, and cancellation routing are
process-local. The current tree path sustained 399.9 successful
requests/second at a 400/s target after asynchronous traversal and the
directory-metadata cache were added. The full method, alternatives, raw
evidence, and production warnings are in
[PERFORMANCE-AND-STRESS.md](PERFORMANCE-AND-STRESS.md) and
[CONCURRENCY-AND-SSE-VALIDATION.md](CONCURRENCY-AND-SSE-VALIDATION.md).

Agent work is not primarily a short-request workload. The current normal SSE
sweep completed all 8, 16, 32, and 64 streams, but independent health-request
p99 crossed one second at 64 streams. The tested normal-goodput envelope is
therefore 32 streams, where token-interval p99 was 69.3 ms and health p99 was
363.5 ms. At 64 streams, health p99 was 1,024.6 ms. At 128 streams, all streams
still completed, but health p99 rose to 1,884.9 ms and token-interval
p99 to 112.3 ms; that is pressure evidence, not a capacity promise.

### 17.6 Dependency Audit

Command:

```powershell
npm.cmd audit --audit-level=moderate
```

Latest result:

```text
found 0 vulnerabilities
```

The audit covers the installed npm dependency graph at the moderate-or-higher threshold. It is not a substitute for application security review, penetration testing, secret scanning, or runtime isolation.

## 18. Production Boundary

Tandem is a real authenticated local runtime suitable for local use, demonstration, portfolio review, and continued product development. It is not ready for untrusted public users, internet-facing multi-tenant deployment, or real customer repositories.

The historical Stage 8 production backlog was:

1. Add MFA, email verification, password reset, invitations, SSO, secure secret management, and shared rate limiting.
2. Add durable queues, worker leases, retries, checkpoint continuation, resumable streams, and scheduled workflows.
3. Run generated or external code only in an OS-level sandbox and add a real multi-file patch transaction boundary.
4. Add live provider reachability to the readiness policy, then add provider fallback, centralized logs, traces, metrics, alerting, and incident operations.
5. Add cross-browser Playwright E2E, a 30-minute soak, remote-provider streaming capacity, write-heavy contention, multi-process scaling, penetration, and large-repository testing.
6. Evaluate retrieval quality on real data and decide whether to add BM25, embeddings, or reranking.
7. Add backup/restore, PostgreSQL migration, secret rotation, and production runbooks for larger deployments.
8. (Later completed) Split the frontend bundle to remove the bundle-size
   warning.

## 19. Key Files

| File                                              | Responsibility                                                                                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `src/App.tsx`                                     | Workspace state, hydration, sync, chat, workflow, reset, and view wiring                                            |
| `src/types.ts`                                    | Frontend and API domain types                                                                                       |
| `src/data.ts`                                     | Seeded conversations, specialists, projects, workflows, and knowledge content                                       |
| `src/storage.ts`                                  | Versioned localStorage hook, dirty marker, and reset                                                                |
| `src/workspace-client.ts`                         | Typed frontend client for authentication, sessions, CSRF-protected mutations, workspace selection, and durable APIs |
| `src/lib.ts`                                      | SSE parser, file conversion, and knowledge text reading                                                             |
| `src/components/WorkspaceView.tsx`                | Conversation and composer surface                                                                                   |
| `src/components/Sidebar.tsx`                      | Authenticated shell navigation, workspace switcher, role display, account menu, and sign-out                        |
| `src/components/CodeDrawer.tsx`                   | Repository proposal review, history, quota, rejection, audit, approval, and apply workflow                          |
| `src/components/LibraryView.tsx`                  | Knowledge upload, search, and list surface                                                                          |
| `src/components/WorkflowsView.tsx`                | Workflow editor, execution, and history                                                                             |
| `src/components/SettingsModal.tsx`                | Runtime, sync, policy, and reset controls                                                                           |
| `server/app.mjs`                                  | Express API and SSE orchestration                                                                                   |
| `server/auth.mjs`                                 | scrypt password hashing, opaque server sessions, cookies, CSRF validation, and authorization middleware             |
| `server/migrations.mjs`                           | Versioned schema migrations for identity, membership, audit, production metadata, and lifecycle fields              |
| `server/provider.mjs`                             | Provider configuration, bounded health probe, and Chat Completions normalization                                    |
| `server/database.mjs`                             | SQLite snapshots, workflow/agent runs, traces, proposals, chunks, and retrieval                                     |
| `server/repository.mjs`                           | Contained repository tools and proposal apply                                                                       |
| `server/runtime.mjs`                              | Demo/live chat, bounded tool loop, workflow streams, and trace hooks                                                |
| `server/multi-agent-orchestrator.mjs`             | Four-role process orchestration, parent-owned model/tool authority, handoffs, persistence, and team SSE             |
| `server/agent-worker.mjs`                         | Isolated child-process entrypoint and bounded specialist model loop                                                 |
| `server/api-*.test.mjs`                           | Domain-split API integration suites for auth, chat, team/DAG, workers, operations, knowledge, repository, and provider contracts |
| `scripts/visual-qa.mjs`                           | Headless Edge proposal lifecycle, accessibility, desktop/mobile containment, and screenshot regression check        |
| `scripts/stress-api.mjs`                          | Temporary API, authenticated fixture, k6 orchestration, process sampling, and capacity result normalization         |
| `scripts/load/api-load.js`                        | Closed-loop and constant-arrival-rate k6 scenarios                                                                  |
| `scripts/load/process-sampler.ps1`                | API and load-generator CPU/RSS sampling                                                                             |
| `PROJECT_DOCUMENTATION/PERFORMANCE-AND-STRESS.md` | Capacity method, raw results, bottleneck evidence, defects, and limitations                                         |

## 20. Reproduction

```powershell
npm.cmd install
Copy-Item .env.example .env
ollama pull qwen2.5-coder:3b
ollama serve
npm.cmd run dev
```

Open:

- `http://127.0.0.1:5173`
- `http://127.0.0.1:8787/api/health`

Create an account on first launch. Registration signs the account in, provisions a starter workspace, and scopes durable workspace data to the authenticated membership. If the database already contains legacy anonymous workspaces, the first account created can claim them during the one-time migration path.

Run checks:

```powershell
node --check scripts\visual-qa.mjs
node --check scripts\stress-api.mjs
npm.cmd test
npm.cmd run build
npm.cmd run bench:quick
npm.cmd run qa:visual
npm.cmd audit --audit-level=moderate
```

The checked-in `.env.example` selects Ollama. Set `TANDEM_MODEL_PROVIDER=demo` for deterministic offline operation. For OpenAI, set `TANDEM_MODEL_PROVIDER=openai`, `TANDEM_MODEL=gpt-4.1-mini`, `TANDEM_MODEL_BASE_URL=https://api.openai.com/v1`, and `TANDEM_MODEL_API_KEY`. Other compatible servers use the same fields with `TANDEM_MODEL_PROVIDER=compatible`.

## 21. Conclusion

Tandem is a vertical product slice rather than a collection of disconnected screens. Conversations, real local inference, bounded repository tools, streaming events, specialist roles, task plans, artifacts, workflow runs, agent traces, knowledge retrieval, repository proposals, persistence, and review controls connect through one coherent local architecture.

The most important engineering decision was to make each visible claim truthful:

- Persistence is durable.
- Accounts, server sessions, CSRF checks, and workspace membership authorize access; a workspace ID is only a resource selector.
- The verified live path performs model inference and repository tool calls.
- Agent runs and tool traces survive process restarts through SQLite.
- Retrieval reaches actual document chunks.
- Apply changes actual repository files.
- Workflow history and live workflow steps are stored.
- Readiness reflects actual SQLite and provider availability.
- Client disconnects stop in-process streams and persist workflow cancellation.
- Explicit Stop controls cancel active chat/workflow work without allowing late stream events to revive the UI.
- Startup reconciliation closes interrupted records instead of leaving them active or pretending they resumed.
- Live provider calls have a finite deadline.
- Multimodal submission depends on declared model capability.
- Path containment is not called a sandbox.
- Each team role runs in a separate operating-system child process, but the
  four roles execute sequentially under parent authority; this is process
  isolation, not independent autonomy.
- Repository-tree enumeration uses asynchronous filesystem calls and an
  mtime-keyed directory cache; SSE uses complete framed writes, a bounded
  client buffer, and immediate Synthesizer deltas.
- Raw QPS is secondary for an Agent product. Stream completion, first-token
  latency, token-event interval p99, independent health latency, and
  cancellation cleanup describe user-visible behavior more accurately.

Stages 1 through 9 are complete. The application now has an authenticated workspace shell, user/workspace-scoped persistence, server-side authorization, an explicit read-only viewer boundary, owner member management, lazy owner-only audit/usage views, controlled chat/workflow cancellation, startup reconciliation for interrupted records, persisted proposal lifecycle and approval audit, dialog accessibility, authenticated browser regression coverage, real sequential child-process specialists, and measured concurrency boundaries. Stage 8 separates specialist execution into OS processes. Stage 9 makes repository traversal asynchronous, caches directory metadata, hardens SSE framing and backpressure, forwards provider deltas, and measures stream quality under pressure.

The release review keeps the production claim equally explicit. The measured capacity belongs to one Node API process, so Node clustering, shared admission control, remote-provider streaming capacity, write-contention tests, and a 30-minute soak remain unproven. The cluster is deferred until SQLite ownership, rate limiting, run ownership, and cancellation routing have a shared contract. OS-level sandboxing, durable scheduling, resumable workers, provider fallback, shared operational controls, full cross-browser E2E, and public identity hardening are also still required before this local runtime can be treated as a public production service.
