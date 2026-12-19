# Module Map and Ownership Guide

This document explains how the source tree is divided after the readability
refactor. It covers the intended owner of each module, the boundaries between
layers, where new work should go, and the rules that keep the split useful.

The short version: public entry points stay stable, implementation details
move into small modules with one reason to change, and React lifecycle logic
stays in React components where its state and effects are visible.

For system behavior and runtime flows, start with
[production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).
For commands and configuration, see [README.md](README.md).

## Refactoring Rules

Three rules guided the split:

1. Preserve every existing command, import path, HTTP route, SSE event,
   persisted field, and report key.
2. Group code by ownership and change frequency, not just by file type.
3. Keep orchestration and state transitions visible at the facade. Put
   independent parsing, validation, rendering, and transport work behind it.

The result is a facade pattern. Existing files such as
[server/app.mjs](../server/app.mjs), [server/runtime.mjs](../server/runtime.mjs),
and [scripts/browser-e2e.mjs](../scripts/browser-e2e.mjs) remain the paths
that package scripts, tests, and users already know. Their implementation
now lives in focused modules under matching directories.

This pattern was chosen over these alternatives:

| Alternative | Why it was not chosen |
| --- | --- |
| Keep monoliths and add section comments | Comments do not stop unrelated changes from colliding in the same file, and imports still hide dependencies. |
| Rename every entry point to match new folders | It would break scripts, documentation, tests, deep imports, and operator habits for no product benefit. |
| Split only by generic technical layer | A generic `helpers` or `utils` tree hides domain ownership and encourages circular imports. |
| Move all state into a global store or framework | It would be a behavior rewrite. The task was structural, and React state/effect ordering is part of the current behavior. |
| Automatically extract every function | Mechanical extraction creates chatty modules, duplicated types, and weak boundaries. |

The rule of thumb is simple: a module should have one reason to change and
one clear caller. A file approaching 1,000 lines is a review trigger. Size
alone is not a failure, but a large file usually contains more than one
responsibility or too much inline protocol code.

## Server Module Ownership

### Composition and HTTP Transport

The server begins at [server/index.mjs](../server/index.mjs), then enters
`createTandemApi` in [server/app.mjs](../server/app.mjs).

| Area | Location | Owns | Does not own |
| --- | --- | --- | --- |
| Application assembly | `server/app.mjs`, `server/app-support.mjs` | Dependency creation, middleware order, security headers, request context, route registration, shutdown, error mapping | Domain SQL, provider message construction, workflow scheduling |
| Auth and workspace routes | `server/routes/system-auth.mjs`, `workspace-conversations.mjs` | Registration, sessions, MFA, workspace selection, snapshots, members, conversations | Password primitives, SQL schema, UI state |
| Chat and workflow routes | `server/routes/chat-workflows.mjs` | Request validation, stream admission, starting orchestration, persistence hooks | DAG algorithm, model/tool loop, child process protocol |
| Operations routes | `server/routes/operations.mjs` | Dead letters, provider rollback, external metrics, audit/usage/health endpoints | Background scheduling logic, database connection setup |
| Run and knowledge routes | `server/routes/runs-knowledge.mjs` | Agent runs, traces, durable workflow reads, knowledge ingestion/search | Embedding math, workflow execution, repository search |
| Worker routes | `server/routes/workers.mjs` | Owner-facing worker inventory, registration, disable, signing keys, attestations, metrics | Remote process execution, lease reconciliation |

Route modules receive a shared context and register handlers. They should
not create their own database connection, provider client, or child process.

### Multi-Agent Orchestration

The stable public facade is
[server/multi-agent-orchestrator.mjs](../server/multi-agent-orchestrator.mjs).
Its implementation is under `server/orchestrator/`.

| Module | Responsibility |
| --- | --- |
| `orchestrator/shared.mjs` | Constants, specialist roles, model selection map, worker environment allowlist, default DAG definition |
| `orchestrator/support.mjs` | Environment filtering, message summaries, truncation, safe integers, SSE framing, exit/abort helpers, best-effort logging |
| `orchestrator/protocol.mjs` | Parent/worker IPC contract: model requests, tool requests, specialist message construction, conversation-memory injection |
| `orchestrator/team.mjs` | Sequential team-mode execution over the same four specialist roles |
| `orchestrator/dag.mjs` | Parallel DAG execution, workflow checkpoints, cancellation, durable resume, task scheduling, terminal output selection |
| `orchestrator/workers.mjs` | Child-process construction and role worker creation |
| `agent-worker.mjs` | Child-side entry point. It handles IPC requests and never receives provider credentials directly |

Keep `agent-worker.mjs` small and protocol-focused. If a specialist needs a
new capability, add a typed request to `protocol.mjs` and handle it in the
parent. Do not let the worker bypass parent authority for credentials,
network access, repository writes, persistence, or cancellation.

SSE transport and stream admission belong in `server/sse.mjs` and
`server/app-support.mjs`. Do not duplicate backpressure or disconnect logic
inside each orchestrator.

### Model Runtime, Planning, and Streaming

The stable facade is [server/runtime.mjs](../server/runtime.mjs).

| Area | Location | Responsibility |
| --- | --- | --- |
| Chat and workflow streams | `runtime/chat.mjs` | Demo chat, live chat, workflow run streaming, provider deadlines, cancellation |
| Prompt assembly | `runtime/messages.mjs` | Live messages, workflow messages, conversation memory, retrieval context, attachment summaries |
| Model/tool loop | `runtime/model-loop.mjs` | Bounded assistant rounds, tool validation, usage accumulation, tool trace hooks |
| Repository tools | `runtime/repository-tools.mjs` | Tool schemas, argument validation, dispatch to repository service, bounded trace serialization |
| Runtime helpers | `runtime/shared.mjs` | Runtime limits and shared constants |
| Standalone planning | `server/planner.mjs` | Autonomous plan creation, deterministic demo answers, workflow templates and timing helpers |
| Provider boundary | `server/provider.mjs`, `provider-state.mjs` | OpenAI/Ollama/compatible/demo selection, health checks, streamed completion parsing, failure state |
| Task graph contracts | `server/task-graph.mjs`, `task-runtime.mjs` | Graph validation, cycle checks, queue state, retries, leases, checkpoint and resume semantics |

The model/tool loop owns the sequence of model calls and tool calls. The
repository service owns path safety and file transactions. The route owns
request/response lifecycle. Do not move one layer's policy into another.

### Local Persistence and Identity

[server/database.mjs](../server/database.mjs) remains the SQLite
`WorkspaceStore` facade. Schema setup, connection handling, migrations, and
public methods stay there or in `server/migrations.mjs`. SQL domain methods
live under `server/database/` and receive the store instance explicitly.

| Module group | Responsibility |
| --- | --- |
| `database/helpers.mjs` | Bound checks, SQLite busy handling, retry/sleep primitives |
| `database/auth-workspace.mjs` | Users, sessions, MFA persistence, workspace membership, audit and usage records |
| `database/conversations.mjs` | Conversation rows, messages, history, memory retrieval, planner runs |
| `database/runs-knowledge.mjs` | Agent runs, specialist executions, handoffs, tool traces, knowledge chunks and retrieval |
| `database/workflows.mjs`, `workflow-lifecycle.mjs` | Durable workflow tasks, attempts, leases, events, cancellation, resume, reconciliation |
| `database/workers.mjs` | Remote workers, signing keys, attestation challenges, admission leases, runtime metric snapshots |
| `database/operations-repository.mjs` | Dead letters, provider state and rollback, external metrics, repository proposal persistence |
| `database/database-state.mjs` | Workspace snapshot get/save/delete, housekeeping, health, interrupted-run recovery, checkpoint helpers |

Security primitives such as password hashing, cookie/CSRF checks, MFA TOTP,
rate limits, and input schemas live in `server/auth.mjs`, `server/security.mjs`,
`server/mfa.mjs`, and `server/validation.mjs`. Database modules store hashes
and timestamps; they do not make authentication policy decisions.

### Repository, Attachments, Retrieval, and Sandbox

[server/repository.mjs](../server/repository.mjs) is the repository service
facade. Implementation fragments under `server/repository/` are attached to
its instance by the facade.

| Module | Responsibility |
| --- | --- |
| `repository/shared.mjs` | Limits, ignored paths, editable extensions, path containment, symlink checks, hashing, diff stats, transaction restore helpers |
| `repository/tree.mjs` | Asynchronous recursive tree listing, mtime-keyed directory cache, reads, search, quota measurement, baseline hashes |
| `repository/proposals.mjs` | Proposal create/read/list/reject, approval and staleness checks, multi-file transaction apply, rollback, recovery |
| `repository-manager.mjs` | Per-workspace repository lifecycle and lookup |
| `attachment-parser.mjs` | Size limits, MIME/extension routing, text/PDF/Office/image metadata and extracted text |
| `semantic-search.mjs` | Local semantic/hybrid retrieval boundary |
| `sandbox.mjs`, `specialist-container.mjs` | Local or container execution, image checks, isolation policy, bounded output and timeouts |
| `attestation.mjs` | Worker challenge/signature verification and attestation freshness |

Repository write authority ends at `repository/proposals.mjs`. Tools may
propose files, but an explicit human approval and transaction apply are
separate operations. Sandbox execution never implies repository write access.

### Distributed Runtime and PostgreSQL

The distributed API facade is
[server/distributed/http-api.mjs](../server/distributed/http-api.mjs).
The PostgreSQL store facade is
[server/distributed/postgres-workflow-store.mjs](../server/distributed/postgres-workflow-store.mjs).

| Area | Location | Responsibility |
| --- | --- | --- |
| Distributed entry points | `distributed/api-index.mjs`, `bootstrap-index.mjs`, `worker-index.mjs`, `repository-index.mjs`, `sandbox-index.mjs` | Process startup for each role |
| HTTP assembly | `distributed/http/app.mjs` | Middleware, route groups, dependencies, health and error handling |
| HTTP security | `distributed/http/security.mjs` | Public auth, bearer tokens, worker/internal auth, rate limiting, workspace resolution |
| HTTP routes | `distributed/http/worker-routes.mjs`, `workflow-routes.mjs`, `model-routes.mjs` | Transport for worker lifecycle, durable workflows, model effects |
| HTTP support | `distributed/http/support.mjs` | Body/query validation, stable JSON hashing, SSE frames, slow-client cleanup, errors |
| PostgreSQL SQL groups | `distributed/postgres-store/workspaces-workers.mjs`, `workflows-attempts.mjs`, `workflow-recovery.mjs`, `coordination.mjs`, `repository-sandbox.mjs`, `helpers.mjs` | SQL methods grouped by aggregate and transaction boundary |
| Shared distributed contracts | `distributed/schema.mjs`, `configuration.mjs`, `store-factory.mjs` | Schema, validated configuration, SQLite/PostgreSQL selection |
| Coordination | `distributed/lease-reconciler.mjs`, `event-hub.mjs`, `model-effect.mjs`, `worker-agent.mjs`, `repository-authority.mjs` | Lease reconciliation, event fanout, provider effect execution, worker loop, repository authority |
| Operations support | `distributed/metrics.mjs`, `worker-metrics.mjs`, `sandbox-broker.mjs`, `sqlite-workflow-store.mjs`, `bootstrap.mjs` | Metrics, worker sampling, brokered sandbox work, SQLite adapter, system bootstrap |

The distributed HTTP layer depends on the store interface, not on SQLite or
PostgreSQL classes. A behavior added to both stores needs the same contract,
transaction meaning, idempotency semantics, and tests in both adapters.

### API Contracts

[server/openapi.mjs](../server/openapi.mjs) exports the document from
`server/openapi/document.mjs`.

| Location | Responsibility |
| --- | --- |
| `openapi/document.mjs` | Final composition of info, servers, security, paths, schemas |
| `openapi/components.mjs`, `helpers.mjs` | Security schemes, shared parameters, response/ref helpers |
| `openapi/paths/*.mjs` | Path and operation definitions grouped by API domain |
| `openapi/schemas/*.mjs` | Request, response, error, workflow, worker, knowledge, and repository schemas |
| `server/contracts.d.ts`, `server/express.d.ts` | Server-side type contracts and Express augmentation |

When a route changes, update its handler, validation, tests, OpenAPI path,
and response schema together. Do not let OpenAPI become a second,
inconsistent API implementation.

### API Integration Test Ownership

The former `server/api.test.mjs` monolith is split by API concern so a
failing contract points directly to its owner.

| Test module | Owns |
| --- | --- |
| `server/api-system-auth.test.mjs` | Health, static shell access, sessions and CSRF, reauthentication, MFA, viewer restrictions, membership, rate limits, snapshots, audit, and usage |
| `server/api-chat.test.mjs` | Authenticated chat, knowledge retrieval, provider deadlines, and the Ollama-compatible repository-tool loop |
| `server/api-team-dag.test.mjs` | Four-role process-isolated teams, DAG event ordering and persistence, request graph validation, resume replay, and early token streaming |
| `server/api-workers.test.mjs` | Worker attestation and key ownership, streaming admission, request leases, and worker claim metrics |
| `server/api-worker-process.test.mjs` | Exact terminal-event replay, parent authorization for worker tools, forced crashes, and cancellation cleanup |
| `server/api-operations.test.mjs` | Startup recovery, autonomous planning, provider rollback, dead-letter handling, durable conversations and memory, and external metrics |
| `server/api-knowledge-repository.test.mjs` | Knowledge CRUD and search, workflow-run history, repository containment and tree cache, and proposal approval, rejection, expiry, and quota |
| `server/api-runtime-provider.test.mjs` | Provider text and SSE parsing, slow-client overflow, terminal stream accounting, cancellation, and provider/metric failure paths |
| `server/api-boundaries.test.mjs` | JSON body and attachment limits at the HTTP boundary |
| `server/api-test-support.mjs` | Shared authenticated fixtures and test utilities; this module does not own test cases |

Run the full current set with `npm.cmd run test:backend`. Put a new scenario
in the module that owns the contract under test. Add a shared fixture to
`server/api-test-support.mjs` only when multiple API modules need the same
setup.

## Frontend Module Ownership

The frontend root is [src/App.tsx](../src/App.tsx). It owns session
restoration, account state, workspace selection, hydration, top-level view
selection, and connection of the authenticated client.

| Area | Location | Responsibility |
| --- | --- | --- |
| Workspace controller | `src/components/WorkspaceApp.tsx` | Workspace state coordination, persistence/sync, operations, view routing, shared modal state |
| Chat workspace | `src/components/WorkspaceView.tsx` | Conversation rendering, composer integration, workflow/process evidence panels, empty and loading states |
| Workspace operations | `src/components/workspace/chat-run.ts`, `chat-cancel.ts`, `ui-actions.ts`, `workflow-actions.ts`, `workflow-resume.ts` | Operation functions that need component refs, setters, active streams, and client calls |
| Workspace model helpers | `src/components/workspace/model.ts`, `operation-types.ts` | Pure task/conversation/workflow transforms, queued tasks, status settlement, shared operation types |
| Review drawer | `src/components/CodeDrawer.tsx` | Drawer lifecycle, editor state, proposal review, approval, apply, history switching, focus and keyboard behavior |
| Review submodules | `src/components/code-drawer/ProposalHistory.tsx`, `model.ts` | Proposal/history rendering and pure formatting/grouping helpers |
| Workflow screen | `src/components/WorkflowsView.tsx` | Workflow list/editor/history screen state and composition |
| Workflow submodules | `src/components/workflows/*Dialog.tsx`, `model.ts`, `dialog.ts` | Editor, history, trace dialogs and pure workflow view helpers |
| Feature screens | `src/components/AgentsView.tsx`, `WorkersView.tsx`, `LibraryView.tsx`, `ProjectsView.tsx` | Domain-specific screens and their local UI state |
| Chat primitives | `src/components/AgentPanel.tsx`, `Composer.tsx`, `Sidebar.tsx`, `PageHeader.tsx`, `Toast.tsx` | Reusable chat, input, navigation, heading, and notification UI |
| Modals and keyboard | `src/components/SettingsModal.tsx`, `CommandPalette.tsx`, `src/hooks/useDialogFocus.ts` | Settings, command navigation, modal focus trapping, Escape/Tab restoration |
| API client | `src/workspace-client.ts` | Typed auth, workspace, chat, workflow, worker, knowledge, and repository HTTP calls |
| Shared domain logic | `src/task-graph.ts`, `src/lib.ts`, `src/storage.ts`, `src/types.ts`, `src/data.ts` | Graph transforms, SSE/file helpers, local cache/sync metadata, shared types, starter data |
| Application entry | `src/main.tsx` | React root and global stylesheet import |

### Why React State Stays in Components

The split deliberately does not move `useState`, effects, event handlers, or
dialog focus logic into generic service classes.

- Effects depend on component mount order, prop identity, refs, and cleanup.
  Moving them into plain modules hides those lifetimes and can change
  cancellation or stale-state behavior.
- Dialog focus restoration needs the actual trigger element and React event
  ordering. `useDialogFocus` is reusable because focus trapping is a complete
  concern; individual dialog state remains with the dialog.
- Keyboard shortcuts must know which overlay is mounted. The component tree
  is the source of truth for modal priority and guarded commands.
- Pure state transitions and formatters are safe to move into `.ts` modules.
  Operations may move into workspace helper modules when they receive an
  explicit context object rather than importing component state.

Use this test when splitting a component: if code needs JSX, hooks, refs,
event handlers, or render-time closures, keep it in the component or a
dedicated child component. If code is deterministic input-to-output logic,
move it to a `model.ts` or domain helper and test it directly.

## Stylesheet Ownership

[src/styles.css](../src/styles.css) is an ordered manifest. CSS cascade
order is behavior, so do not alphabetize or casually move imports.

| Order group | Files | Responsibility |
| --- | --- | --- |
| Foundation | `styles/base.css` | Tokens, reset, global typography, shared primitives |
| Application shell | `styles/sidebar.css`, `topbar.css`, `workspace-shell.css` | Navigation rail, top bar, main layout regions |
| Primary workspace | `styles/chat-messages.css`, `composer.css`, `agent-panel.css` | Messages, conversation input, agent status |
| Shared page layouts | `styles/shared-layouts.css` | Common page headers, scroll regions, reusable page structure |
| Feature surfaces | `styles/workflows.css`, `workflows/*.css`, `agents.css`, `workers.css`, `projects.css`, `library.css` | Feature-specific layouts and components |
| Review and overlays | `styles/code-drawer.css`, `code-review-proposals.css`, `modals.css`, `settings.css`, `toast.css` | Drawer, proposal history, dialogs, settings, notifications |
| Identity | `styles/identity-workspace.css` | Authentication and workspace-selection surfaces |
| Responsive layer | `styles/responsive.css`, `responsive/layout.css`, `compact.css`, `auth-and-motion.css` | Breakpoints and reduced-motion behavior |

Feature selectors belong with the feature that renders them. Shared tokens
and primitives belong in `base.css`. Responsive overrides should reference
the owning feature rather than introducing a parallel selector vocabulary.

When adding CSS:

1. Add the rule to the existing feature module if one owns the selector.
2. Create a focused module only for a new feature surface.
3. Add its import to `src/styles.css` at the cascade position where it
   belongs.
4. Check desktop and mobile layouts through `npm.cmd run qa:visual` and the
   frontend tests.

## Benchmark and Script Ownership

The executable scripts remain at their historical paths because `package.json`,
CI, documentation, and users call those paths directly.

| Entry point | Modules | Owns |
| --- | --- | --- |
| [scripts/stress-api.mjs](../scripts/stress-api.mjs) | `stress-api/profiles.mjs`, `runtime.mjs`, `load-runner.mjs`, `fixtures.mjs`, `probes.mjs`, `process-metrics.mjs`, `summary.mjs` | Closed-loop API capacity, k6 integration, health/write/rate-limit probes, process sampling, summary JSON |
| [scripts/stress-scale.mjs](../scripts/stress-scale.mjs) | `stress-scale/profiles.mjs`, `runtime.mjs`, `load-runner.mjs`, `correctness.mjs`, `probes.mjs`, `summary.mjs` | Repository/workspace scale, mixed-load behavior, correctness and degradation checks |
| [scripts/sse-capacity.mjs](../scripts/sse-capacity.mjs) | `sse-capacity/profiles.mjs`, `runtime.mjs`, `provider.mjs`, `sse-client.mjs`, `levels.mjs`, `probes.mjs`, `summary.mjs`, `utils.mjs` | Concurrent SSE streams, first event latency, event interval percentiles, cancellation/disconnect cleanup, slow readers |
| [scripts/dag-capacity.mjs](../scripts/dag-capacity.mjs) | `dag-capacity/profiles.mjs`, `runtime.mjs`, `provider.mjs`, `stream.mjs`, `levels.mjs`, `analysis.mjs`, `persistence.mjs`, `summary.mjs`, `utils.mjs` | Durable DAG concurrency, role overlap, workflow event timing, provider interval analysis, persistence checks |
| [scripts/browser-e2e.mjs](../scripts/browser-e2e.mjs) | `browser-e2e/provider.mjs`, `process-helpers.mjs`, `navigation.mjs`, `workflows.mjs` | Headless Edge flow: registration, worker UI, successful DAG, reload persistence, failed run, durable resume, cancellation, PID reaping, JSON report |
| [scripts/visual-qa.mjs](../scripts/visual-qa.mjs) | `visual-qa/viewports.mjs`, `auth.mjs`, `artifacts.mjs`, `runtime-fixture.mjs`, `runtime-preview.mjs`, `procedure-checks.mjs` | Auth and workspace checks, desktop/mobile screenshots, runtime evidence fixture/panel, proposal lifecycle, overlay and keyboard behavior |
| `scripts/remote-worker.mjs` | None of the benchmark trees | Standalone remote worker runtime and control loop |
| `scripts/rehearse-single-host-failures.mjs` | None of the benchmark trees | Single-host failure rehearsal and evidence collection |
| `scripts/start-tandem.mjs` | `start-tandem/args.mjs`, `checks.mjs`, `system.mjs`, `probes.mjs`, `preflight.mjs`, `runner.mjs` | One-click preflight and startup for local, distributed, and combined modes; local package, model, Docker, Compose, and image verification; reuse, readiness, and process cleanup |
| `start-tandem.cmd` | None | Windows double-click/command entry point that locates Node and forwards arguments to the startup runner |

Shared browser, fixture, process, and statistics helpers live in
`scripts/lib/`. Move a helper there only when at least two scripts need the
same generic behavior and it has no feature-specific report fields.

Do not merge the SSE and DAG mock providers merely because they look similar.
They deliberately measure different things:

- SSE provider timing observes stream event cadence and cancellation.
- DAG provider timing observes role parallelism, dependency overlap, and
  durable workflow progress.

Their profiles, status thresholds, and output reports are independent
contracts.

## Where New Features Belong

Use the following map before creating a file.

| Change | Primary locations | Required companions |
| --- | --- | --- |
| New HTTP endpoint | Matching `server/routes/*.mjs` or `server/distributed/http/*-routes.mjs` | Validation, handler tests, OpenAPI path/schema when public |
| New workspace mutation | Route, `WorkspaceClient`, database method | Snapshot/schema validation, frontend update, cross-workspace isolation test |
| New DAG task behavior | `server/orchestrator/dag.mjs`, `task-runtime.mjs` | Persistence in SQLite and PostgreSQL adapters, event and resume tests |
| New specialist role or handoff | `orchestrator/shared.mjs`, `protocol.mjs`, role worker config | Worker/process test, frontend labels, browser or integration coverage |
| New model provider capability | `server/provider.mjs`, `runtime/messages.mjs`, `runtime/model-loop.mjs` | Configuration, timeout/error behavior, stream parser test, usage handling |
| New repository tool | `runtime/repository-tools.mjs` | Repository implementation, path/size limits, trace redaction, tests |
| New attachment type | `server/attachment-parser.mjs` | Size/MIME boundary, extraction failure handling, UI preview behavior |
| New durable operation | Task/store contract, orchestrator, reconciler | Retry/idempotency semantics, lease behavior, dead-letter path, event replay |
| New frontend screen | `App.tsx` view wiring, feature component, feature CSS | Navigation entry, client methods, accessible focus/close behavior, component test |
| New dashboard/benchmark metric | Matching `scripts/<suite>/summary.mjs` or `probes.mjs` | Profile/config wiring, threshold logic, report compatibility, performance doc |
| New visual check | `scripts/visual-qa/procedure-checks.mjs` or `artifacts.mjs` | Stable screenshot name, overflow assertion, JSON field, cleanup |
| New browser E2E scenario | `scripts/browser-e2e/workflows.mjs` or `navigation.mjs` | Provider state, process reaping assertion, report field, cleanup |

If one change crosses several rows, implement the contract from the inside
out: types and validation, storage, runtime, transport, frontend, then tests
and documentation.

## Shared-Helper Boundaries

Shared helpers should be small, deterministic, and domain-neutral.

- `server/database/helpers.mjs` is for SQLite mechanics, not business rules.
- `server/orchestrator/support.mjs` is for protocol-safe utilities. Do not
  put store access or provider calls there.
- `server/runtime/shared.mjs` contains bounded runtime constants. Provider
  clients and message builders import those constants instead of copying
  magic numbers.
- `repository/shared.mjs` holds repository policy constants and file-safety
  checks. Proposal transaction logic remains in `proposals.mjs`.
- `src/components/workspace/model.ts` holds pure frontend transforms. It
  must not perform network calls or read browser storage.
- `scripts/lib/` is for reusable automation primitives: browser CDP control,
  repository fixture creation, stress math, and process-tree sampling.

Avoid a generic `utils.mjs` when the code has a domain. A named module makes
the ownership boundary visible and prevents unrelated helpers from becoming
a dependency hub.

## Dependency Direction

The refactor keeps dependency flow one way:

```text
entry point / facade
  -> feature orchestration module
    -> domain rule or service module
      -> validation / shared primitives
        -> standard library and external packages
```

Facades may import implementation modules. Implementation modules must not
import their facade back. That rule prevents cycles while preserving the old
public entry point.

On the server, HTTP transport calls runtime services. Runtime services call
provider and repository boundaries. Only the database layer talks to SQL.
The distributed HTTP layer talks to a store interface and never imports a
specific SQLite or PostgreSQL connection.

On the frontend, `App.tsx` composes workspace behavior. `WorkspaceApp.tsx`
coordinates state and operations. Views render props and local interaction
state. Shared model helpers remain pure. API calls stay in
`workspace-client.ts` or explicit operation modules.

## Migration Notes

The refactor intentionally preserves these compatibility surfaces:

- `package.json` script names and script entry files.
- Existing imports from facades such as `server/runtime.mjs`,
  `server/multi-agent-orchestrator.mjs`, `server/repository.mjs`, and
  `server/openapi.mjs`.
- CLI flags and profile selection in benchmark scripts.
- JSON report keys used by benchmark, browser E2E, and visual QA outputs.
- SSE event names and payload fields consumed by the frontend.
- SQLite and PostgreSQL schema meaning, transaction boundaries, lease
  semantics, and idempotency keys.
- CSS import order and responsive breakpoints.

When moving code out of a facade:

1. Move one cohesive concern with its private helpers.
2. Export only the functions the facade or another domain module needs.
3. Keep shared types in the existing public type file unless the new module
   owns a closed protocol.
4. Run direct `node --check`, then ESLint, then the owning test suite.
5. Update this module map only when ownership or dependency direction
   changes, not for every small helper.

The split is successful when a bug report points to one obvious module, a
feature can be added without reopening the large orchestration facades, and
the public behavior remains unchanged.

## Recommended Reading Order

For a guided pass through the current source:

1. [README.md](README.md) for product scope and commands.
2. [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md)
   for the production runtime architecture.
3. `src/App.tsx` -> `src/components/WorkspaceApp.tsx` ->
   `src/components/WorkspaceView.tsx` for the frontend data flow.
4. `server/index.mjs` -> `server/app.mjs` -> `server/routes/*` for the
   HTTP path.
5. `server/runtime/*` -> `server/orchestrator/*` -> `server/agent-worker.mjs`
   for model, tools, specialists, DAGs, and resume.
6. `server/database.mjs` -> `server/database/*` -> `server/repository/*` for
   persistence and file authority.
7. `server/distributed/http/*` -> `server/distributed/postgres-store/*` for
   multi-process and PostgreSQL behavior.
8. `scripts/browser-e2e.mjs` and `scripts/visual-qa.mjs` for real browser
   verification.
9. `scripts/sse-capacity.mjs` and `scripts/dag-capacity.mjs` for the load
   model that matches long-lived agent streams.

Run the repository checks after any structural change:

```powershell
npm.cmd run lint
npm.cmd run typecheck
npm.cmd run test:backend
npm.cmd run test:distributed
npm.cmd run test:web
npm.cmd run build
npm.cmd run audit:docs
```
