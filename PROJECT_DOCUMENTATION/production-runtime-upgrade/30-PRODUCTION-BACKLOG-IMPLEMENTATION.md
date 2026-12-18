# Production Backlog Implementation Record

## Status

This document is the final build record for the production backlog requested
after the durable runtime iteration. It records what was implemented, what was
deliberately bounded, what could not be verified in the current environment,
and why the selected designs were preferred.

Original snapshot date: 2026-12-16. Reconciled with the P1 closeout on
2026-12-18; [35-P1-PRODUCTION-HARDENING.md](35-P1-PRODUCTION-HARDENING.md) is
the current hardening evidence.

Repository baseline: `61cf158` on `main`. The backlog moved through the P0 and
P1 branches; the current P1 branch is `codex/p1-production-hardening`. The
original report incorrectly described the starting tree as clean and the
backlog as pending. This replacement records the implemented behavior and the
later verification.

Completion in this document means:

- the repository contains the implementation;
- the local verification commands below exercised it;
- unsupported or environment-dependent claims are marked as bounded or not
  run;
- no capability is described as production-ready merely because an endpoint
  exists.

## Backlog Result

| Item | Result | Evidence and boundary |
| --- | --- | --- |
| GitHub-managed CI execution | Mandatory hosted path observed | [ci.yml](../../.github/workflows/ci.yml) defines mandatory verification and distributed Compose jobs plus manual Windows browser, real-container, and protected live-provider jobs. GitHub Actions run `50219528262` passed `Verify` and `Distributed Compose Smoke`; the optional jobs were not dispatched. |
| PostgreSQL migration | Implemented and verified locally | A schema-version-11 SQLite database can be copied to PostgreSQL with dry-run, verification, and schema rollback. An isolated PostgreSQL 17.12 instance passed the copy and rollback suite through `npm run test:postgres:embedded`. The live application still uses SQLite. |
| Local specialist containerization | Implemented and verified with Docker | `Dockerfile.specialist` plus Docker/Podman stdio JSON-lines execution. Container mode fails closed. Docker Engine 29.3.1 on Linux/amd64 built the local specialist image and passed both real lifecycle tests; Podman remains a supported, unverified runtime path. |
| Provider downgrade and rollback | Implemented | Workspace-scoped live-to-demo downgrade, persisted transition history, and rollback to the captured inherited or explicit provider state. Duplicate operations are rejected without duplicating state. |
| Real multi-file transactional apply | Implemented with bounded filesystem semantics | Baseline hashes, staged files, backups, a durable prepared/committed journal, deterministic restoration after a middle-file failure, and startup recovery. A filesystem does not provide atomic rename across multiple independent paths, so this is a compensating transaction rather than a storage-engine transaction. |
| Dead-letter queue | Implemented | Exhausted task attempts produce durable tenant-scoped dead letters. Owners can replay once or ignore them, and replay creates the next task attempt rather than mutating history. |
| Complete tenant isolation | Implemented at the application boundary; not a full SaaS isolation proof | Workspace identity comes from authenticated membership, not the request body. Backlog resources are tenant-keyed and cross-workspace access is covered by HTTP tests. No PostgreSQL RLS, separate databases, penetration test, or formal multi-tenant isolation certification exists. |
| Autonomous planner | Implemented | A live model produces a strict 2-8 node task graph; schema-invalid, timed-out, cancelled, or unavailable model planning falls back to a deterministic four-node DAG. Planner runs are durable and tenant-scoped. |
| Free-agent conversation and messaging | Implemented with bounded long-term memory | Conversation metadata and ordered messages persist in SQLite. Recent dialogue is injected separately from older query-relevant and durable user preferences. "Unlimited messaging" does not mean an unlimited model context window. |
| Universal multimodal parsing | Implemented as a bounded format registry | Text/code, PDF, DOCX, XLSX, PPTX, ZIP, and images have explicit handling. OCR, audio transcription, video understanding, arbitrary binary formats, and native Office fidelity are not claimed. |
| External metrics collection and aggregation | Implemented | Authenticated owners ingest or upsert observations; read routes list snapshots and aggregate numeric values by metric path across collectors and time. |
| ESLint code standards | Implemented | A curated flat configuration is wired into `npm run verify`. It currently reports zero errors and zero warnings. |

The backlog is complete for the requested repository scope. It is not a claim
that the product is ready for untrusted public deployment or horizontal
multi-host operation.

## Engineering Rules

The final implementation follows these rules:

1. Tenant identity is derived from the authenticated workspace membership.
   `x-workspace-id` selects a workspace; it is not a credential.
2. Provider credentials remain in the API parent process. Process and container
   specialists receive only their task, bounded context, and tool protocol.
3. Container execution fails closed if the runtime, image, or protocol is
   unavailable. There is no silent host-execution fallback.
4. A canceled request does not start a provider fallback. Cancellation remains
   a terminal user decision.
5. A filesystem apply is treated as a compensating transaction with durable
   recovery evidence, not as an impossible multi-path atomic operation.
6. PostgreSQL support is an explicit data migration until the synchronous
   `DatabaseSync` store is replaced by an asynchronous database boundary.
7. Attachment parsing is MIME/extension aware and resource bounded. Unsupported
   or omitted content is reported to the user.
8. Metrics collection is authenticated and tenant scoped. External collectors
   supplement process-local Prometheus data instead of pretending one API
   process represents a cluster.
9. Conversation retention is durable, but context injection is intentionally
   bounded. The system never silently sends an unbounded transcript.
10. Performance work is judged by event-loop blocking, SSE event spacing,
    first-token latency, and cancellation cleanup, not only request QPS.

## Alternatives Considered

| Decision | Rejected alternative | Why the selected approach won |
| --- | --- | --- |
| Configure a repository CI workflow | Claim that CI ran because the YAML exists | A workflow file is not execution evidence. Hosted status must be observed in GitHub Actions before it is called passing. |
| Keep the HTTPS remote until SSH is proven | Immediately rewrite `origin` to the requested SSH URL | An unverified remote rewrite would break existing fetch/push access. The remote should change only after `ssh -T git@github.com` succeeds. |
| Provide a tested SQLite-to-PostgreSQL migration | Rename the runtime database driver and call it PostgreSQL support | The store is synchronous and uses `node:sqlite` `DatabaseSync` throughout. A thin async facade would hide transaction, queue, and concurrency differences and risk data loss. |
| Migrate through a rollback schema | Copy directly over the target | Schema rename preserves the previous target during migration and makes rollback an explicit operation. |
| Use Docker/Podman JSON lines for specialist isolation | Reuse Node `fork()` IPC inside a container | Node IPC file descriptors do not survive the container boundary. JSON lines are portable across Docker and Podman and are easy to bound. |
| Fail closed when a container cannot start | Fall back to running the specialist on the host | A security boundary that silently disappears is worse than an explicit availability failure. |
| Persist provider state and transition history | Retry providers in an unbounded loop | Provider loops can repeat side effects, hide cancellation, and make rollback unauditable. |
| Downgrade by workspace override | Restart the API with a different global environment | A process restart changes every tenant and loses the old state. Workspace state supports a scoped rollback. |
| Use staged files, backups, journals, and compensation | Assume several `rename` calls form one atomic transaction | The filesystem offers no atomic multi-path commit. The selected design makes partial failure detectable and recoverable. |
| Put dead letters in a separate table | Add one more task status | A failed terminal attempt and an operator replay decision have different lifecycles, permissions, and retention requirements. |
| Enforce tenant keys in application methods and queries | Claim database-level complete isolation on SQLite | SQLite has no PostgreSQL RLS equivalent here. Application scoping and foreign keys are real but bounded; database RLS belongs with a future PostgreSQL runtime. |
| Use a strict planner schema with a deterministic fallback | Execute free-form planner prose | The executor needs a valid DAG. Strict validation prevents malformed model output from becoming executable topology. |
| Persist conversations and page history from the server | Trust browser-supplied history | Browser history is tamperable, disappears across devices, and cannot support durable audit or reliable pagination. |
| Inject recent stable messages up to a bound | Send the entire conversation forever | Every provider has a finite context window and a finite cost budget. The product stores long history but sends a bounded relevant window. |
| Parse selected formats with a registry | Add arbitrary native parsers to the request path | Every parser adds attack surface and can block the event loop. Supported formats and failure modes must be explicit. |
| Accept authenticated external metric snapshots | Assume process-local counters are cluster-wide | API processes cannot see one another's memory. External observation makes multi-process aggregation explicit. |
| Use a curated ESLint rule set | Enable every rule at maximum severity | A noisy first configuration encourages blanket disables and obscures genuine defects. |

## Implementation Details

### 1. CI And Repository Verification

The workflow in [ci.yml](../../.github/workflows/ci.yml) contains:

- a `verify` job on Ubuntu with Node.js 24 and PostgreSQL 17;
- `npm ci`, `npm run verify`, a high-severity production dependency audit, and
  an uploaded `dist` artifact;
- a manual `browser-e2e` job on Windows;
- a manual `container-integration` job that builds the specialist image and
  runs the backend suite with real sandbox and specialist images.

The workflow dispatch inputs are `run_browser_e2e` and
`run_container_integration`. They default to false.

The requested remote is `git@github.com:LOVEflyingCOW/Agent.git`. Direct SSH
checks failed earlier on this machine, while the configured HTTPS transport
supported the branch pushes used for hosted verification. GitHub Actions run
`50219528262` observed:

- the workflow is configured;
- local verification passed;
- the mandatory `Verify` and `Distributed Compose Smoke` jobs passed;
- the optional browser, real-container, and protected live-provider jobs were
  not dispatched and are not claimed as hosted successes.

### 2. PostgreSQL Migration

[migrate-sqlite-to-postgres.mjs](../../scripts/migrate-sqlite-to-postgres.mjs)
exports a reusable migration function and a CLI.

The migration:

- opens the SQLite source with `node:sqlite`;
- requires exact schema version 11;
- runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`;
- verifies exact table coverage and deterministic dependency order;
- translates SQLite DDL, including identity columns;
- connects through the `pg` package;
- renames an existing target schema to a rollback schema;
- creates tables and indexes, copies rows in batches of 250, verifies every row
  count, and resets identity sequences;
- commits only after verification succeeds;
- supports schema rollback and rollback-schema cleanup.

The migration is intentionally one-way. The runtime store remains
[database.mjs](../../server/database.mjs) with synchronous `DatabaseSync`
calls. PostgreSQL is not the active API store.

The live copy and rollback test in
[postgres-migration.test.mjs](../../server/postgres-migration.test.mjs) accepts
`TANDEM_TEST_POSTGRES_URL`. The
[embedded test harness](../../scripts/test-postgres-embedded.mjs) reserves a
free port, initializes and starts an isolated PostgreSQL 17.12 cluster, runs
the test against it, and always stops the database and removes its temporary
directory. The CI workflow uses the same test through its PostgreSQL 17 service.

### 3. Specialist Containers

[Dockerfile.specialist](../../Dockerfile.specialist) builds the isolated
specialist image. [specialist-container.mjs](../../server/specialist-container.mjs)
implements Docker/Podman execution over JSON lines.

Container mode:

- requires `TANDEM_SPECIALIST_EXECUTION=container`;
- supports Docker or Podman;
- requires an immutable/specified image;
- disables network access where the runtime command supports it;
- applies memory, CPU, PID, file-descriptor, and tmpfs limits;
- uses `--pull=never` at launch so a missing image fails instead of changing
  unexpectedly;
- allowlists environment variables and excludes provider credentials;
- bounds protocol lines and stderr capture;
- force-removes a container on cancellation or timeout.

The default execution mode remains `process`. Real container lifecycle tests
are gated so a machine without a prepared image reports a skip instead of a
fake pass. On 2026-12-16 the tests were run with:

```powershell
docker pull node:24-slim
docker build -f Dockerfile.specialist -t tandem-specialist:local .

$env:TANDEM_SANDBOX_RUNTIME = "docker"
$env:TANDEM_SANDBOX_TEST_IMAGE = "node:24-slim"
$env:TANDEM_SPECIALIST_TEST_IMAGE = "tandem-specialist:local"
node --test server/sandbox.test.mjs server/specialist-container.test.mjs
```

All 13 focused tests passed. This included a real read-only sandbox container
with no network, dropped capabilities, an unprivileged user, memory/CPU/PID
limits, bounded tmpfs, and forced cleanup, followed by a real specialist
container executing the JSON-lines worker protocol and exiting cleanly.

Docker Engine reported client and server version `29.3.1`, Linux/amd64, 16
logical CPUs, and 7,895,969,792 bytes of available memory. The pulled base
image was `node:24-slim` at
`sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8`.
The built specialist image was
`tandem-specialist:local` at
`sha256:087ef15271acf10941886df35cfdc895ff04595a6e0ad2a741e728587d1d9dcd`.
The host already contained 17 stopped containers before the test; it still
contained the same 17 afterward, confirming that the new containers were
removed.

### 4. Provider Downgrade And Rollback

[provider-state.mjs](../../server/provider-state.mjs) resolves a workspace
override over the server's base provider configuration.

The control flow is:

1. `POST /api/providers/downgrade` captures the effective state and sets the
   workspace to deterministic demo mode.
2. The downgrade and its rollback target are stored in the same SQLite
   transaction.
3. `POST /api/providers/rollback` restores an inherited base state or an
   explicit prior live state.
4. Downgrade and rollback transitions are retained for audit.
5. Repeated downgrade or rollback does not create duplicate state; the HTTP
   boundary returns a conflict where the transition is no longer valid.

Only workspace owners can mutate provider state. Viewers can inspect status.
Cross-tenant transition lookup returns 404.

### 5. Multi-File Repository Apply

[repository.mjs](../../server/repository.mjs) implements the write path.

Before touching destinations, apply rechecks every file baseline hash. It then
creates:

- a transaction directory;
- one staged output per file;
- backups for files that already exist;
- a durable JSON journal with workspace, proposal, approval, phase, and entry
  metadata.

Files are replaced one at a time. If a middle rename fails, every earlier
destination is restored from backup and newly created destinations are
removed. A prepared journal surviving a crash is reconciled on the next
startup. A committed journal is finalized as applied.

[repository-transaction.test.mjs](../../server/repository-transaction.test.mjs)
injects a failure in the middle rename and verifies that every destination is
restored.

### 6. Dead-Letter Queue

The durable DLQ is stored in SQLite, not in memory. It records:

- workspace and workflow;
- task and attempt identifiers;
- bounded failure reason and payload;
- replay status and retry count;
- creation and replay timestamps.

When a final allowed attempt fails, the task and dead letter are settled in one
transaction. Replay is owner-only, tenant-scoped, idempotent with respect to
the same dead-letter record, and creates exactly one additional task attempt.
Ignore is allowed only while the letter is still pending.

The HTTP tests cover cross-tenant denial, viewer denial, duplicate replay,
ignore-after-replay conflict, requeue state, retry count, and replay events.

### 7. Tenant Isolation

The identity path is:

1. authenticate the session cookie;
2. resolve the requested workspace through workspace membership;
3. attach the authorized workspace to the request;
4. pass only that workspace identifier into store methods;
5. include `workspace_id` in resource lookup and mutation predicates.

The backlog adds tenant-scoped tables for conversations, planner runs, dead
letters, provider state, provider transitions, and external metric snapshots.
Foreign keys and workspace indexes reinforce the application boundary.

HTTP evidence includes:

- cross-tenant planner lookup returning 404;
- cross-tenant provider rollback returning 404;
- cross-tenant DLQ lookup/replay returning 404 and empty lists;
- cross-tenant conversation and message lookup returning 404;
- cross-tenant metric snapshots and aggregates remaining empty;
- repository proposal cross-workspace apply rejection;
- owner/viewer authorization checks on mutations.

This is not full SaaS isolation. There is no PostgreSQL RLS, tenant-specific
encryption key, separate database per tenant, or external security audit.

### 8. Autonomous Planner

[planner.mjs](../../server/planner.mjs) creates a planner run before provider
work starts and persists its final graph or failure.

Live planning:

- uses the effective workspace provider;
- accepts 2-8 nodes;
- permits the roles `researcher`, `coder`, `reviewer`, and `synthesizer`;
- validates the result with the same strict `taskGraphSchema` used by explicit
  DAG requests;
- defaults to a 30-second deadline and clamps configured deadlines from 250 ms
  to 120 seconds;
- treats history and attachment text as untrusted data.

If planning fails, times out, or has no live provider, the deterministic
four-node fallback orders research, implementation, review, and synthesis.

`POST /api/chat` with `options.agentMode: "dag"` and no explicit `taskGraph`
invokes the planner. The SSE stream emits `planner` before `workflow_event`.
An explicit `taskGraph` still follows the request-defined DAG path.

### 9. Durable Conversations

Conversations and messages are stored in SQLite. Messages have stable sequence
numbers, roles, status, usage, attachment metadata, and optional agent-run
association.

The server:

- creates or resumes a conversation before a chat run;
- persists the user message as pending and settles it to complete, failed, or
  cancelled;
- persists the assistant message when the run settles;
- pages history with `limit` and `beforeSequence`;
- includes only recent stable user/assistant messages in the model context;
- limits prompt context to the latest 24 messages by default and no more than
  50 through the history helper.

This gives durable message history without pretending the model has infinite
memory.

### 10. Multimodal Parsing

[attachment-parser.mjs](../../server/attachment-parser.mjs) handles:

| Input | Behavior |
| --- | --- |
| Text and common source/config formats | UTF-8 decoding, JSON validation/pretty-printing when applicable, binary-control detection, extraction truncation |
| PDF | Text extraction up to 80 pages; encrypted or unreadable PDFs are reported as omitted instead of crashing the request |
| DOCX | Extract text from `word/document.xml` |
| XLSX | Read shared strings and up to 20 worksheet XML files |
| PPTX | Read up to 60 slide XML files |
| ZIP | Inspect entries, reject traversal/drive/duplicate-normalized paths, inspect up to the first 120 entries |
| Images | Metadata and optional vision submission when the configured model declares image support |
| Audio, video, arbitrary binaries, and OCR-only documents | Explicitly unsupported or omitted; no false extraction claim |

Validation happens twice: strict HTTP schemas bound attachment shape, and the
parser independently bounds decoded work. Parsed context is labeled by file,
detected type, status, and truncation state.

### 11. External Metrics

External metrics are persisted per workspace and collector. The collector ID
is derived from the authenticated user, not supplied by a client that could
impersonate another collector.

Ingestion is an upsert keyed by:

- workspace;
- collector;
- observed process;
- observed timestamp.

Aggregation walks numeric metric values by dotted path and returns sample
count, sum, first, minimum, maximum, and last value per key. Snapshot lists and
aggregates are bounded to 500 records and can be filtered by `since`.

This supplements the process-local Prometheus metrics at `GET /api/metrics`;
it does not replace a full metric database or durable scrape scheduler.

### 12. ESLint And Code Quality

[eslint.config.js](../../eslint.config.js) applies JavaScript, TypeScript,
React hook, and React refresh rules with explicit globals. `npm run lint` is
the first stage of `npm run verify`.

The server contracts are also checked by `tsc -p tsconfig.server.json`.
OpenAPI route coverage and schema shape are tested by the backend suite.

## HTTP Interfaces

All routes below are under `/api` and require an authenticated session plus an
authorized workspace selector.

| Method | Route | Purpose | Mutation access |
| --- | --- | --- | --- |
| `GET` | `/conversations` | List durable conversations | Reader |
| `POST` | `/conversations` | Create or resume a conversation | Owner |
| `GET` | `/conversations/:conversationId` | Read conversation metadata | Reader |
| `PATCH` | `/conversations/:conversationId` | Rename, archive, or update metadata | Owner |
| `GET` | `/conversations/:conversationId/messages` | Page ordered messages | Reader |
| `GET` | `/planner/runs` | List planner runs | Reader |
| `POST` | `/planner/runs` | Run and persist a planner request | Owner |
| `GET` | `/planner/runs/:id` | Read one planner run | Reader |
| `GET` | `/dead-letters` | List dead letters | Reader |
| `POST` | `/dead-letters/:id/replay` | Requeue a failed task once | Owner |
| `POST` | `/dead-letters/:id/ignore` | Resolve a pending dead letter without replay | Owner |
| `GET` | `/providers/status` | Read baseline, override, and rollback candidate | Reader |
| `GET` | `/providers/transitions` | List provider transitions | Reader |
| `POST` | `/providers/downgrade` | Switch this workspace from live to demo | Owner |
| `POST` | `/providers/rollback` | Restore the pre-downgrade provider state | Owner |
| `POST` | `/metrics/external` | Upsert one external metric snapshot | Owner |
| `POST` | `/metrics/external/collect` | Alias for external metric ingestion | Owner |
| `GET` | `/metrics/external` | List external snapshots | Reader |
| `GET` | `/metrics/external/aggregate` | Aggregate numeric metric values | Reader |
| `POST` | `/chat` | Stream a solo, team, explicit DAG, or autonomous DAG run | Owner |
| `GET` | `/agent-workflows/:id/events` | Read ordered workflow events | Reader |
| `POST` | `/agent-workflows/:id/resume` | Resume a failed durable DAG | Owner |

`POST /api/chat` is an SSE response. Relevant event names are `meta`,
`planner`, `workflow_event`, `token`, `artifact`, `error`, and `done`.
`workflow_event` carries the persisted ordered event sequence for cursor-based
replay.

## Environment Variables

| Variable | Default or requirement | Purpose |
| --- | --- | --- |
| `TANDEM_JSON_BODY_LIMIT` | `16mb`; clamped to 1-32 MiB | Express JSON request-body limit |
| `TANDEM_PLANNER_TIMEOUT_MS` | `30000`; clamped to 250-120000 ms | Live autonomous planner deadline |
| `TANDEM_SPECIALIST_EXECUTION` | `process` | Select `process` or `container` specialist execution |
| `TANDEM_SPECIALIST_RUNTIME` | `docker` | Container engine for specialist mode; Docker or Podman |
| `TANDEM_SPECIALIST_IMAGE` | Required in container mode | Locally available immutable specialist image |
| `TANDEM_SPECIALIST_MEMORY` | `512m` | Specialist container memory limit |
| `TANDEM_SPECIALIST_CPUS` | `1` | Specialist container CPU limit |
| `TANDEM_SPECIALIST_PIDS_LIMIT` | `128` | Specialist container process limit |
| `TANDEM_SPECIALIST_TMPFS_SIZE` | `64m` | Specialist container writable tmpfs limit |
| `TANDEM_SANDBOX_RUNTIME` | `auto` | Detect Docker/Podman, or force a supported runtime |
| `TANDEM_SANDBOX_IMAGE` | Required by sandbox execution | Locally available sandbox image |
| `TANDEM_SANDBOX_MEMORY` | `512m` | Sandbox memory limit |
| `TANDEM_SANDBOX_CPUS` | `1` | Sandbox CPU limit |
| `TANDEM_SANDBOX_PIDS_LIMIT` | `128` | Sandbox process limit |
| `TANDEM_SANDBOX_TMPFS_SIZE` | `64m` | Sandbox writable tmpfs limit |
| `TANDEM_TEST_POSTGRES_URL` | Set by the embedded PostgreSQL harness | Enables the live PostgreSQL migration and rollback test |
| `TANDEM_SANDBOX_TEST_IMAGE` | Test-only; locally set to `node:24-slim` | Enables the real container sandbox lifecycle test |
| `TANDEM_SPECIALIST_TEST_IMAGE` | Test-only; locally set to `tandem-specialist:local` | Enables the real specialist container test |
| `DATABASE_URL` | Required for a non-dry migration unless passed by CLI | PostgreSQL target connection |
| `TANDEM_SQLITE_PATH` | `server/data/tandem.sqlite` | SQLite source for migration |

The checked-in examples for related runtime settings are in
[.env.example](../../.env.example).

## PostgreSQL Operator Runbook

Run from the repository root in PowerShell:

```powershell
npm.cmd run test:postgres:embedded

$env:DATABASE_URL = "postgres://user:password@host:5432/database"
$env:TANDEM_SQLITE_PATH = "C:\absolute\path\to\tandem.sqlite"

npm.cmd run db:migrate:postgres:dry
npm.cmd run db:migrate:postgres
node scripts/migrate-sqlite-to-postgres.mjs --verify-only
```

Rollback and cleanup:

```powershell
node scripts/migrate-sqlite-to-postgres.mjs --rollback
node scripts/migrate-sqlite-to-postgres.mjs --drop-rollback
```

Optional schema selection:

```powershell
node scripts/migrate-sqlite-to-postgres.mjs `
  --schema tandem `
  --rollback-schema tandem_rollback
```

Important:

- `--dry-run` validates SQLite and prints the plan without connecting to
  PostgreSQL.
- Migration drops and replaces the configured rollback schema.
- Migration replaces the target schema but preserves the previous target in
  the rollback schema until `--drop-rollback`.
- `--rollback` renames the current target to `<schema>_failed`, restores the
  rollback schema, and then drops the failed schema.
- The application does not read PostgreSQL after migration. This command
  exports data for a future runtime switch.
- `npm run test:postgres:embedded` proves the migration against an isolated
  local PostgreSQL instance without requiring a separately installed server.

## Request And Attachment Limits

| Boundary | Limit |
| --- | --- |
| Attachments per chat request | 12 |
| Decoded bytes per attachment | 4 MiB |
| Aggregate decoded attachment bytes | 8 MiB |
| Extracted characters per text-bearing attachment | 120,000 |
| Aggregate extracted attachment characters | 240,000 |
| HTTP `attachment.dataUrl` string | 6,000,000 characters |
| HTTP `attachment.content` string | 250,000 characters |
| Parser internal base64 payload | 8,000,000 encoded characters |
| Durable serialized conversation attachments | 750,000 characters |
| Archive entries | 300 |
| Aggregate expanded archive bytes | 16 MiB |
| Archive text entries examined | First 120 |
| PDF pages | 80 |
| XLSX worksheets | First 20 |
| PPTX slides | First 60 |
| JSON request body | 16 MiB default, 1-32 MiB configured |
| Planner prompt | 120,000 characters |
| Planner context | 24,000 characters |
| Planner nodes | 2-8 |
| Conversation page | 1-200 messages |
| External metric snapshots per query | 1-500 |
| External metric snapshot payload | 512,000 characters |

The 6,000,000-character HTTP data URL limit is the effective first boundary for
normal API requests. The parser's 8,000,000-character encoded limit is a second
internal defense for direct parser callers.

## Why The Runtime Still Uses SQLite

The application store uses synchronous `node:sqlite` operations and a
single-process transaction model. It is not behind an asynchronous repository
interface.

Switching only the connection string would leave:

- synchronous calls around an asynchronous PostgreSQL client;
- task claiming that relies on SQLite transaction behavior;
- process-local assumptions about ordering and locks;
- no `SKIP LOCKED` claim path;
- unverified type and DDL differences;
- no operational plan for pooling or failover.

The honest result is therefore:

- SQLite remains the live runtime;
- the complete schema can be exported to PostgreSQL;
- migration and rollback are independently tested;
- replacing the runtime is a separate architecture project requiring an async
  database boundary and queue revalidation.

## Conversation Memory Iteration

The initial durable conversation implementation persisted every message but
only supplied the latest 24 stable messages to the live runtime. The solo,
team, and planner prompt builders then applied additional slices of 12, 10, and
12 messages. A fact stated early in a long conversation was therefore present
in SQLite but absent from every model request.

The correction is a separate, bounded memory channel rather than a larger
unbounded transcript:

1. `WorkspaceStore.getConversationMemory` excludes the same recent window sent
   as normal history.
2. It scans at most 160 older stable messages, so the synchronous SQLite read
   and local embedding work remain bounded.
3. Older messages are ranked with local feature-hash cosine similarity and
   lexical term overlap. The selected relevant messages are capped at four.
4. Explicit durable user facts such as names, preferences, and
   "remember/always/never/from now on" statements are retained even when they
   have zero lexical or semantic similarity to the current question. These are
   capped at six.
5. Results are deduplicated by message sequence, restored to chronological
   order, limited to ten items, bounded to 900 characters per excerpt and 6,400
   characters total.
6. `/api/chat` passes memory separately from recent history. The live, dynamic
   DAG, process-isolated team, and planner prompt builders inject it as its own
   system context before recent messages, preventing downstream history slices
   from discarding it.
7. Durable workflow resume reloads both recent history and memory from the
   persisted conversation instead of starting with an empty prompt context.
8. The project-memory setting remains an explicit opt-out. When the client
   sends `settings.memory: false`, retrieval and injection are skipped.
9. Memory remains workspace-scoped through the same authenticated store
   boundary; a conversation identifier from another tenant returns 404.

The selected approach is extractive memory instead of an additional model-based
summarization call. It adds no provider latency or cost, is deterministic in
tests, and cannot rewrite the user's own words. Its limit is intentional: it is
not a semantic lifetime knowledge graph. A future durable memory table or
asynchronous summarizer can replace the scan after requirements for correction,
deletion, provenance, and summarization cost are defined.

## Errors, Failed Approaches, And Corrections

| ID | Problem found | Correction |
| --- | --- | --- |
| B01 | The initial backlog document called a dirty worktree clean and left implemented items marked pending. | Replaced it with this code-backed final record and accurate local status. |
| B02 | Browser storage was treated as the durable source of conversation history. | Added server-owned conversations and messages with pagination and workspace scope. |
| B03 | Validation rejected an attachment-only message. | Validation now accepts a message with text or at least one nonempty attachment field. |
| B04 | A present but empty `attachments: []` was confused with readable content in another path. | Validation now checks effective attachment content rather than array presence. |
| B05 | Attachment data URLs could make persisted workspace snapshots exceed browser storage. | Binary data URLs are stripped from the workspace snapshot while metadata is retained. |
| B06 | Broad attachment passthrough implied formats were readable when the runtime only handled part of them. | Added strict attachment fields and explicit parser status/reason output. |
| B07 | Knowledge search returned retrieval-only fields such as lexical score, semantic score, and embedding metadata into `/api/chat`; the strict chat schema rejected the real browser request with HTTP 400. | The browser now removes retrieval-only fields before sending knowledge context. |
| B08 | Large uploads first reached the parser before the HTTP boundary reported the failure. | Added a bounded JSON body limit with `payload_too_large` error classification. |
| B09 | Express oversized-body errors were normalized to the generic `request_failed` code. | The error mapper now preserves status 413 as `payload_too_large`. |
| B10 | Synchronous recursive repository traversal could block the event loop under concurrent reads. | Repository tree traversal uses asynchronous filesystem operations and directory-mtime caching with coalesced rebuilds. |
| B11 | Buffering model output delayed the first useful token. | Provider and workflow streams send token events incrementally, with tests asserting output before provider completion. |
| B12 | SSE backpressure and multiple terminal callbacks could create slow-client or duplicate-cleanup defects. | SSE writes are bounded, an overflowing response is destroyed, and finish/close settle one terminal outcome. |
| B13 | Client cancellation could leave a specialist or provider request active. | Cancellation aborts the provider and worker, force-terminates children/containers, and is covered by cleanup tests. |
| B14 | Node child-process IPC cannot be reused across a container boundary. | Specialist containers use bounded JSON lines over stdin/stdout. |
| B15 | Container configuration could silently degrade to host execution. | Container mode validates runtime, image, limits, and protocol and otherwise fails closed. |
| B16 | Multi-file apply had a journal but no failure-injection proof of rollback after a middle rename. | Added a deterministic middle-rename test that restores every destination. |
| B17 | A dead letter could be replayed repeatedly or ignored after replay. | Replay marks the letter and requeues once; later replay is an idempotent no-op and ignore after replay conflicts. |
| B18 | Provider downgrade/rollback needed both durable history and duplicate protection. | Added workspace state and transition records; invalid repeated transitions return conflict without duplicate state. |
| B19 | Process-local metrics could not describe a multi-process deployment. | Added authenticated external snapshots with collector identity, upsert keys, scoped listing, and aggregation. |
| B20 | PostgreSQL migration hit SQLite-only identity DDL and row-count risk. | Added DDL translation, exact table/schema checks, transactional copy, row-count verification, sequence reset, and rollback schema. |
| B21 | Live PostgreSQL testing cannot run without a database URL. | The real test is explicitly skipped and `--dry-run` remains independently useful instead of faking a live pass. |
| B22 | Real container tests cannot run without a built image. | Mock protocol tests always run; image lifecycle tests are gated and reported as skipped when an image is absent. With Docker prepared, both real lifecycle tests now pass. |
| B23 | The planner HTTP test attempted to use a conversation before creating its fixture conversation. | The test now creates the conversation first, matching the real foreign-key contract. |
| B24 | An attachment UI test used a type no longer accepted by the bounded fixture and had an incorrect callback type. | The fixture now uses an allowed text type and the callback is typed against the real attachment shape. |
| B25 | Browser E2E still expected a stale five-node DAG. | It now expects the autonomous four-node fallback graph and reports request/response diagnostics on failure. |
| B26 | The documentation tree contained stale links and obsolete claims. | Link auditing is part of the final checks and stale production claims are corrected here. |
| B27 | Long conversations persisted early facts but never sent them after they fell outside the recent-message window. | Added bounded long-term retrieval, durable preference retention, and separate memory injection across solo, team, DAG, resume, and planner paths. |
| B28 | A zero-value memory option would have selected the entire array through `slice(-0)`. | The durable-fact branch now explicitly returns an empty selection when its limit is zero and has a bounded-option test path. |
| B29 | React hydration and autosave callbacks caused ESLint hook warnings. | State setters and callbacks are stable `useCallback` values, the initial snapshot is held in a ref, and effects declare the real values they read. |
| B30 | PostgreSQL sequence reset called `setval(..., 0, false)` for copied tables with no rows, which exceeds the sequence minimum of 1. | Empty tables now reset their sequence to `1` with `is_called = false`; populated tables retain the copied maximum with `is_called = true`. The embedded PostgreSQL test covers the empty-table boundary. |
| B31 | The first real specialist-container probe supplied a live provider flag but omitted the required endpoint, so the parent rejected the synthetic model call before the container protocol could complete. | The probe now includes a valid synthetic endpoint matching the mocked provider. The corrected test executes the real image, exchanges `model_request`/`model_response` over JSON lines, returns the expected content, and exits cleanly. |

## Failed Environment Approaches

- Early container verification was blocked because Windows had
  `hypervisorlaunchtype Off` and the WSL2/Virtual Machine Platform features
  were disabled. Enabling those features and restoring the hypervisor launch
  type fixed Docker after a Windows restart. Existing containers, images, and
  the custom Docker WSL data directory were left intact.
- The first Docker-capable focused run passed the host sandbox and failed the
  specialist probe because the synthetic provider configuration lacked an
  endpoint. Adding the endpoint corrected the test fixture; no sandbox or
  worker security check was bypassed.
- Direct SSH access to GitHub failed on ports 22 and 443 in the earlier
  environment. That did not prevent the later verified branch push through the
  working HTTPS transport.
- The first hosted run attempt was not observable. The later mandatory hosted
  run `50219528262` supplied execution evidence; configured but undispatched
  optional jobs remain explicitly unverified.

## Verification Evidence

Local command:

```powershell
npm.cmd run verify
```

Result on 2026-12-16 after the Docker-backed verification iteration:

- ESLint: 0 errors, 0 warnings.
- Server type check: passed.
- Frontend TypeScript build check: passed.
- Backend tests: 134 total, 133 passed, 0 failed, 1 skipped.
- Frontend tests: 26 passed in 5 files.
- Production build: passed after transforming 1,852 modules.
- Documentation audit: passed for 293 links across 49 Markdown files.
- Embedded PostgreSQL migration: 4 total, 4 passed, 0 failed, 0 skipped
  against PostgreSQL 17.12, including live copy, schema rollback, verification,
  and an empty identity-backed table.
- Production dependency audit: `npm audit --omit=dev --audit-level=high`
  reported 0 vulnerabilities.
- `git diff --check`: passed; Git emitted only Windows line-ending conversion
  warnings for files stored with LF.

The later P1 closeout reran the aggregate gate on 2026-12-18:

- ESLint, server checked JavaScript, and both TypeScript references passed;
- backend tests: 172 discovered, 163 passed, 0 failed, 9 environment-gated
  skips;
- frontend tests: 26 passed in 5 files;
- production build: 1,852 modules and 32 chunks, with entry and shared
  JavaScript bundles at 259.15 kB and 168.98 kB;
- browser E2E: four tasks, four PIDs, ten ordered events, reload, resume,
  cancellation cleanup, worker management, and clean profile teardown;
- real Docker and rootless Podman tests: 11 sandbox and 5 specialist tests
  passed on each runtime;
- production dependency audit: 0 vulnerabilities.

Dedicated PostgreSQL command:

```powershell
npm.cmd run test:postgres:embedded
```

This command passed 4 of 4 tests. The one backend skip in the separate standard
`npm run verify` pass is:

1. PostgreSQL migration copy and rollback, because
   `TANDEM_TEST_POSTGRES_URL` is unset; the dedicated embedded command above
   ran this test successfully.

The real sandbox and specialist tests did not skip in the Docker-backed
verification run because both test images were explicitly configured.

Browser E2E evidence from the latest Docker-preferred run:

- production shell opened successfully;
- autonomous fallback planner produced four tasks;
- ten ordered `workflow_event` records were persisted and replayed;
- roles were `researcher`, `coder`, `reviewer`, and `synthesizer`;
- persisted workflow and tasks reloaded after the run;
- a failed synthesis resumed and completed with `attemptCount: 2`;
- cancellation left active provider requests at zero;
- the production client rendered the persisted specialist process IDs and the
  final synthesis text.
- the run recorded ten provider requests across researcher, coder, reviewer,
  and synthesizer roles;
- the cancelled workflow produced no active provider requests after cleanup.

The memory-specific tests cover:

- an early name and unrelated durable editor preference surviving beyond the
  24-message recent window;
- bounded item count, excerpt size, total size, and sequence deduplication;
- rejection when another tenant requests the same conversation identifier;
- the real `POST /api/chat` HTTP path carrying memory into the provider prompt;
- memory appearing before recent history and surviving prompt construction.

Documentation audit command:

```powershell
npm.cmd run audit:docs
```

The final audit passed with 293 checked links across 49 Markdown files.

Checks not run or not available locally:

- optional hosted browser, real-container, and protected live-provider jobs;
- PostgreSQL migration against a separately managed staging or production
  server;
- Podman execution of the sandbox and specialist images;
- Docker execution on operating systems other than the local Windows/Docker
  Desktop environment;
- browser E2E on platforms other than the local Windows environment;
- public deployment, load balancer, multi-host, failover, or security audit.

## GitHub Connection Procedure

The mandatory hosted path has already been observed. To exercise the optional
jobs after confirming repository credentials and environment setup:

```powershell
gh workflow run ci.yml -f run_browser_e2e=true
gh workflow run ci.yml -f run_container_integration=true
gh workflow run ci.yml -f run_real_provider_smoke=true
```

Open GitHub Actions and record each actual job result. The browser, container,
and protected live-provider jobs are manual `workflow_dispatch` jobs and must
be started explicitly. The live-provider job also requires the
`real-provider-smoke` environment and its provider secret.

## Remaining Production Boundaries

- Replace the synchronous SQLite runtime with an async PostgreSQL data layer
  before horizontal API scaling.
- Add row-level tenant security or stronger physical isolation for a real SaaS
  product.
- Replace SQLite task claiming with a PostgreSQL `SKIP LOCKED` or dedicated
  queue design before multi-host workers.
- Rehearse migration, rollback, and reconciliation against a target staging
  database; the mandatory hosted CI PostgreSQL service has run.
- Exercise the specialist image on Podman and on every additional supported
  container engine used by deployment.
- Observe optional hosted integration jobs and configure branch protection.
- Add an asynchronous, deletable long-term memory store if conversations must
  retain facts beyond the bounded 160-message retrieval scan.
- Add OCR, audio/video processing, or a managed multimodal provider deliberately
  behind new size, cost, and privacy controls.
- Add retention jobs, backup/restore drills, incident response, and operator
  runbooks for the active production database.
- Add full browser E2E, security, contention, and failure-injection suites to a
  release gate.
- Commit and push the reviewed P1 tree, then observe the resulting hosted run.

## Final Assessment

The requested backlog is no longer a skeletal checklist. It is a working local
implementation with durable state, strict request contracts, tenant checks,
operator controls, bounded parsers, failure recovery, and local verification.

The important limitation is also part of the engineering result: this is a
strong single-machine product foundation, not a fully production-ready
distributed platform. PostgreSQL, Docker sandbox, specialist containers, and
rootless Podman are exercised locally; multi-host PostgreSQL failover and the
optional hosted Podman path remain unverified. The mandatory hosted CI path
passed while optional integration jobs remain explicitly undispatched.
