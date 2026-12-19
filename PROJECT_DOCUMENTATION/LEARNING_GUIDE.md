# Tandem Agent Workspace: Learning And Operations Guide

> **Historical guide notice, 2026-12-10:** This guide preserves the Stage 9
> learning record. It still describes the earlier sequential specialist
> runtime, schema version `4`, the old parameter inventory, and the old Vite
> bundle boundary. Those details are historical. For the current architecture,
> parameter inventory, bug record, learning order, and runbook, begin with
> [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md)
> and
> [production-runtime-upgrade/11-LEARNING-GUIDE.md](production-runtime-upgrade/11-LEARNING-GUIDE.md).
> The current runtime uses local SQLite schema version `11` and distributed
> PostgreSQL schema version `5`, bounded parallel DAG execution, authenticated
> workers, durable leases and retries, checkpoint replay and resume, hybrid
> knowledge retrieval, and a fail-closed remote container sandbox. The latest
> aggregate verification discovered 172 backend tests: 163 passed and 9 gated
> tests were skipped. The frontend suite passed 26 tests in 5 files. The final
> audit is in
> [production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md).
>
> **Concurrency addendum, 2026-12-07:** The Synthesizer now consumes
> provider-streamed deltas and the parent forwards them immediately. SSE
> responses use complete framing and a bounded slow-client buffer. Repository
> traversal is asynchronous and cached by directory mtime. The primary
> performance question is now concurrent stream quality and cleanup, not only
> request QPS. See
> [CONCURRENCY-AND-SSE-VALIDATION.md](CONCURRENCY-AND-SSE-VALIDATION.md).

This guide is for someone who wants to understand Tandem deeply enough to
maintain it, explain it in an interview, and run it locally without relying on
memory. It is not a claim that the project is ready for public production.

The most important sentence to remember for this historical stage is:

> Tandem is a working, authenticated local agent workspace with one API process
> and four sequential child-process specialists. It combines a React client,
> an Express API, SQLite persistence, a provider-neutral model boundary, a
> bounded tool loop, and human-approved repository proposals.

The project is original integration work. It uses React, Express, SQLite, Zod,
Lucide, and other open-source libraries, follows public framework documentation,
and was developed with AI assistance. Common patterns are not evidence of a
verbatim copy. The repository, the implementation log, and the tests show how
this particular application was assembled.

## 1. What The Product Actually Does

The user registers or signs in, selects an authenticated workspace, and works
with a server-backed snapshot of projects, tasks, conversations, agents,
workflows, knowledge items, and settings.

The chat path can run in one of two broad modes:

- `demo`: deterministic, scripted output with no model call.
- `live`: a configured model is called through the OpenAI Chat Completions
  shape. The current local configuration uses Ollama and
  `qwen2.5-coder:3b`.

In live chat, the model may call four repository tools:

1. `repository_tree`
2. `repository_search`
3. `repository_read`
4. `repository_propose`

The first three inspect the workspace repository. The fourth creates a review
artifact and a persisted proposal. It does not directly edit a file. A user must
approve the proposal, and the apply endpoint checks approval, workspace
ownership, path containment, and the baseline file hashes before writing.

The team path forks a fresh operating-system process for each role in sequence:
Researcher, Coder, Reviewer, and Synthesizer. The parent API process remains the
trusted controller and owns credentials, provider calls, repository tools,
SQLite, SSE, cancellation, and cleanup. The children exchange explicit persisted
handoffs, but they do not schedule themselves in parallel or retry independently.

### What It Is Not

Do not describe Tandem as any of these without further implementation:

- A public SaaS with enterprise identity, MFA, invitations, or SSO.
- A distributed job platform with leases, durable queues, retries, and
  resumable workers.
- A secure OS sandbox for generated programs.
- A terminal where arbitrary generated code is executed.
- A semantic vector database or a full retrieval platform.
- A multimodal model integration when the configured model cannot accept
  images.
- A production-ready multi-tenant service with distributed rate limiting.

Those distinctions matter. A good engineer does not hide boundaries; they make
the boundaries explicit and test the behavior that actually exists.

## 2. The Configuration And Parameter Inventory

This section covers every application-level environment switch, product
default, request bound, runtime budget, storage limit, and durability setting
that controls behavior. Presentation-only CSS values such as padding, colors,
and breakpoint pixels are intentionally not listed as product parameters.

### 2.1 Active Local Environment

The active local `.env` uses Ollama. No API secret is required for that setup:

```dotenv
TANDEM_MODEL_PROVIDER=ollama
TANDEM_MODEL=qwen2.5-coder:3b
TANDEM_MODEL_BASE_URL=http://127.0.0.1:11434/v1
PORT=8787
TANDEM_DATA_DIR=
TANDEM_MODEL_TIMEOUT_MS=120000
TANDEM_LOG_REQUESTS=0
```

The active `.env` may differ from `.env.example`. Never publish a real
`TANDEM_MODEL_API_KEY` or `OPENAI_API_KEY`.

### 2.2 All Environment Variables

| Variable                              | Default or behavior                       | Important constraint                                                                                           |
| ------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `HOST`                                | `127.0.0.1`                               | Blank falls back to the default                                                                                |
| `PORT`                                | `8787`                                    | Must be a usable numeric TCP port                                                                              |
| `NODE_ENV`                            | unset                                     | `production` enables production cookie, HSTS, and CORS behavior                                                |
| `OPENAI_API_KEY`                      | empty                                     | Legacy key fallback; explicit provider variables are preferred                                                 |
| `OPENAI_MODEL`                        | `gpt-4.1-mini`                            | Legacy model fallback when the provider is OpenAI                                                              |
| `TANDEM_MODEL_PROVIDER`               | `demo`, unless a legacy OpenAI key exists | `demo`, `ollama`, `openai`, or `compatible`                                                                    |
| `TANDEM_MODEL`                        | Provider-specific                         | Ollama defaults to `qwen2.5-coder:3b`; OpenAI defaults to `gpt-4.1-mini`; compatible defaults to `local-model` |
| `TANDEM_MODEL_BASE_URL`               | Provider-specific                         | Must resolve to an HTTP(S) Chat Completions endpoint                                                           |
| `TANDEM_MODEL_API_KEY`                | empty                                     | Required for OpenAI; optional for providers that do not authenticate                                           |
| `TANDEM_MODEL_VISION`                 | Name-based detection                      | `1` or `true` enables image submission; `0` or `false` disables it                                             |
| `TANDEM_MODEL_TIMEOUT_MS`             | `120000`                                  | Clamped to `10..300000` ms                                                                                     |
| `TANDEM_DATA_DIR`                     | `server/data`                             | Blank uses the repository's default data directory                                                             |
| `TANDEM_LOG_REQUESTS`                 | off                                       | Exactly `1` enables one structured completion log per API request                                              |
| `TANDEM_TRUST_PROXY`                  | off                                       | Exactly `1` enables Express trust-proxy behavior                                                               |
| `TANDEM_PUBLIC_RATE_LIMIT_PER_MINUTE` | `120`                                     | Clamped to `10..10000`                                                                                         |
| `TANDEM_RATE_LIMIT_PER_MINUTE`        | `600`                                     | Clamped to `30..10000`                                                                                         |
| `TANDEM_ALLOWED_ORIGINS`              | empty                                     | Comma-separated CORS allowlist                                                                                 |
| `TANDEM_CORS_ORIGINS`                 | empty                                     | Alias used when the previous variable is absent                                                                |
| `TANDEM_ADMIN_EMAILS`                 | empty                                     | Comma-separated allowlist for `/api/metrics`                                                                   |
| `TANDEM_OPERATOR_EMAILS`              | empty                                     | Alias used when the previous variable is absent                                                                |
| `TANDEM_SESSION_HOURS`                | `168`                                     | Clamped to `1..720` hours                                                                                      |
| `TANDEM_COOKIE_SECURE`                | Production default                        | `1` or `true` forces Secure cookies; `0` or `false` disables them                                              |
| `TANDEM_REPOSITORY_MAX_FILES`         | `1000`                                    | Clamped to `10..100000` files                                                                                  |
| `TANDEM_REPOSITORY_MAX_BYTES`         | `52428800` bytes                          | Clamped to `1 MiB..10 GiB`                                                                                     |
| `TANDEM_HOUSEKEEPING_INTERVAL_MS`     | `3600000`                                 | Clamped to `60000..86400000` ms                                                                                |
| `TANDEM_SHUTDOWN_TIMEOUT_MS`          | `10000`                                   | Clamped to `1000..60000` ms                                                                                    |
| `TANDEM_WORKFLOW_RETENTION_DAYS`      | `90`                                      | Clamped to `1..3650` days                                                                                      |
| `TANDEM_AGENT_RETENTION_DAYS`         | `90`                                      | Clamped to `1..3650` days                                                                                      |
| `TANDEM_KNOWLEDGE_RETENTION_DAYS`     | `30`                                      | Clamped to `1..3650` days                                                                                      |
| `TANDEM_PROPOSAL_RETENTION_DAYS`      | `90`                                      | Clamped to `1..3650` days                                                                                      |
| `TANDEM_AUDIT_RETENTION_DAYS`         | `365`                                     | Clamped to `1..3650` days                                                                                      |
| `TANDEM_USAGE_RETENTION_DAYS`         | `365`                                     | Clamped to `1..3650` days                                                                                      |
| `TANDEM_FAST_TIMING`                  | off                                       | Test-only deterministic timing switch; `1` removes demo step delays                                            |
| `TANDEM_APP_URL`                      | `http://127.0.0.1:8787`                   | Target URL for the visual QA script                                                                            |
| `EDGE_PATH`                           | Auto-detected                             | Optional path to the Edge executable used by visual QA                                                         |

The provider aliases `offline` and `none` resolve to `demo`. A configured live
provider with an invalid URL or a missing OpenAI key resolves to demo mode with
a visible configuration error; it does not silently pretend that inference is
working.

### 2.3 Provider Defaults And Request Shape

| Provider     | Default base URL                       | Default model         |
| ------------ | -------------------------------------- | --------------------- |
| `demo`       | none                                   | `Tandem orchestrator` |
| `ollama`     | `http://127.0.0.1:11434/v1`            | `qwen2.5-coder:3b`    |
| `openai`     | `https://api.openai.com/v1`            | `gpt-4.1-mini`        |
| `compatible` | `http://127.0.0.1:11434/v1` unless set | `local-model`         |

The Researcher, Coder, and Reviewer stages use ordinary bounded responses. The
Synthesizer requests `stream: true` and forwards parsed provider deltas through
the parent to the SSE response. If the provider does not stream, the completed
answer is divided into ordered 18-character fallback events. Tool calls are
added only when tools exist, using `tool_choice: "auto"`. The server translates
provider output into an internal assistant message, including normalized tool
calls and content, so the rest of Tandem remains independent of one vendor.

### 2.4 Product Defaults

The starter settings in the browser model are:

```ts
{
  memory: true,
  citations: true,
  requireApproval: true,
  allowNetwork: true
}
```

`requireApproval` is the important repository safety preference. Approval is
also enforced on the server, so a modified browser cannot bypass it.

`allowNetwork` is currently a product preference, not a complete network
sandbox. Do not tell a user that it prevents every outbound request.

The frontend accepts at most six attachments and at most four MiB per file.
The server independently accepts at most twelve attachment records and at most
250,000 characters for one attachment's `content` field. Client validation is
for user experience; server validation is the authority.

### 2.5 Runtime And Model Budgets

| Control                             | Value                           | Why it exists                                       |
| ----------------------------------- | ------------------------------- | --------------------------------------------------- |
| Model/tool rounds                   | `5`                             | Prevents a model from looping forever               |
| Tool calls per run                  | `12`                            | Bounds repository work and trace growth             |
| Maximum tool result                 | `40000` characters              | Keeps one result from overwhelming context          |
| Repository read sent to model       | `24000` characters              | Preserves context for planning and answer synthesis |
| Maximum workflow steps              | `12`                            | Keeps a request and UI bounded                      |
| Provider probe timeout              | `2500` ms, clamped `100..10000` | Prevents health and readiness checks from hanging   |
| Stored and prompted chat input      | `120000` characters             | Bounds request and persistence cost                 |
| Previous history sent to model      | Last `12` messages              | Limits prompt growth                                |
| Individual history message sent     | `12000` characters              | Prevents one old message dominating a prompt        |
| Knowledge snippets in model prompt  | Maximum `6`                     | Controls retrieval context                          |
| Individual prompt knowledge snippet | `1200` characters               | Controls prompt size                                |
| Image attachments sent              | Maximum `6`                     | Prevents large multimodal prompts                   |
| Non-image filenames announced       | Maximum `8`                     | Keeps omitted-content notices compact               |
| Workflow output retained per step   | `12000` characters              | Preserves durable trace without unbounded rows      |
| Workflow output sent in SSE         | `2000` characters               | Keeps stream events small                           |
| Final workflow summary              | `1900` characters               | Keeps UI summaries readable                         |
| Serialized tool trace               | `64000` characters              | Prevents unbounded database payloads                |
| Trace preview                       | `63500` characters              | Leaves room for truncation metadata                 |
| Provider error detail               | `800` characters                | Avoids leaking or flooding with upstream output     |
| Public error message                | `1000` characters               | Bounds JSON error bodies                            |

### 2.6 Request Validation

The server uses Zod schemas and a shared request parser. Invalid input returns
a `400` with field-level issues; it is not passed through to the model.

| Field or endpoint                    | Allowed range                                                  |
| ------------------------------------ | -------------------------------------------------------------- |
| JSON request body                    | Express limit `3 MiB`                                          |
| Chat message                         | `1..120000` characters                                         |
| Attachments in chat                  | Maximum `12` records                                           |
| Attachment content                   | Maximum `250000` characters                                    |
| Chat history                         | Maximum `30` messages                                          |
| History message content              | Maximum `120000` characters                                    |
| Retrieved knowledge supplied to chat | Maximum `20` snippets                                          |
| Knowledge snippet                    | Maximum `2000` characters                                      |
| Knowledge ingestion content          | `1..250000` characters                                         |
| Proposal path                        | `1..1000` characters                                           |
| Proposal files                       | `1..20` files                                                  |
| Proposed file content                | Maximum `524288` characters                                    |
| Workspace ID                         | `8..64` characters matching `^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$` |
| Display name                         | `2..80` characters                                             |
| Email                                | Maximum `254` characters                                       |
| Registration password                | `12..128` characters                                           |
| Login password                       | `1..128` characters                                            |
| Workspace name                       | `1..120` characters                                            |
| Workflow name                        | `1..180` characters                                            |
| Workflow trigger                     | Maximum `500` characters                                       |
| Workflow step                        | `1..500` characters                                            |
| Workflow steps                       | `1..12` steps                                                  |
| List endpoint limit                  | Usually `1..100`, with a default around `20`                   |
| Request ID                           | `8..120` characters when supplied by a caller                  |

The chat request allows an optional `agentMode` of `team` or `solo` and an
optional `contextMode` of `workspace`, `knowledge`, or `none`. The server
records these options so a solo run is not later rendered as a team run.

### 2.7 Repository Safety And Limits

| Control                                  | Value                       |
| ---------------------------------------- | --------------------------- |
| Maximum readable text file               | `512 KiB`                   |
| Maximum files in one proposal            | `20`                        |
| Proposal lifetime                        | `24 hours`                  |
| Tree traversal budget                    | `800` visited entries       |
| Tree depth                               | `8`                         |
| Minimum search query after normalization | `2` characters              |
| Normalized search query length           | Maximum `200` characters    |
| Repository search API results            | Maximum `100`, default `30` |
| Model `repository_search` results        | Maximum `50`                |

Protected or ignored paths and path segments include `.git`, `.idea`, `.next`,
`.vite`, `dist`, `node_modules`, `server/data`, `.env`, `.env.local`,
`.env.production`, and `package-lock.json`.

Repository paths are normalized relative paths and must stay inside the
workspace repository root. Symlink checks and protected-segment checks reduce
the risk of traversal. This is path containment, not a complete OS sandbox.

### 2.8 Authentication And Security Defaults

| Control                  | Value or behavior                                      |
| ------------------------ | ------------------------------------------------------ |
| Password KDF             | scrypt                                                 |
| scrypt `N`               | `16384`                                                |
| scrypt `r`               | `8`                                                    |
| scrypt `p`               | `1`                                                    |
| scrypt `maxmem`          | `64 MiB`                                               |
| Password salt            | 16 random bytes                                        |
| Derived key              | 64 bytes                                               |
| Session token            | 32 random bytes                                        |
| CSRF token               | 24 random bytes                                        |
| Session cookie           | `tandem_session`, HttpOnly, SameSite Strict            |
| CSRF cookie              | `tandem_csrf`, readable by the client, SameSite Strict |
| Mutation protection      | `X-CSRF-Token` must match the stored CSRF hash         |
| Session lifetime         | 168 hours by default, clamped to 1 to 720 hours        |
| Rate-limit window        | Fixed 60-second window                                 |
| Metrics samples retained | 2000 request-duration samples                          |
| Static asset cache       | One hour                                               |
| `X-Powered-By`           | Disabled                                               |
| HSTS                     | Enabled in production mode                             |

The API uses opaque server-side sessions rather than storing a JWT bearer token
in browser code. The CSRF token is intentionally readable by the client because
it is a double-submit-style protection, not the session credential itself.

### 2.9 Knowledge, Database, And Retention Defaults

| Control                        | Value                  |
| ------------------------------ | ---------------------- |
| Knowledge chunk target         | About `900` characters |
| Knowledge chunk overlap        | `120` characters       |
| Knowledge search limit         | `1..20`, default `6`   |
| Audit listing limit            | `1..200`, default `50` |
| Usage listing limit            | `1..200`, default `50` |
| Workflow and agent run listing | `1..100`, default `20` |
| SQLite busy retries            | `5` attempts           |
| SQLite retry base delay        | `40` ms                |
| SQLite journaling              | WAL                    |
| SQLite foreign keys            | Enabled                |
| Schema version                 | `3`                    |

Retention values are enforced by housekeeping. They control workflow runs,
agent runs, knowledge chunks, repository proposals, audit events, and usage
events. They are not a replacement for a production backup and retention
policy.

## 3. The Architecture In One Page

```text
PowerShell
  |
  +-- Vite dev server on 5173
  |     |
  |     +-- React 19 + TypeScript
  |           localStorage cache and recovery
  |           auth client and CSRF headers
  |           workspace, agents, workflows, library, review UI
  |
  +-- Express API on 8787
        |
        +-- middleware order
        |     static shell (when dist exists)
        |     request ID and security headers
        |     CORS, body size, sessions, CSRF
        |     public and authenticated rate limits
        |
        +-- SQLite workspace store
        |     users, sessions, memberships
        |     versioned workspace snapshots
        |     workflow, agent, tool, knowledge, proposal, audit, usage rows
        |
        +-- RepositoryManager
        |     one repository root per workspace
        |     legacy repository compatibility
        |
        +-- RepositoryService
        |     tree, search, read
        |     proposal lifecycle and apply
        |
        +-- ProviderConfig
        |     demo | ollama | openai | compatible
        |
        +-- MultiAgentOrchestrator
        |     parent-owned credentials, model bridge, and tools
        |     Researcher -> Coder -> Reviewer -> Synthesizer
        |     one isolated child process per role
        |     persisted executions and handoffs
        |
        +-- Runtime
              bounded solo model/tool loop
              workflow and team SSE events
              cancellation, cleanup, run and trace persistence
```

### Why SQLite

SQLite is the right default for this local, single-API-process application. It
provides transactions, foreign keys, WAL concurrency, and durable records
without requiring a database service. PostgreSQL would add operational
complexity before the product has a multi-process deployment, distributed
workers, or a real multi-tenant operations model.

The tradeoff is that SQLite is not a distributed queue or a horizontally
scaled primary database. If Tandem later needs multiple API replicas, durable
work leases, and independent workers, the storage and queue design must change.

### Why Versioned Workspace Snapshots

The UI evolves quickly. A versioned snapshot lets the product persist a broad
workspace shape while still using optimistic revisions to prevent stale
overwrites. Normalizing every project, conversation, task, and UI-only field
into a separate relational schema would have delayed the core agent and
authorization work.

The tradeoff is reportability. Snapshot data is convenient for restoring the
application, but SQL queries across arbitrary nested UI entities are weaker
than they would be with normalized tables.

### Why Browser Cache Plus Server Authority

The server snapshot is the durable authority. `localStorage` provides a fast
restore and a recovery cache for unsaved work. A dirty marker and conflict
handling prevent a normal reload from silently replacing unsaved local changes
with an older server revision.

This is not an offline-first synchronization engine. Conflicts are reported and
the user must resolve the state. A production system would likely need explicit
conflict resolution, more granular operations, and a durable operation log.

### Why SSE

Chat and workflow output are mostly one-way server-to-browser events. SSE is
simpler than WebSockets, works through ordinary HTTP, and makes disconnect
handling explicit. The browser can abort the fetch, the request signal can stop
in-process work, and the server records a cancelled run and trace.

This is not a resumable event bus. There is no event acknowledgment, replay
cursor, or reconnect from the last token. A disconnect cancels the run rather
than resuming it.

### Why Human-Approved Repository Proposals

The model can inspect a workspace and propose complete file content, but it
cannot apply that content by itself. A proposal records paths, content,
expected hashes, expiry, workspace ownership, and lifecycle status. A human
must explicitly approve it. Before apply, the server checks:

1. The caller can access the workspace.
2. The proposal exists and is not expired.
3. The proposal has not already reached a terminal state.
4. Approval was explicitly supplied.
5. The proposed path remains inside the workspace repository.
6. The file has not changed since proposal creation.
7. Staged content can be written and moved into place.

This is safer than giving the model unconditional filesystem access. It is
still not a complete multi-file filesystem transaction. Rollback is best
effort.

### Historical Stage 9: Why Lexical Retrieval

Knowledge search currently uses normalized lexical matching and chunking. It
is deterministic, cheap, easy to test locally, and does not require an
embedding service. It does not understand semantic similarity. BM25,
embeddings, reranking, and a real evaluation corpus are future work.

### Historical Stage 8: Why Four Sequential Child Processes

Visible roles are not sufficient evidence of a multi-agent system. Tandem now
forks one OS process per role so each specialist has a distinct PID, a bounded
role contract, and a failure boundary. The processes remain sequential because
Synthesis depends on all upstream work, and the parent owns credentials,
provider calls, tools, persistence, cancellation, and cleanup.

Worker threads were rejected because they provide less isolation and do not
remove the need for a trusted capability owner. A Node cluster or external
worker fleet is deferred until active-run ownership, cancellation routing, rate
limits, and persistence can be shared safely. The current design is smaller
and more honest than either prompt-only personas or an uncoordinated cluster.

The detailed isolation and concurrency decisions are in
[real-multi-agent-runtime/03-PROCESS-ISOLATION.md](real-multi-agent-runtime/03-PROCESS-ISOLATION.md)
and [CONCURRENCY-AND-SSE-VALIDATION.md](CONCURRENCY-AND-SSE-VALIDATION.md).

## 4. How To Read The Project

Read in dependency order. At each stage, answer the questions before moving on.
The goal is not to memorize every line. The goal is to be able to predict where
a behavior is implemented and what happens when it fails.

### Stage 1: The Shape Of The App

Read:

- `package.json`
- `.env.example`
- `vite.config.ts`
- `README.md`

Questions:

- Which process serves the frontend in development?
- Which process serves the API?
- What is proxied from `5173` to `8787`?
- Which scripts run tests, build, QA, and the compiled server?
- Which dependencies are runtime dependencies and which are development tools?

Exercise:

Run only `npm.cmd run dev:api`. Confirm that the API starts but the app shell
does not exist on `5173`. Then stop it and run the normal `npm.cmd run dev`.
This proves that Vite and Express are separate processes in development.

### Stage 2: Server Boot And Composition

Read:

- `server/index.mjs`
- `server/app.mjs`, especially API composition, middleware order, health, and
  shutdown

Questions:

- Where is `.env` loaded?
- What happens before the HTTP listener starts?
- Why does housekeeping run at startup and on an interval?
- Where are liveness and readiness separated?
- Why is readiness a database query rather than a constant `ok: true`?
- What happens when `SIGINT` arrives?

Mental model:

`index.mjs` is the process owner. It loads configuration, creates the API,
runs housekeeping, listens on a host and port, schedules cleanup, and handles
shutdown. `app.mjs` composes middleware and routes; it should not create
multiple HTTP servers.

Exercise:

Open `http://127.0.0.1:8787/api/health/live` while the API is running. Then open
`http://127.0.0.1:8787/api/health`. Explain why the first can be live while the
second is not ready. The key is that readiness checks SQLite and schema
currency.

### Stage 3: Authentication And Security

Read:

- `server/auth.mjs`
- `server/security.mjs`
- authentication route composition in `server/app.mjs`

Questions:

- How is a password stored without storing the password itself?
- What does the server store for a session?
- Why is the session cookie HttpOnly?
- Why must a mutation send a CSRF header?
- How does a workspace membership become an authorization decision?
- Where does the code distinguish a public health route from an authenticated
  API route?

Exercise:

Register a user in the browser. In the browser developer tools, inspect the
cookie names and response headers. Do not print a real secret. Confirm that the
session cookie is not readable through normal page JavaScript. Then verify that
a mutation without `X-CSRF-Token` receives an error.

### Stage 4: Database And Migrations

Read:

- `server/migrations.mjs`
- `server/database.mjs`
- the migration and workspace snapshot methods in the store

Questions:

- The historical stage asked which schema version was current and how startup
  detected a stale schema. This guide preserves that Stage 9 question for
  context; the current local schema is `11` and the current distributed
  PostgreSQL schema is `5`. How does startup detect a stale schema?
- Which records are durable rows and which records live inside a JSON
  snapshot?
- How are foreign keys and WAL enabled?
- Where are busy retries and transactions used?
- Which records are reconciled on restart?

Exercise:

Use a separate copy of the data directory, not the live one, to inspect schema
versioning. If you use SQLite tooling, remember that the database is in WAL
mode and may have `-wal` and `-shm` files. A casual copy that omits them is not
a guaranteed consistent backup.

### Stage 5: Workspace Repository Boundaries

Read:

- `server/repository-manager.mjs`
- `server/repository.mjs`

Questions:

- Where does a workspace repository root come from?
- What does the special legacy `repositoryKey === "."` mean?
- Why are relative paths normalized before file access?
- Which paths are protected?
- What is the difference between path containment and an OS sandbox?
- How does a proposal detect that a file changed after review?

Exercise:

Trace `RepositoryManager.getForWorkspace()` from a workspace ID to a repository
root. Confirm that a normal new workspace uses
`server/data/repositories/<repositoryKey>`, not the application source root.
Only a legacy workspace with a dot repository key maps to the root checkout.

### Stage 6: Provider Boundary

Read:

- `server/provider.mjs`

Questions:

- What happens when no provider is configured?
- What happens when OpenAI is selected without a key?
- What does the readiness probe request?
- Why does the runtime use an OpenAI-compatible shape rather than vendor
  specific browser code?
- What is the difference between `configured` and `reachable`?

Exercise:

With the API running and Ollama stopped, call `/api/health`. The API can be
ready because SQLite is healthy, while the provider status reports a
configuration or reachability issue. This demonstrates why persistence health
and model health are separate facts.

### Stage 7: The Bounded Agent Runtime

Read:

- `server/runtime.mjs`
- the model/tool loop
- demo and live chat functions
- workflow execution and cancellation paths

Questions:

- What prevents an endless tool loop?
- What prevents a single tool result from consuming unlimited context?
- How is history reduced before the model call?
- How does a tool call become a visible trace row?
- How is a client disconnect propagated into runtime work?
- What states can an agent run, workflow step, and tool call reach?
- Why is there no automatic restart continuation?

Exercise:

Set `TANDEM_MODEL_PROVIDER=demo` and `TANDEM_FAST_TIMING=1` temporarily. Run a
chat and record the SSE event order. Then use Stop. Verify that the durable run
is not left in `running`.

### Stage 8: Frontend Composition

Read:

- `src/App.tsx`
- `src/components/WorkspaceApp.tsx`
- `src/workspace-client.ts`

Questions:

- Where is the authenticated user restored?
- Where does the selected workspace become part of the API client?
- Which state is server snapshot state and which is local UI state?
- What happens on a `409` conflict?
- How does session expiry get converted into a sign-in flow?

Mental model:

`App` owns application-level identity and session restoration. The workspace
component owns a client scoped to the selected workspace. The client supplies
the workspace identity and CSRF header. The workspace shell coordinates views
and persists a snapshot while the server remains authoritative.

Exercise:

Read a single action from button click to API request to database row. Good
candidates are saving a workspace, creating a proposal, or starting a workflow.
Write down each state transition before looking at the next file.

### Stage 9: User-Facing Workspaces

Read:

- `src/components/WorkspaceView.tsx`
- `src/components/AgentPanel.tsx`
- `src/components/CodeDrawer.tsx`
- `src/components/WorkflowsView.tsx`
- `src/components/LibraryView.tsx`
- `src/components/SettingsModal.tsx`

Questions:

- Which controls are disabled for a viewer?
- How does the Code Drawer display the proposal matching the artifact path?
- How does a stale or expired proposal appear?
- How does the trace drawer avoid mobile overflow?
- How do dialogs trap or restore focus and prevent global shortcuts from
  opening another overlay?

Exercise:

Switch to a viewer workspace. List every control that becomes unavailable. Then
switch back to the owner. Explain which restrictions are UI affordances and
which are independently enforced by the API.

### Stage 10: Tests As Executable Requirements

Read:

- `server/api-system-auth.test.mjs`
- `server/api-chat.test.mjs`
- `server/api-team-dag.test.mjs`
- `server/api-workers.test.mjs`
- `server/api-worker-process.test.mjs`
- `server/api-operations.test.mjs`
- `server/api-knowledge-repository.test.mjs`
- `server/api-runtime-provider.test.mjs`
- `server/api-boundaries.test.mjs`

Each module owns one API concern. Shared setup lives in
`server/api-test-support.mjs`. Run the complete set with
`npm.cmd run test:backend`.

Questions:

- Which tests prove authentication and viewer restrictions?
- Which tests prove path containment?
- Which tests prove proposal staleness and approval checks?
- Which tests prove liveness versus readiness?
- Which tests cover static shell routing and session expiry?
- What behavior is not covered by the integration suite?

Exercise:

Pick one test, follow it through the route, store method, and response
assertion. Then make a temporary copy of the repository or use a disposable data
directory to break one expected behavior and watch the test fail. Restore the
behavior afterward.

### Stage 11: Compiled Delivery

Read:

- Vite build configuration
- static middleware and SPA fallback in `server/app.mjs`
- `dist` behavior in `server/app.mjs`

Questions:

- Why must the login shell be mounted before API session middleware?
- Why does `NODE_ENV=production` change cookie security?
- Why can compiled static serving work without setting production mode locally?
- What should happen if `dist` is absent?

Exercise:

Run `npm.cmd run build`, open the compiled app on `8787`, and confirm the login
screen loads before a session exists. This is the regression that used to return
a `401` JSON response at `/`.

### Stage 12: Trace One Full Feature End To End

Choose one of these and write a one-page trace:

1. Registration and starter workspace creation.
2. A live chat request with a repository read.
3. A repository proposal from creation through approval and apply.
4. A workflow run with cancellation and history.

Your trace should include:

- Browser event and request body.
- Middleware that authenticates and authorizes it.
- Database reads and writes.
- Provider or repository call.
- SSE or JSON response.
- Durable state after completion.
- At least one failure path.

If you can do this without guessing, you have a working model of the project.

## 5. Four Request Walkthroughs

### 5.1 Registration

1. The browser submits a registration form.
2. The API parses and validates the display name, email, and password.
3. scrypt derives a password hash from a random salt.
4. The store creates the user.
5. On a first-user path, legacy workspaces may be claimed.
6. A starter workspace may be created and the user receives ownership.
7. A server session and CSRF token are created.
8. The response sets the session and CSRF cookies.
9. The browser restores the authenticated user and selects a workspace.
10. Subsequent mutations include the CSRF header.

### 5.2 Chat

1. The browser validates the message and attachments, then sends the workspace
   header, CSRF token, chat options, history, and retrieved knowledge.
2. Express authenticates the session, resolves membership, validates the
   request, and checks the workspace.
3. The server chooses demo or live runtime behavior.
4. In live mode, the provider receives a bounded prompt and tool definitions.
5. The model may request a repository tool.
6. The server executes the tool against the workspace repository, records the
   trace, truncates the result to the runtime budget, and returns it to the
   model.
7. The loop repeats up to five rounds or twelve tool calls.
8. Final text is emitted as token events and the run is finalized.
9. The frontend applies only events belonging to the current run generation.
10. On disconnect or Stop, the request is aborted and the run becomes cancelled.

### 5.3 Repository Proposal

1. The model calls `repository_propose` with a path, complete content, and
   optional title.
2. The server validates the path and creates a reviewable artifact.
3. A proposal record stores file content, baseline hashes, workspace ownership,
   status, and a 24-hour expiry.
4. The browser opens the review surface and can request linked audit events.
5. An owner explicitly approves. A viewer cannot apply.
6. Apply checks approval and freshness.
7. The server stages and writes files, then records success or a best-effort
   failure state.
8. The proposal lifecycle becomes visible in history and audit data.

This flow reduces the chance of silent model edits, but a multi-file operation
is not a true database-style filesystem transaction.

### 5.4 Workflow

1. The browser submits the current workflow definition, not just a stale server
   ID.
2. The server validates the name, trigger, and one to twelve steps.
3. A durable workflow run and agent run are created.
4. Each step calls the configured provider in live mode; demo mode is
   scripted.
5. Step output is truncated for retention and separately reduced for SSE.
6. The UI streams status, token, step, tool, and completion events.
7. Stop or disconnect requests cancellation and records a terminal state.
8. If the process restarts, startup reconciliation closes interrupted records.
9. History loads persisted run details and tool traces.

There is no scheduler. A workflow runs when the user requests it. A future
scheduler would need a queue, worker lease, idempotency, retry policy, and
recovery contract.

## 6. Why These Choices Instead Of The Alternatives

| Choice made                                | Alternative                           | Reason for the current choice                             | Cost or next step                                                                  |
| ------------------------------------------ | ------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| SQLite                                     | PostgreSQL or a managed database      | One process, local files, transactions, simple setup      | Move to a service database before horizontal scaling                               |
| Built-in `node:sqlite`                     | Native third-party SQLite dependency  | Fewer install and build problems on the target machine    | Requires a Node version that provides the module                                   |
| JSON workspace snapshots                   | Fully normalized relational UI schema | Faster delivery of evolving UI state                      | Harder cross-entity reporting; normalize stable domains later                      |
| Server snapshot authority plus local cache | Browser-only state                    | Durable multi-device-like behavior with recovery          | Conflicts need explicit user resolution                                            |
| SSE                                        | WebSockets                            | One-way events, simpler transport, explicit cancellation  | No resumable stream or bidirectional protocol                                      |
| Provider-neutral OpenAI-compatible API     | Hard-coded OpenAI calls               | Ollama, OpenAI, and compatible servers share one boundary | Provider-specific features may need adapters                                       |
| Human-approved proposals                   | Direct model filesystem writes        | Review, freshness checks, and owner restriction           | Multi-file transactional apply is still missing                                    |
| Path containment and protected paths       | Full OS sandbox                       | Practical protection for a local repository tool          | Not sufficient for untrusted generated code                                        |
| Lexical retrieval                          | Embeddings and vector database        | Deterministic, cheap, testable locally                    | Add evaluation and semantic retrieval later                                        |
| Four sequential child processes            | Prompt-only personas in one process   | Real PIDs, bounded role contracts, and crash isolation    | Parallelism and horizontal scaling need a shared run store and worker architecture |
| One parent-owned orchestration request     | Uncoordinated autonomous services     | Credentials and tools have one authority boundary         | A durable queue and leases are required for unattended or distributed work         |
| Durable run records                        | Full durable queue                    | Makes current state observable and recoverable on restart | No retry or resumable execution yet                                                |
| Opaque session cookies plus CSRF           | Browser-stored bearer token           | Server revocation and protected session credential        | Add MFA, recovery, invitations, and SSO for a service                              |
| Request-bound cancellation                 | Automatic restart continuation        | Safe behavior for work owned by one process               | Add checkpoints and idempotent side effects before resuming                        |

The pattern in every row is the same: choose the smallest mechanism that makes
the current behavior honest and testable, then document the upgrade boundary
instead of pretending the MVP has already crossed it.

## 7. Bugs Encountered And What They Teach

The complete chronological records live in:

- `IMPLEMENTATION_LOG.md`, section "Bug And Problem History"
- `PROJECT_BUILD_REPORT.md`, section "16. Bug And Problem History"

The important lesson is not that the first implementation was perfect. The
lesson is how the failures were found, localized, fixed, and covered.

### Environment And Workflow

- The machine cannot start WSL/Hyper-V. Bash attempts failed. The project
  switched to native PowerShell.
- The project is not a Git worktree, so normal commit and diff history is not
  available. The Markdown logs preserve the build history instead.
- A multi-file patch failed because one context block no longer matched. The
  failed patch was atomic, and the fix was to reread the relevant sections and
  apply smaller patches.
- Vite reported a JavaScript chunk over the 500 KiB advisory threshold. This
  was a bundle-optimization follow-up, not a build failure.
- Headless Edge QA created a browser profile inside the watched workspace and
  caused `EBUSY`. The profile now lives in the OS temporary directory.

### Persistence And Hydration

- A browser-only workspace was not durable or shareable. SQLite snapshots
  replaced that assumption.
- Concurrent saves could overwrite newer state. Optimistic revisions and `409`
  conflicts were added.
- A reload could overwrite unsaved local work with an older server snapshot.
  Dirty metadata, local recovery, and conflict reporting were added.
- Base64 image data could exceed browser storage. Binary data URLs are stripped
  from the persisted snapshot while attachment metadata remains.
- A pending assistant message could stay pending after reload. It is normalized
  to an interrupted state.

### Repository And Proposals

- The original review drawer displayed fixture files unrelated to the current
  workspace. It now reads the workspace repository and artifact path.
- Apply was initially presentation-only. It now stages and writes approved
  content.
- A proposal could be applied without approval. The API now requires explicit
  `approved: true`.
- A file could change after review. Baseline hashes are rechecked at apply.
- Repository paths needed normalization, containment, protected-segment checks,
  symlink checks, and file limits.
- The drawer selected the first file rather than the artifact's matching path.
  It now matches proposal files by path.
- Reopening an artifact created duplicate persisted proposals. Existing
  proposals are reused.

### Chat And Workflow Runtime

- Chat and workflow streaming handlers referenced an undeclared `next`
  parameter, causing a 500 instead of a validation response.
- A workflow request omitted the workspace header. Shared workspace headers now
  cover chat and workflow requests.
- Edited workflow steps were ignored because the endpoint used only a workflow
  ID. The current definition is now sent and validated with the run request.
- A second workflow could start while another was active. Running-state guards
  and disabled controls were added.
- Solo conversations displayed team labels because labels came from static
  assumptions. Run options are now stored per conversation.
- A completed result could remain attached to an edited workflow. Saving the
  definition clears the active run.
- The UI displayed hardcoded workflow duration. The runtime `durationMs` is now
  used for live runs.
- Persisted tool traces had no browser surface. The trace drawer now shows tool
  arguments, results, sequence, status, and timing.

### Availability, Cancellation, And Recovery

- Readiness was effectively hardcoded and could report success after SQLite
  failed. It now runs a real schema and storage check and returns `503` on
  failure.
- Request and stream events lacked correlation. Request IDs now appear in
  headers, errors, health data, and stream metadata.
- A client disconnect did not stop in-process work. Request and response close
  events now propagate an abort signal through sleeps and runtime loops.
- A provider call had no deadline. The provider timeout is now configurable and
  bounded.
- A disconnected workflow could remain `running` or become a generic failure.
  It now records `cancelled` and persists the state.
- SSE could write after the response ended. The send path checks `destroyed`
  and `writableEnded`.
- Stop controls originally aborted only the browser fetch. They now request
  server-side cancellation too.
- A stale stream callback could update a replaced UI run. Per-run generation
  identifiers ignore late callbacks.
- A restart could leave rows in `running`. Startup reconciliation closes
  interrupted runs and marks unfinished tools failed or cancelled.
- Compiled static content was mounted after session middleware, so `/` returned
  `401` instead of the login shell. Static content and SPA fallback now come
  first.

### Authentication And Quality

- Legacy anonymous workspace IDs needed a migration and claiming path after
  authentication was introduced.
- A module-scoped client retained the previous workspace after a switch. The
  client is now constructed inside the workspace component with the workspace
  ID as a dependency.
- Expired sessions looked like generic API failures. A shared auth-expiry event
  now returns the user to sign-in.
- Viewer checks existed on the server while some UI mutations remained visible.
  Capability props now disable or remove mutation controls for viewers.
- Headless Edge profiles could retain Windows file locks. Cleanup is best
  effort but screenshot and layout failures still surface.
- Global `Ctrl+K` and `Ctrl+N` could open overlays behind an existing modal.
  Global shortcuts now respect `aria-modal`.
- The proposal drawer requested 200 audit events although the API caps at 100,
  causing a `400`. The request was aligned to the actual contract.
- Dialog autofocus was initially deferred with `requestAnimationFrame`. A fast
  browser assertion could therefore inspect the modal before focus moved. The
  hook now uses `useLayoutEffect` and focuses the target synchronously during
  layout, before paint.

### Historical Stage 8 Open Problems

These are known limitations, not hidden claims:

- MFA, email verification, password reset, invitations, SSO, and complete
  session-management UI are absent.
- Roles are limited to owner and viewer.
- Rate limiting is process-local.
- Multi-file proposal apply is not a complete filesystem transaction.
- Path containment is not an OS sandbox.
- Team roles run in four sequential child processes, but they do not run in
  parallel and are not OS-sandboxed from arbitrary child code.
- The API process does not use a Node cluster; the rate limiter and active-run
  registry are process-local.
- There is no scheduler, durable queue retry policy, provider fallback,
  checkpoint resume, or resumable stream.
- Non-image attachment contents are not parsed; PDFs are not OCRed.
- Knowledge retrieval is lexical, with no embeddings, reranking, or vector
  database.
- The current local model does not provide image understanding.
- Generated programs and terminal commands are not executed.
- The historical build carried a bundle-size warning above 500 KiB; later lazy
  loading resolved it.

## 8. Run The Project

All commands below are native PowerShell. The use of `npm.cmd` avoids execution
policy problems with an `npm.ps1` shim on this Windows machine.

### 8.1 Check Prerequisites

```powershell
node -v
npm.cmd -v
ollama --version
```

Use Node.js 24 or another version that provides built-in `node:sqlite`.

### 8.2 Install Dependencies

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent
npm.cmd install
```

### 8.3 Create Configuration Only If Missing

```powershell
$envPath = Join-Path (Get-Location) ".env"
if (-not (Test-Path -LiteralPath $envPath)) {
  Copy-Item -LiteralPath ".env.example" -Destination ".env"
}
Get-Content -Encoding utf8 .env
```

Do not overwrite an existing `.env` unless you intentionally want to reset it.

### 8.4 Start Ollama

In one PowerShell window:

```powershell
ollama pull qwen2.5-coder:3b
ollama serve
```

If Ollama is already running as a service or background process, `ollama serve`
may report that the address is in use. That can be harmless. Check it with:

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:11434/api/tags
```

### 8.5 Development Mode

In a second PowerShell window:

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent
npm.cmd run dev
```

Open `http://127.0.0.1:5173`. The browser talks to Vite, and Vite proxies
`/api` to Express on `http://127.0.0.1:8787`.

Keep the terminal open. `Ctrl+C` stops both development processes because the
script uses `concurrently -k`.

### 8.6 Compiled Mode

Stop development mode first, then run:

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent
npm.cmd run build
npm.cmd start
```

Open `http://127.0.0.1:8787`.

The compiled app is served by Express when `dist` exists. You do not have to set
`NODE_ENV=production` merely to serve a local compiled build. Setting production
mode enables Secure cookies and HSTS; on plain local HTTP, Secure-cookie
behavior can make login confusing. Use production mode only with an intentional
TLS deployment configuration.

### 8.7 Health Checks

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:8787/api/health/live
Invoke-RestMethod -Uri http://127.0.0.1:8787/api/health
```

Liveness answers whether the process is running. Readiness answers whether the
database and schema are usable. A live process can be not ready.

### 8.8 Run Tests And Verification

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent
npm.cmd test
npm.cmd run build
npm.cmd audit --audit-level=moderate
```

The integration suite is the primary executable contract. The build performs
TypeScript checking before Vite emits production assets.

For visual QA, the compiled API must be running:

```powershell
$env:TANDEM_APP_URL = "http://127.0.0.1:8787"
npm.cmd run qa:visual
Remove-Item Env:TANDEM_APP_URL
```

Visual QA creates a unique account, checks desktop and mobile layout, captures
screenshots, and checks overflow. It needs Microsoft Edge or a valid `EDGE_PATH`.

### 8.9 Stop The API Cleanly

Use the terminal that is running `npm.cmd start` and press `Ctrl+C`. The server
then drains connections for up to `TANDEM_SHUTDOWN_TIMEOUT_MS`, closes the
database, and exits.

### 8.10 Back Up The Data

Stop the API first. Then copy the complete data directory:

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path (Get-Location) "backups\tandem-data-$stamp"
New-Item -ItemType Directory -Force -Path (Split-Path $backup) | Out-Null
Copy-Item -LiteralPath "server\data" -Destination $backup -Recurse
Write-Output $backup
```

For SQLite in WAL mode, include all files in the data directory, not only
`tandem.sqlite`. Alternatively use a SQLite-aware backup command. A copy made
while a write is in progress can be inconsistent.

### 8.11 Reset Local State Safely

Do not delete `server/data` blindly. Stop the API and move the directory aside
so it can be recovered:

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent
if (Test-Path -LiteralPath "server\data") {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  Move-Item -LiteralPath "server\data" -Destination "server\data-reset-$stamp"
}
```

Restart the API to create a fresh database and run migrations. The moved
directory still contains the old state.

## 9. Troubleshooting

### Connection Refused On 8787

The API is not running. Start `npm.cmd run dev` or `npm.cmd start` and inspect
the terminal output.

### The Browser Is On The Wrong Port

- Development: `http://127.0.0.1:5173`
- Compiled: `http://127.0.0.1:8787`

`5173` is Vite, not Express. `8787` is Express, not Vite.

### Login Works But Cookies Do Not Persist

Check whether `NODE_ENV=production` is set while using plain HTTP. Secure cookies
require HTTPS. For a local HTTP test, use normal development behavior and do
not force Secure cookies unless the deployment actually uses TLS.

### Model Is Not Reachable

Check:

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:11434/api/tags
```

Confirm `TANDEM_MODEL_PROVIDER=ollama`, the base URL ends in `/v1`, and the
model named in `TANDEM_MODEL` is present.

### The API Is Live But Not Ready

Read `/api/health` and inspect `checks.database` and `checks.schema`. A stale
schema or SQLite failure is a persistence problem, not a model problem.

### Port Is Already In Use

Find the owner:

```powershell
Get-NetTCPConnection -LocalPort 8787 -State Listen |
  Select-Object LocalAddress,LocalPort,OwningProcess
```

Stop only the process you recognize. If you need a different local port, set
`PORT` consistently and update the Vite proxy target if you use development
mode.

### Visual QA Cannot Find Edge

Set `EDGE_PATH` to the browser executable, for example a valid local Edge path.
Do not put temporary browser profiles inside the watched project directory.

### A Workflow Or Run Still Says Running After Restart

Start the API again and inspect startup logs. Startup reconciliation should
close interrupted runs. If it does not, inspect the durable row and the
reconciliation path rather than changing the UI label first.

### A Proposal Fails With A Stale Hash

The file changed after the proposal was created. Review the current file and
create a new proposal. Do not bypass the freshness check.

### A Command Tries To Start WSL

Use the native `powershell` shell and `npm.cmd`. This machine does not have the
WSL2/Hyper-V support required by the Bash wrapper.

## 10. Exercises That Prove You Own The Code

Do these on a copy or a disposable workspace. Do not damage user data.

1. Add a harmless new API field to the readiness response, update its test, and
   remove it afterward.
2. Add a new repository tool that lists file sizes, keep it read-only, and add
   validation and a test.
3. Introduce a deliberate `409` snapshot conflict with two browser windows.
   Explain exactly which revision won and why.
4. Run a live chat with a query that forces `repository_search`, then inspect the
   persisted trace.
5. Create a proposal, edit the target file, and prove that apply rejects the
   stale proposal.
6. Stop a live chat mid-stream and verify cancellation in the run history.
7. Start a workflow, restart the API, and verify interrupted-state
   reconciliation.
8. Switch to a viewer and prove that a hidden mutation control is also rejected
   by the server if called directly.
9. Run the visual QA script, then inspect the generated screenshots and check
   for overflow.
10. Explain one open limitation and write a realistic implementation plan. For
    example, plan a normalized audit model or a durable workflow queue without
    pretending it already exists.

## 11. Study Plan

### First 90 Minutes

- Read `README.md` and this guide.
- Run the development app.
- Register, sign in, send one demo chat, and inspect the health endpoints.
- Read `server/index.mjs` and the route composition in `server/app.mjs`.

### First Day

- Read auth, migrations, database, repository manager, and repository service.
- Trace registration and one proposal.
- Run the tests and read the test names.
- Write your own diagrams for request flow, data flow, and proposal lifecycle.

### Next Session

- Read provider and runtime end to end.
- Trace a live chat with a tool call.
- Trace a workflow run and cancellation.
- Read WorkspaceApp and the workspace client.
- Explain why the UI is not the source of authorization.

### Interview-Level Goal

You should be able to answer these without notes:

- Why SQLite here, and when would it stop being enough?
- Why server snapshots plus optimistic revisions?
- Why opaque sessions instead of a browser-stored JWT?
- How does CSRF protection work with a session cookie?
- What exactly does a repository proposal protect against?
- What is the difference between path containment and an OS sandbox?
- What stops an agent tool loop?
- What happens when a client disconnects?
- Why is a workflow not a scheduled job?
- What would be required to resume work after restart?
- Why is lexical retrieval not the same as semantic retrieval?
- Which claims in the README are deliberately narrower than a production
  platform?

## 12. Completion Checklist

Mark this complete only when you can demonstrate each item:

- [ ] I can start the app in development and compiled modes.
- [ ] I can explain the difference between port `5173` and port `8787`.
- [ ] I can explain liveness, readiness, provider reachability, and schema
      currency.
- [ ] I can trace registration, session creation, CSRF, and workspace
      membership.
- [ ] I can find the workspace repository root for a workspace.
- [ ] I can explain why proposals require human approval and freshness checks.
- [ ] I can trace one repository tool call through the runtime loop.
- [ ] I can trace one workflow and explain its cancellation path.
- [ ] I can explain what is stored in SQLite versus browser local storage.
- [ ] I can identify the bounded values that prevent runaway model and tool
      behavior.
- [ ] I can name the known production gaps without minimizing them.
- [ ] I can back up and safely reset the data directory.
- [ ] I can run tests, build, audit, and visual QA.
- [ ] I can make one small change, test it, and explain its failure modes.

## 13. Glossary

- **Snapshot**: A complete JSON representation of the user-facing workspace
  data, stored with a revision.
- **Revision**: A number used to reject a save based on an older snapshot.
- **SSE**: Server-Sent Events, a one-way HTTP stream from server to browser.
- **Proposal**: A durable, reviewable file change that is not applied until an
  explicit approval.
- **Baseline hash**: The hash of a file when a proposal was created, used to
  detect later edits.
- **CSRF**: Cross-Site Request Forgery protection. The browser sends a token
  that a cross-site request cannot normally read.
- **Path containment**: A check that a resolved path stays under an allowed
  root. It is not the same as an isolated container or OS sandbox.
- **WAL**: SQLite write-ahead logging, which allows readers and a writer to
  coexist more effectively.
- **Optimistic concurrency**: The client sends the revision it believes is
  current; the server rejects the write if another writer advanced it.
- **Orchestration**: Coordination of named roles inside a runtime. It does not
  imply independent processes or autonomous services.

## 14. Historical Stage 9: Where To Continue

The next engineering steps recorded at this historical stage were:

1. A durable job model with leases and retries.
2. Checkpointed, idempotent workflow continuation.
3. A complete multi-file proposal transaction or patch format.
4. Semantic retrieval with a real evaluation corpus.
5. MFA, recovery, invitations, and stronger account lifecycle management.
6. Explicit provider fallback and model capability negotiation.
7. (Later completed) Lazy loading for the large frontend bundle.
8. A deployment profile with TLS, external secret storage, and distributed rate
   limiting.

When you add one of these, update the README, this guide, the implementation
log, and the tests at the same time. The project's credibility comes from
keeping those four records aligned.
