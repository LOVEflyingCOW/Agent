# Tandem Implementation Log

> **Historical documentation notice, 2026-12-08:** This is the chronological
> build record for the stages before the durable production-runtime upgrade.
> The current source of truth is
> [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).
> Schema version `4`, `35/35` tests, sequential-only execution, and statements
> that durable queues, worker leases, retries, checkpoint resume, event replay,
> or a container sandbox were absent are historical, even where later entries
> in this log describe them as the then-current boundary.

> **History note, 2026-12-06:** This log records the implementation sequence
> before and during the transition to real process isolation. Its earlier
> entries correctly describe the system at that time. At that stage, the team
> path forked Researcher, Coder, Reviewer, and Synthesizer processes in
> sequence; schema `4` persisted their executions and handoffs. The current
> source of truth is
> [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).

Last updated: 2026-12-07  
Project root: `C:\Users\LEgion\Desktop\backend\Agent`

This is the working record for the MVP hardening and real-runtime integration passes. It captures the plan, implementation order, architectural decisions, alternatives considered, defects found, verification results, and remaining production work.

## Production-Readiness Stage Status

The original MVP hardening and real-runtime integration work is complete. The
seven-stage production-hardening iteration, Stage 8 process-isolation pass, and
Stage 9 concurrency/SSE pass are complete:

| Stage | Scope                                                                                                                                                                 | Status   |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 1     | Production metadata, schema migrations, audit and usage records, soft-delete fields, retention, readiness, and API hardening foundations                              | Complete |
| 2     | Registration, login, server sessions, CSRF protection, authenticated workspace ownership, owner/viewer membership, workspace switching, and authenticated visual QA   | Complete |
| 3     | Viewer/read-only UI enforcement, full workspace settings, member management surface, and owner/viewer behavior tests                                                  | Complete |
| 4     | Workflow and agent cancellation UI, terminal-state handling, and startup reconciliation of interrupted execution records                                              | Complete |
| 5     | Repository proposal history, quota display, rejection and expiry UI, approval audit surface, and lifecycle operations                                                 | Complete |
| 6     | Accessibility and keyboard-navigation audit, expanded authenticated visual QA, and critical-flow browser coverage                                                     | Complete |
| 7     | Final documentation reconciliation, full test/build/security/visual verification, and release-boundary review                                                         | Complete |
| 8     | Four real child-process specialists, parent-owned model/tool authority, persistence, cancellation, and HTTP capacity measurement                                      | Complete |
| 9     | Asynchronous repository traversal, mtime directory cache, SSE framing/backpressure, provider delta streaming, cancellation cleanup, and concurrent-stream measurement | Complete |

### Stage 7 Chronology - Documentation And Release Boundary

Stage 7 reconciled the implementation, README, build report, and working record
against the code that existed at that time. The pass removed statements that
proposal lifecycle work and accessibility coverage were still pending, added
the Stage 5 and Stage 6 decision history, recorded the two release-QA defects,
and replaced the completed-stage backlog with production boundaries that
remained real at that stage.

The release-boundary review rechecked the difference between a verified local
product and a public production service. Authentication, workspace
authorization, path containment, provider deadlines, cancellation, startup
reconciliation, persisted proposal approvals, and audit history were
implemented then. Public identity lifecycle controls, shared rate limiting,
durable queues, resumable workers, scheduled execution, OS-level isolation,
provider fallback, centralized operations, full cross-browser E2E, and a true
multi-file filesystem transaction were not. The later durable-runtime upgrade
superseded the queue, retry, resume, replay, worker, and remote-sandbox portions
of that boundary.

Stage 7 verification:

```text
npm.cmd test
tests 23
pass 23
fail 0

npm.cmd run build
1849 modules transformed
dist/assets/index-x7UPDR_N.css  104.23 kB
dist/assets/index-DVplEhI8.js   577.40 kB

npm.cmd audit --audit-level=moderate
found 0 vulnerabilities

$env:TANDEM_APP_URL="http://127.0.0.1:8787"; npm.cmd run qa:visual
PASS
```

The browser pass verified the complete proposal history flow, quota visibility, rejection confirmation, rejection persistence, approval, apply, applied/rejected history cards, linked lifecycle audits, dialog focus restoration, overlay shortcut isolation, command-palette Arrow/Home/End/Enter navigation, and desktop/mobile containment. The final live health response reported readiness, SQLite schema `3`, `mode: "live"`, Ollama `qwen2.5-coder:3b`, `supportsTools: true`, `supportsVision: false`, and provider health `configured`.

### Stage 8 Chronology - Real Process Isolation And Capacity Verification

At Stage 8, the team path ran four sequential operating-system child processes:
Researcher, Coder, Reviewer, and Synthesizer. The parent owned provider
credentials, model requests, repository tools, persistence, cancellation, and
cleanup. Schema `4` stored four specialist executions and three ordered
handoffs. This replaced an earlier role-orchestration implementation whose
"agents" were prompts and UI states inside one process.

The capacity pass used two independent methodologies:

- Closed-loop k6 virtual users established the short-window peak and the
  latency curve.
- Open-loop constant-arrival-rate tests held offered load fixed and exposed the
  actual overload knee, dropped iterations, and connection-admission failure.

The open-loop method is authoritative for capacity because closed-loop clients
slow down when the server slows down. The harness starts the API and k6 in
separate processes, uses a temporary SQLite database and authenticated
workspace, creates a 576-file repository fixture, samples both processes every
250 ms, and verifies optimistic concurrency plus rate limiting after load.
Disabling admission rate limiting is restricted to the temporary capacity
process and is immediately rechecked against a second server.

Stage 8 measurements before the Stage 9 tree optimization:

| Test                                        | Result                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| Stable liveness, 30-second open loop        | 4,500 requests/second, 4,499.4 successful QPS, p99 18.7 ms, zero dropped |
| First overload point                        | 4,750 requests/second, 311 dropped, p99 113.1 ms                         |
| Overload at 5,000 target                    | 4,743.1 successful QPS, 5,565 dropped, p99 505.3 ms                      |
| Short closed-loop peak                      | 6,474.4 requests/second at 100 VUs for 4 seconds                         |
| Sustained closed loop                       | 5,190.9 requests/second at 100 VUs for 20 seconds                        |
| Workspace JSON boundary                     | 900 requests/second with zero drops; degradation at 1,000                |
| Repository tree boundary before async/cache | 50 requests/second with zero drops; p99 1.089 s at a 60 target           |
| Extreme concurrency                         | 6,400 VUs collapsed to 1,164.5 successful QPS and 235,261 network errors |

The Node API process reaches roughly 100 to 110 percent of one core while total
machine CPU stays near 22 to 25 percent on the stable liveness sweep. The first
bottleneck is therefore HTTP connection admission in one JavaScript process,
not the full capacity of the 16-logical-CPU machine. Route cost is the next
limit: workspace snapshot serialization supports about 900 requests/second.
At that stage, before the asynchronous tree cache, repository traversal
supported about 50 requests/second.

Why this approach:

- A separate load generator prevents client work from sharing the API event
  loop and distorting CPU attribution.
- Open-loop tests distinguish a stable service boundary from a closed-loop
  client pool that merely waits longer under overload.
- Temporary users, databases, and repositories make measurements repeatable
  without touching development data.
- Successful 2xx QPS, dropped iterations, and network errors are reported
  separately so connection refusal cannot masquerade as throughput.

Alternatives rejected:

- Using only virtual users: it hid the connection-admission collapse and made
  a failed network attempt look like useful load.
- Using an in-process Node client: it competed with the API for the same event
  loop.
- Adding a cluster before measuring the single process: it would obscure the
  actual first bottleneck and complicate attribution.
- Treating 6,400 VUs as a supported client count: that run is preserved as a
  deliberate overload experiment, not a capacity record.

The full method, result tables, raw evidence, reproduction commands, and
production warnings are recorded in
[PERFORMANCE-AND-STRESS.md](PERFORMANCE-AND-STRESS.md).

### Stage 9 Chronology - Asynchronous Tree Traversal, SSE Backpressure, And Stream Quality

Stage 9 corrected two different classes of failure that the short-request
capacity sweep did not expose well:

- Recursive repository traversal used synchronous filesystem calls and could
  block the event loop while a request was walking the repository.
- SSE writes, provider parsing, first-token delivery, and cancellation cleanup
  were not measured under several dozen simultaneous long-lived streams.

The tree path now uses `fs.promises.stat`, `readdir`, and `lstat`. Directory
entries are cached by absolute path and `mtimeMs`, and a matching timestamp
reuses the cached child descriptors. Concurrent rebuilds share one
`treeInFlight` promise. Proposal apply increments a generation so a walk that
started before the change cannot publish a mixed old/new snapshot. The
directory cache is pruned to 5,000 least-recently-used entries.

The SSE path now writes one complete frame per event, checks buffered output
before and after writes, and destroys a slow response above
`TANDEM_SSE_MAX_BUFFERED_BYTES`. The default is 1 MiB and the accepted range is
16 KiB through 64 MiB. The provider reader handles fragmented network chunks,
split UTF-8 code points, CRLF/LF, multiline `data:` fields, `[DONE]`, usage,
and streamed tool-call deltas.

Only the Synthesizer requests `stream: true`. Its provider deltas cross the
parent bridge through `onToken` immediately. Researcher, Coder, and Reviewer
remain bounded non-streaming stages, but their progress is visible through
agent, task, tool, and handoff events. If a provider returns a complete
response instead, the parent emits ordered 18-character fallback chunks.

Repository tree measurements on the 576-file fixture:

| Offered rate | Successful QPS |     p99 |
| -----------: | -------------: | ------: |
|         50/s |           50.0 | 18.1 ms |
|        100/s |          100.0 | 16.5 ms |
|        200/s |          200.0 | 15.8 ms |
|        400/s |          399.9 | 16.9 ms |

A closed-loop run measured 1,597.4 QPS with p99 83.3 ms and zero errors. The
API process used 105.1 percent of one core. The historical 50/s result came
from a different implementation and test state, so this pass records the
current 399.9/s result without claiming an exact eightfold causal multiplier.

Concurrent SSE measurements:

| Streams | Completed | First token p99 | Token interval p99 | Health p99 | Events/s |
| ------: | --------: | --------------: | -----------------: | ---------: | -------: |
|       8 |       8/8 |        609.0 ms |            32.8 ms |    28.8 ms |    286.5 |
|      16 |     16/16 |      1,057.3 ms |            34.6 ms |    77.2 ms |    469.7 |
|      32 |     32/32 |      2,283.0 ms |            69.3 ms |   363.5 ms |    645.1 |
|      64 |     64/64 |      5,236.1 ms |            55.3 ms | 1,024.6 ms |    720.4 |

The tested normal-goodput envelope is 32 streams. At 64 streams, all streams
completed, but independent health latency crossed one second. Runs at 96 and
128 streams completed under pressure; the 128-stream health p99 was 1,884.9 ms
and token-interval p99 was 112.3 ms. Those are not supported normal-capacity
claims.

On cancellation, the parent sends `shutdown`, waits up to 500 ms, escalates if
the child remains alive, and waits for worker exit. The latest quick run
reaped the worker in 65.0 ms. Earlier standard and overload runs measured
48.6 ms and 62.2 ms; all persisted `cancelled`.

Why this approach:

- Asynchronous filesystem calls keep repository enumeration from monopolizing
  the event loop.
- Caching by directory metadata avoids repeated `readdir` work without making
  stale-file safety depend on the tree cache.
- Complete SSE writes and a bounded response buffer protect both protocol
  correctness and memory use.
- Immediate provider deltas improve perceived latency without pretending that
  final synthesis can begin before its prerequisite stages finish.
- Measuring stream quality beside independent health latency exposes event-loop
  stalls that aggregate request QPS hides.

Alternatives rejected:

- Node `cluster` or PM2 replicas: SQLite ownership, rate-limit state, active-run
  registry, and cancellation routing are process-local. A cancel request could
  reach a process that does not own the child.
- `worker_threads`: less process isolation and no solution for shared run
  ownership or cancellation routing.
- Parallel specialists: the model stages have dependency order, and parallel
  execution would require a separate scheduling and merge contract.
- Buffering complete SSE events without a byte bound: a slow client could grow
  process memory without delivering useful output.

The complete method, pressure tables, evidence, and scaling boundary are in
[CONCURRENCY-AND-SSE-VALIDATION.md](CONCURRENCY-AND-SSE-VALIDATION.md).

### Stage 6 Chronology - Dialog Accessibility And Browser Regression Coverage

The Stage 6 audit found that the primary dialogs had partial keyboard handling but no single shared focus contract. Settings and the Code Drawer needed reliable initial focus, Tab containment, Escape behavior, body scroll locking, and focus restoration. The command palette also exposed selection state visually without guaranteeing Arrow, Home, End, and Enter behavior. During browser testing, the global `Ctrl+K` and `Ctrl+N` handlers could stack an overlay or start a new task while another modal was open.

The implementation addressed the interaction boundary directly:

1. Added a shared dialog-focus hook that records the opener, focuses the dialog, traps Tab within it, closes on Escape when allowed, locks body scrolling, and restores focus on close.
2. Applied the shared behavior to Settings and the artifact Code Drawer, including preventing close while an apply operation is busy.
3. Added complete command-palette keyboard navigation with `aria-activedescendant`, Arrow Up/Down, Home, End, and Enter activation.
4. Guarded global `Ctrl+K` and `Ctrl+N` shortcuts whenever an `aria-modal` dialog is open, preventing overlay stacking and accidental task creation.
5. Expanded the authenticated Edge DevTools browser check from a layout smoke test into a critical-flow regression check for proposal lifecycle, quota, audit linkage, dialog focus, Escape restoration, shortcut isolation, keyboard command navigation, and desktop/mobile containment.
6. Added proposal-history screenshots at both widths so reviewers can inspect the actual lifecycle surface rather than infer it from DOM assertions.

Why this approach:

- A shared hook keeps Tab, Escape, focus restoration, and scroll locking consistent instead of duplicating subtly different keyboard code in each dialog.
- Modal shortcut suppression belongs at the global shortcut boundary because every dialog depends on it, not in each individual dialog.
- Browser QA exercises authenticated interactions that the Node API suite cannot observe, including rendered quota, confirmation state changes, focus ownership, and overflow.

Alternatives rejected:

- Testing only DOM presence: it does not prove that a proposal was rejected on the second click, applied, or linked to audit events.
- Adding Playwright immediately: the existing Edge DevTools client already runs in the local environment without a new dependency or browser download; the remaining gap is cross-browser coverage, which is documented rather than hidden.
- Disabling all shortcuts permanently: this would remove useful navigation outside modal contexts.

The browser run produced `tandem-final-1440.png`, `tandem-final-390.png`, `tandem-code-history-1440.png`, and `tandem-code-history-390.png`. Both history dialogs remained inside their viewports, the mobile document width matched its 390 px viewport, and the settings trigger regained focus after Escape. Browser checks still run separately from `npm.cmd test` and are not a substitute for a future full cross-browser Playwright suite.

### Stage 5 Chronology - Proposal Lifecycle And Approval Audit

The Stage 5 audit found that repository proposals were durable and safely applied, but the browser exposed only the active proposal. Users could not inspect prior decisions, see repository capacity, reject a pending proposal, distinguish expiry from failure, or connect a proposal to the audit record that approved and applied it. This made a technically durable workflow look like a single-use dialog.

The implementation completed the lifecycle as one reviewable flow:

1. Added proposal-history loading and repository quota reads to the Code Drawer, with visible loading, error, empty, capacity, and exceeded states.
2. Added status presentation for `pending`, `approved`, `applying`, `applied`, `rejected`, `expired`, and `failed`.
3. Added two-step rejection: the first click requests confirmation; the second invokes the workspace-scoped reject endpoint. Successful rejection updates the card without a direct repository write.
4. Added lazy expiry handling. Pending proposals with an elapsed `expiresAt` are marked `expired`, receive an audit event, and become read-only in the drawer.
5. Added linked lifecycle audit events from the existing owner-only audit feed. Proposal creation, approval/apply, rejection, expiry, and failure events are grouped by proposal resource ID.
6. Refreshed history, quota, and audit state after proposal creation, rejection, and apply so the visible state comes from persisted server records.
7. Preserved the owner/viewer boundary: viewers can inspect proposal history and existing evidence, but rejection and apply controls are unavailable.

Why this approach:

- Repository writes remain proposal-only. Rejection and expiry are state transitions with audit evidence, not alternate file-write paths.
- Lazy expiry keeps the current SQLite deployment simple while ensuring reads never continue to present an elapsed proposal as pending.
- Displaying server-backed history and audit events makes the product's approval claim inspectable after the immediate dialog closes.
- Two-click rejection is a small, explicit safeguard against a destructive accidental click without introducing a separate modal.

Alternatives rejected:

- Keep only the current proposal and discard history from the UI: this would hide persisted decisions and make audit records effectively inaccessible.
- Perform rejection by deleting the row: this would erase the decision trail instead of preserving a terminal lifecycle state.
- Mark expiry only in the browser: other clients and restarts could still read a stale pending proposal.
- Apply without explicit approval because the drawer already has an Apply button: the server approval contract is intentionally independent of presentation.

The lifecycle flow is now covered through the authenticated browser pass: a pending proposal exposes quota and an audit event; the first rejection click changes the control to `Confirm reject`; the second persists `Rejected`; a fresh proposal is approved and applied; both cards show the correct terminal status and their linked audit histories.

### Stage 4 Chronology - Controlled Termination And Restart Recovery

The Stage 4 audit found that the server already exposed an active-agent cancellation route, but the browser did not connect it to the chat or workflow Stop controls. The in-process `AbortController` stopped the local fetch, but a late SSE callback could still update the conversation after a user stopped or switched tasks. Interrupted database records also remained `running` after an API restart, which made stale work look active and distorted workflow success metrics.

The implementation addressed those separate failure modes:

1. Added visible Stop controls for active chat and workflow runs. Stopping aborts the browser request and marks unfinished messages, tasks, steps, and tool activities with terminal UI states.
2. Added monotonic generation identifiers for chat and workflow streams. Every SSE event and finalizer checks that its generation still owns the active run, so callbacks from a stopped run cannot overwrite a newer view.
3. Connected the cancellation API to the persisted server run identifier. Chat uses the `runId` from SSE metadata; workflow cancellation uses the linked `agentRunId`, not the workflow definition ID.
4. Added distinct `cancelled` presentation and precedence for messages, agents, tasks, workflow steps, workflow results, history rows, and tool activities. Failed state takes precedence where both signals could exist; a stopped run is not displayed as a generic failure.
5. Added startup reconciliation. Workflow runs and queued/running steps that survived a restart are marked `cancelled`, active agent runs are marked `cancelled`, and unfinished tool traces are marked `failed` with a restart explanation and completion timestamp.
6. Corrected production static serving during runtime QA. The compiled shell and its assets are now mounted before API session middleware, so `GET /` returns the login UI while `/api/*` workspace routes remain authenticated.

Why this approach:

- At that stage, the runtime was request-bound. A stop request could abort
  active in-process work and persist an honest terminal state without
  introducing a worker fleet.
- Generation ownership solves the browser race directly and is smaller than adding a global stream protocol for one active run.
- Startup reconciliation tells the truth about work that cannot survive the restart. It closes stale records instead of pretending the same run is still alive.
- Keeping cancellation owner-only and workspace-scoped preserves the existing authorization boundary.

Alternatives rejected:

- UI-only cancellation that hides the stream but leaves the server run active: this produces misleading state and consumes runtime work.
- Mark every stopped run as failed: users and workflow metrics would lose the distinction between a requested stop, an interruption, and an execution fault.
- Resume the previous run automatically after restart: there is no durable step checkpoint, idempotency protocol, queue, or worker lease from which to resume safely.
- Persist cancellation state only in the browser: history and aggregate workflow metrics come from SQLite and would disagree with the UI.

Stage 4 verification:

```text
npm.cmd test
tests 19
pass 19
fail 0

npm.cmd run build
1848 modules transformed
dist/assets/index-BSimGNX7.css   97.04 kB
dist/assets/index-BIDhK4Xd.js   565.17 kB
built in 3.33s

npm.cmd audit --audit-level=moderate
found 0 vulnerabilities
```

The new regression coverage verifies public production shell delivery, public assets alongside authenticated workspace APIs, and startup recovery of interrupted workflow, agent, step, and tool records. Desktop and mobile visual QA still reports no clipping or horizontal overflow.

Stage 4 completes controlled termination and restart reconciliation, not resumable execution. A restarted process closes interrupted records as cancelled; it does not continue them. Scheduling, retries, queues, and continuation from a checkpoint remain later production work.

### Stage 3 Chronology - Viewer Enforcement

The viewer audit found that server authorization already rejected viewer mutations, but the browser still exposed controls that implied those mutations were possible. The shell also normalized pending run state and re-indexed local knowledge while hydrating a viewer snapshot, which could make a read-only view disagree with the server without writing anything the viewer was allowed to change.

The first Stage 3 pass applied the authority boundary at three levels:

1. Read-only persistence: all seven workspace state slices suppress local writes for viewers.
2. Read-only hydration: viewers load the server snapshot without local seed mutation, stale-run normalization, or empty-conversation creation.
3. Read-only interaction: chat, workflow, agent, project, library, proposal, command, sidebar, and settings controls are hidden or disabled where mutation is not allowed.

The Code Drawer still permits file and proposal inspection, but removes editing, preparation, approval, and apply actions. Conversation selection for a viewer preserves the server's persisted agent state instead of resetting it locally.

Why this approach:

- The server remains the security boundary. UI enforcement is an accurate capability display, not a replacement for authorization.
- Capability state is passed explicitly through components, making review easier than inferring authority from local role strings in each surface.
- Read-only storage and hydration prevent a viewer's browser from manufacturing or rewriting state that it cannot persist.

Alternatives rejected:

- Hiding every mutation route behind CSS only: this leaves keyboard and programmatic paths reachable and makes intent unclear.
- Creating a separate viewer-only application shell: this duplicates most read components and invites behavior to drift.
- Allowing viewers to edit local state without server persistence: this creates misleading success states and false recovery data.

Verification after the first Stage 3 pass:

```text
npm.cmd test
tests 16
pass 16
fail 0

npm.cmd run build
1848 modules transformed
dist/assets/index-Y3f2XQCf.css   91.32 kB
dist/assets/index-CoVwhEep.js   548.05 kB
built in 3.42s
```

The second Stage 3 pass replaced the three-tab settings modal with API-backed General, Models, Approvals, Members, Activity, and Usage panels. Members are readable by viewers but can only be changed by owners. Activity and usage are owner-only. Every data panel includes loading, error, retry, and empty states. The dialog now has `role="dialog"`, `aria-modal`, initial focus, focus trapping, focus restoration, Escape handling, and keyboard-operable tab semantics.

Members are loaded on demand instead of during application hydration so the workspace shell does not pay for owner administration calls on every page load. Activity and usage use the same lazy pattern and are not requested at all for viewers.

Stage 3 verification:

```text
npm.cmd test
tests 17
pass 17
fail 0

npm.cmd run build
1848 modules transformed
dist/assets/index-DEBSQEVU.css   95.90 kB
dist/assets/index-CzTGMuvz.js   559.48 kB
built in 3.28s
```

At Stage 3, the bundle-size warning remained open. It was later resolved by
lazy-loading the main product surfaces.

### Stage 2 Chronology - Authenticated Workspace Shell

The Stage 2 audit found that the application deliberately used an anonymous browser-generated workspace ID. That identifier was checked as a resource key on every workspace-scoped route, but it was not a credential. The shell also displayed a hardcoded user identity, and visual QA assumed that an anonymous workspace could be opened directly.

The implementation was adopted incrementally around the existing application rather than rewriting the product:

1. Added `server/auth.mjs` with scrypt password hashing, timing-safe verification, opaque session tokens, hashed session and CSRF tokens, cookie serialization, session expiry, and revocation.
2. Added migration v2 for `users`, `sessions`, `workspace_members`, `audit_log`, and `usage_events`; migration v3 adds production metadata, soft-delete fields, and repository-proposal lifecycle fields.
3. Added registration, login, logout, and session-restoration routes. The session token is stored in an HttpOnly `tandem_session` cookie; the CSRF token is available to the client through `tandem_csrf` and must be echoed as `X-CSRF-Token` for mutations.
4. Added workspace memberships. A workspace creator is recorded as an owner, viewers can read workspace-scoped resources, and owner-only guards protect mutation routes.
5. Kept `x-workspace-id` as a tenant resource identifier. It now selects an authorized workspace; it no longer authenticates the caller.
6. Added a session-aware React shell with account registration, login, restoration, expiry handling, workspace switching, workspace creation, role display, account menu, and sign-out.
7. Added a starter workspace for a newly registered account and a one-time legacy-workspace claim for the first account created in an existing database.
8. Added independent public and authenticated rate-limit buckets and scoped local server-client construction to the selected workspace.
9. Updated visual QA to register a unique account, complete the real login flow, verify starter-workspace creation, and reuse the authenticated browser session for desktop and mobile checks.

Why this approach:

- Server-owned opaque sessions allow immediate revocation and do not expose a long-lived bearer credential to JavaScript.
- HttpOnly cookies avoid the common `localStorage` JWT exposure path.
- CSRF checks fit the existing mutation routes and preserve a normal browser application model.
- Workspace membership adds authorization without replacing the snapshot model or the existing workspace client protocol.
- Incremental adoption retained the working chat, workflow, repository, and knowledge behavior while adding identity and tenant checks around it.

Alternatives rejected:

- A full frontend/backend rewrite: high regression risk with no security benefit for this stage.
- Treating the workspace ID as a secret: identifiers leak and are sent in headers, so they cannot provide authentication.
- JWT in browser storage: simpler state handling, but weaker credential containment and revocation semantics.
- A hosted identity provider: appropriate later for enterprise SSO, but unnecessary dependency surface for the current local deployment.

Current limitations:

- There is no email verification, password reset, MFA, invitation delivery, or SSO.
- Only `owner` and `viewer` roles exist.
- Rate-limit counters are process-local.
- The server authorization is complete, but viewer-facing controls and settings are scheduled for Stage 3.

### Build Provenance

This project was built through original integration work in this workspace using React, Express, SQLite, open-source libraries, project documentation, the attached architecture reference, and AI assistance. It is not a verbatim copy of a website or GitHub repository. Standard patterns and library APIs are reused, and the implementation record above captures the decisions, defects, and verification for this codebase.

## Real Environment Integration Planning List

This phase continues after the completed MVP hardening work. The goal is not to relabel simulated behavior; it is to connect the existing product to a real local agent runtime with persistent evidence of what happened.

| Step | Scope                                                                                                     | Status   |
| ---- | --------------------------------------------------------------------------------------------------------- | -------- |
| 1    | Audit the current runtime, provider boundary, persistence, workflow execution, tests, and frontend claims | Complete |
| 2    | Record the provider-neutral architecture, alternatives, environment constraints, and known defects        | Complete |
| 3    | Add OpenAI-compatible provider configuration with OpenAI and keyless Ollama support                       | Complete |
| 4    | Add durable chat-run and tool-trace persistence with workspace cleanup                                    | Complete |
| 5    | Implement a bounded model/tool loop with validated repository tools and proposal-only writes              | Complete |
| 6    | Route chat and workflows through the real runtime with explicit offline degradation                       | Complete |
| 7    | Update the frontend for provider status, real tool activity, accurate errors, and proposal reuse          | Complete |
| 8    | Add mocked-provider, persistence, limit, malformed-call, timeout, and workflow tests                      | Complete |
| 9    | Install a local Ollama coding model and verify real inference plus repository tool execution              | Complete |
| 10   | Run tests, production build, visual QA, and reconcile every product claim with verified behavior          | Complete |

### Pre-Implementation Audit Checkpoint

This historical checkpoint records the state before the real-runtime edits. The findings below were subsequently fixed; they are retained to show why the changes were made.

- `server/runtime.mjs` hardcodes the OpenAI Chat Completions URL.
- The live path relays text only and has no repository tool loop.
- Workflow execution still waits through fixed delays and reports simulated success.
- `server/app.mjs` selects live mode only when `OPENAI_API_KEY` is present and does not pass the repository service into chat.
- `server/database.mjs` persists workspaces, workflow runs, and knowledge chunks, but not chat runs or tool traces.
- Correction to the line above: the schema and store methods for chat runs, tool traces, and repository proposals already exist. They are not yet wired through the Express routes and live runtime.
- `server/provider.mjs` resolves demo, OpenAI, Ollama, and generic OpenAI-compatible configurations, and provides a non-streaming Chat Completions helper plus bounded `/models` health probing.
- The React SSE parser understands plans, agent states, tokens, tasks, artifacts, errors, and completion, but has no tool timeline.
- Chat errors still tell users to remove `OPENAI_API_KEY` regardless of the actual provider failure.
- Settings describe OpenAI only and can present a connected state without proving provider reachability.
- `CodeDrawer` ignores an artifact's existing `proposalId`, so reopening an artifact can create a duplicate proposal.
- Workflow labels describe timed progress as runtime readiness and completion.
- The repository service already provides contained reads, searches, proposals, approval, apply, and stale-hash checks.
- Baseline verification from the prior phase was 9 passing API tests, a successful production build, and successful desktop/mobile visual QA.

### Current Verified Runtime Checkpoint

The real-runtime integration is complete and verified on 2026-12-02:

- Chat resolves a provider-neutral configuration instead of checking `OPENAI_API_KEY` directly.
- Live chat runs a bounded, server-owned model/tool loop with repository tools.
- Tool calls and run status are persisted in SQLite and exposed through `GET /api/agent-runs` and `GET /api/agent-runs/:runId`.
- Live workflows execute one model call per step; demo workflows remain deterministic and explicitly labeled.
- The frontend displays the resolved provider, actual duration and tool count, tool activity, and persisted traces without hardcoded connectivity claims.
- Repository proposals persist in SQLite and are reused when an artifact already has a `proposalId`.

Verified local health response:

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

The nested `provider` block reports the resolved runtime configuration and declared model capabilities. `provider.health: "configured"` means a live provider configuration is present; it is not a fresh model-endpoint reachability result. `/api/health/live` does not probe storage or an external dependency.

Verified live run:

- Run ID: `06093518-d443-4030-8bb9-13f25c0cf067`.
- Workspace: `local-verification20261202`.
- Provider/model: `ollama` / `qwen2.5-coder:3b`.
- Status: `completed`.
- Tool: `repository_tree`.
- Persisted trace status: `completed`.
- Final answer identified `scripts`, `server`, and `src`.

Environment observations:

- The project is a source snapshot, not a Git worktree.
- Ollama `0.40.8` is installed at `C:\Users\LEgion\AppData\Local\Programs\Ollama\ollama.exe` and is listening on `127.0.0.1:11434`.
- Installed verification model: `qwen2.5-coder:3b`.
- Lighter fallback: `qwen2.5-coder:1.5b`.

### Selected Runtime Approach

The implementation uses one server-owned, bounded model/tool loop behind an OpenAI-compatible Chat Completions boundary.

Why:

- OpenAI, Ollama, and many local or hosted model servers expose a sufficiently similar chat-completions contract.
- A provider boundary is smaller and more inspectable than adopting an agent framework for one local workflow.
- One bounded loop can serve both chat and workflows while keeping tool permissions and persistence in one place.
- Non-streaming tool rounds make tool-call arguments reliable to accumulate and validate before execution. The final answer can still stream to preserve the existing UI.
- Repository writes remain proposal-only. The model can prepare a change, but explicit human approval is still required before files are modified.

Alternatives postponed:

- LangChain or a comparable agent framework: adds dependency and abstraction surface before the current workflow semantics are stable.
- A separate process per specialist agent: adds process lifecycle, messaging, and failure modes without proven need.
- Provider-specific SDKs: improves access to vendor-specific features but prevents one local verification path across OpenAI and Ollama.
- Direct browser-to-model calls: exposes credentials and bypasses server policy.
- Autonomous direct writes: weakens the existing review and stale-file safety boundary.

That runtime phase did not itself add authentication or tenant authorization.
Stage 2 later added server sessions and workspace membership. At that stage,
OS process isolation, a durable queue, and unattended Slack or email delivery
remained outside the scope. A later durable-runtime iteration added local
process isolation, authenticated remote workers, and a durable task queue; the
current boundary is in
[production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).

## Planning List And Final Status

| Step | Scope                                                                                                 | Final status     |
| ---- | ----------------------------------------------------------------------------------------------------- | ---------------- |
| 1    | Audit the existing React, Express, persistence, runtime, and UI flows                                 | Complete         |
| 2    | Preserve and verify the responsive workspace and accessibility behavior                               | Complete for MVP |
| 3    | Add durable SQLite workspace snapshots with conflict detection                                        | Complete         |
| 4    | Build a contained repository read, search, proposal, approval, and apply boundary                     | Complete         |
| 5    | Enforce explicit approval and reject stale repository proposals                                       | Complete         |
| 6    | Persist workflow runs and expose run history in the UI                                                | Complete         |
| 7    | Add text-source ingestion, chunking, retrieval, and chat context                                      | Complete         |
| 8    | Add API integration tests and wire the test command                                                   | Complete         |
| 9    | Reconcile architecture documentation and build history                                                | Complete         |
| 10   | Run tests, production build, API smoke checks, and browser checks                                     | Complete         |
| 11   | Review the attached architecture book and select a bounded availability scope                         | Complete         |
| 12   | Add request correlation, readiness, disconnect propagation, model deadlines, and durable cancellation | Complete         |
| 13   | Re-run failure-path tests, build, health checks, visual QA, and reconcile all records                 | Complete         |

## Work Sequence

### Phase 0 - Baseline Audit

The first pass inspected the existing React screens, component boundaries, state handling, seeded content, Express routes, and streaming parser.

Findings:

- The UI already had a useful workspace-first product structure.
- Workspace data was held in several browser `localStorage` slices.
- Chat and workflows used Server-Sent Events but only for local demo behavior.
- The review drawer used fixture content and the Apply interaction did not write files.
- Knowledge items were catalog metadata rather than indexed document content.
- Workflow history existed only in React state, not as a durable record.
- No automated API tests were present.
- The project is a source snapshot rather than a Git worktree, so file-level and Markdown tracking is required.

Decision: preserve the existing product surface and make its claimed actions real instead of replacing the design or introducing a large application framework.

### Phase 1 - Durable Workspace Persistence

Added `server/database.mjs` with a `WorkspaceStore` backed by `node:sqlite`.

Implemented:

- `workspaces` table with `state_json`, revision, and timestamps.
- `workflow_runs` table with workflow identity, trigger, step state, result, and timestamps.
- `knowledge_chunks` table with workspace and source item isolation.
- Optimistic revisions using `BEGIN IMMEDIATE`.
- Conflict responses with the current server revision.
- Workspace deletion that also deletes associated runs and knowledge chunks.
- Browser hydration from SQLite.
- Debounced snapshot saves from the frontend.
- Browser dirty-state metadata and recovery after a reload.
- Offline fallback while preserving the local cache.

The frontend still uses `localStorage` as a cache. SQLite is the durable source of truth when the API is available.

### Phase 2 - Responsive And Interaction Pass

The existing responsive workspace, overlays, command palette, settings, project views, and agent views were retained and checked against the new backend behavior.

Additional interaction work included:

- Visible workspace sync states: loading, saving, synced, conflict, and offline.
- Recovery of pending messages after an interrupted reload.
- Workflow history loading and error states.
- Real indexed-source counts instead of UI-only labels.
- Review drawer proposal, approval, apply, and error states.

The final visual smoke pass uses `scripts/visual-qa.mjs` against the running Vite app. It drives Microsoft Edge through the DevTools protocol, applies true desktop and mobile device metrics, checks the required product surfaces for clipping and document overflow, and writes fresh screenshots.

### Phase 3 - Repository Tool Boundary

Added `server/repository.mjs`.

Implemented:

- Repository tree listing limited to readable text files.
- Literal repository search with line and column results.
- Text file reads with a 512 KiB limit.
- Relative-path validation and root containment.
- Protected path handling for environment files, lockfiles, dependencies, build output, and application data.
- Symbolic-link rejection for every file path segment.
- Proposal creation with baseline hashes, result hashes, and approximate diff statistics.
- Explicit approval checks.
- Stale file checks before apply.
- Cross-workspace proposal rejection.
- Temporary file writes followed by renames.
- Best-effort rollback when an apply fails.

The boundary is deliberately described as path-contained, not sandboxed. It does not isolate the process at the operating-system level.

### Phase 4 - Artifact And Approval Enforcement

The artifact drawer was converted from fixture-only behavior into a repository workflow.

Implemented:

- Reading the artifact path from the repository.
- Loading the current file or falling back to generated artifact content.
- Editable review draft.
- Proposal creation against the current baseline hash.
- Displaying additions and deletions from the server proposal.
- Separate approval state and Apply action.
- Apply disabled or rejected until explicit approval.
- Conflict messaging when the file changed after review.
- Repository file reload after a successful apply.

The drawer still presents a code artifact in the same review surface, but the mutation path now reaches the repository.

### Phase 5 - Durable Workflow Runs

Implemented:

- A run row is created before workflow streaming starts.
- Each streamed step status is persisted.
- Completion or failure is persisted with a result.
- `GET /api/workflows/:id/runs` returns workspace-scoped history.
- The workflow screen loads history when opened and refreshes after a running workflow finishes.
- The UI shows status, trigger, completed-step count, result, start time, and completion time.

Live execution calls the configured model for each step. Demo execution uses timed scripted progress. Both are in-process; durability applies to run and trace records, not to background scheduling.

### Phase 6 - Knowledge Ingestion And Retrieval

Implemented:

- Supported text-file detection in `src/lib.ts`.
- 1 MiB upload limit and empty/binary-content rejection.
- Server ingestion with 900-character chunks and 120-character overlap.
- Source replacement by deleting old chunks before inserting the new set.
- Lexical scoring across source name and chunk content.
- Snippet extraction around matched terms.
- Workspace-scoped search.
- Knowledge deletion.
- Seed-content restoration for searchable demo sources.
- Idempotent seed indexing during hydration.
- Chat retrieval when memory or knowledge context is enabled.
- Retrieved chunks passed to the demo and live runtime.
- Live prompt instruction to treat retrieved material as untrusted reference and cite source names.

The implementation is deterministic and local. It intentionally does not add an embedding provider or vector database.

### Phase 7 - API Integration Tests

Added `server/api.test.mjs` and `npm.cmd test`.

Coverage:

- Health mode and repository boundary reporting.
- Workspace create, read, update, conflict, invalid ID, and deletion.
- Workspace isolation.
- Knowledge ingestion, replacement, search, deletion, and isolation.
- Workflow SSE lifecycle, step persistence, history, and required workspace identity.
- Repository tree, read, search, traversal rejection, and protected paths.
- Proposal approval, cross-workspace rejection, protected edits, apply, and stale rejection.
- Chat workspace validation, stream event sequence, artifact event, and retrieved knowledge in the answer.

### Phase 8 - Bounded Failure-Awareness Hardening

The attached book, _亿级流量系统架构设计与实战_, describes availability governance in Chapter 3, pages 141-178, under "通用的服务可用性治理手段". Its retry, idempotency, timeout, circuit-breaker, isolation, rate-limit, and degradation patterns are intended for systems with operational traffic and distributed components. Copying that entire stack into this local MVP would add infrastructure without adding truthful capability.

The implementation instead selected controls that directly fix current failure paths:

- Added request correlation through a generated or validated `X-Request-Id`.
- Split process liveness from database-backed readiness.
- Changed the original health endpoint to probe SQLite and return `503` when it is unavailable.
- Added optional structured JSON request completion logs.
- Propagated request aborts from the client into chat and workflow streams.
- Added an abort-aware sleep so demo and workflow work stops promptly.
- Added a bounded deadline to live provider requests.
- Persisted a disconnected workflow as `cancelled` and marked its active step `cancelled`.
- Guarded SSE writes against destroyed or ended responses.
- Added tests for readiness failure, liveness, request correlation, provider timeout, and workflow disconnect cancellation.

At that phase, this remained failure awareness rather than high availability.
The process was still a single instance, workflow execution was not resumed
after a disconnect, and there was no durable queue, provider fallback, retry
policy, shared rate limiter, circuit breaker, trace collector, or multi-instance
coordination. The later durable-runtime upgrade added task queues, leases,
retries, checkpoints, replay, resume, and remote workers, but not replicated
high availability.

### Phase 9 - Documentation And Final Verification

Reconciled the old product report with the actual implementation:

- Removed claims that persistence is browser-only.
- Removed claims that knowledge is metadata-only.
- Removed claims that Apply is UI-only.
- Removed claims that workflow history is absent.
- Distinguished SQLite persistence from the then-current anonymous workspace separation. Stage 2 supersedes that identity boundary.
- Distinguished path containment from OS sandboxing.
- Distinguished durable workflow records from scheduled background execution.
- Added reproducible desktop/mobile visual QA instead of treating a narrow desktop window as mobile emulation.
- Moved headless Edge profiles to the operating-system temporary directory so Vite does not watch browser cookie files.

## Architecture Decisions

### SQLite Snapshot Instead Of Normalized Tables

Chosen:

- Store one versioned workspace snapshot per workspace.
- Add focused tables only where server behavior needs independent queries: workflow runs and knowledge chunks.

Alternatives:

- Normalize every conversation, message, task, project, agent, workflow, and library item.
- Move directly to PostgreSQL.
- Keep browser storage as the only persistence layer.

Reason:

The frontend domain boundaries are still changing. A normalized schema would require migrations for every shape adjustment before the product model is stable. SQLite gives durable storage, transactions, indexes, and local operation without a service dependency.

Tradeoff:

Snapshot writes rewrite the whole workspace state. The approach is appropriate for a local MVP, not large multi-user datasets.

### Built-In `node:sqlite` Instead Of A Native Dependency

Chosen:

- Use the Node built-in SQLite API.

Alternatives:

- `better-sqlite3`.
- Prisma with SQLite.
- PostgreSQL and a driver.

Reason:

It avoids native build issues and keeps installation small. The verified runtime is Node 24.18.0.

Tradeoff:

- Runtime compatibility is narrower than pure JavaScript libraries.
- The API is newer and should be checked when changing Node versions.

### SQLite Authority With `localStorage` Cache

Chosen:

- Server snapshot is authoritative.
- Browser state remains available for reload recovery and API outages.
- Dirty metadata prevents hydration from silently replacing local unsaved work.

Alternatives:

- Server-only persistence.
- Local-only persistence.
- IndexedDB with a custom migration layer.

Reason:

This preserves the immediate local product experience while adding a durable server source of truth.

Tradeoff:

The browser and server can conflict. The current solution detects conflict and asks the user to reload rather than performing automatic merge.

### Historical - Anonymous Workspace ID Instead Of Authentication (Superseded)

Historical choice:

- A generated ID in browser storage is sent through `x-workspace-id`.
- Every server query is scoped by that ID.

Reason at the time:

The product was a local single-user MVP and needed data separation without introducing an identity system.

Tradeoff:

The workspace ID was not a secret and did not prevent a caller who knew it from accessing that workspace. Stage 2 superseded this decision with authenticated sessions and workspace memberships.

### Server Sessions And Workspace Membership Instead Of Anonymous IDs

Chosen:

- Registration and login issue opaque server sessions through an HttpOnly cookie.
- Session and CSRF tokens are stored as hashes in SQLite.
- A mutable request must provide the matching CSRF token.
- `x-workspace-id` selects a workspace only after the session is validated and membership is checked.
- Workspace membership uses `owner` and `viewer` roles; owner-only middleware protects mutations.
- Logout and expiry revoke the session, and a `401` returns the browser to the sign-in flow.

Alternatives:

- Keep anonymous workspace IDs and add a separate password prompt later.
- Use unsigned or client-stored JWT credentials.
- Add OAuth/SSO before the local account and role model was verified.
- Normalize every identity concern into a separate service immediately.

Reason:

The server already owns every durable write and provider credential. Putting session validation, CSRF checks, resource membership, and owner guards in the same request path gives one inspectable authorization boundary. Opaque sessions also support revocation and fit the existing same-origin Express/Vite development model.

Tradeoff:

At that phase, the implementation was deliberately small and local. It did not
yet provide an invitation workflow, MFA, password reset, enterprise identity,
shared distributed rate-limit state, or a complete viewer-facing settings UI.
Those remained follow-up work rather than hidden capabilities.

### Server-Sent Events Instead Of WebSockets

Chosen:

- Use ordinary POST requests with one-way SSE responses.

Alternatives:

- WebSockets.
- Polling.
- Long-lived message queues.

Reason:

Chat and workflow output are server-to-browser streams. SSE fits the interaction, reuses HTTP, and supports aborting with `AbortController`.

Tradeoff:

SSE is not a bidirectional command channel and does not solve reconnect/resume semantics.

### Repository Proposals Instead Of Direct Agent Writes

Chosen:

- Read the current file.
- Create a proposal with baseline and result hashes.
- Require explicit approval.
- Recheck the baseline hash before apply.
- Apply through temporary files and renames.

Alternatives:

- Write generated content immediately.
- Use a full Git worktree and patch engine.
- Run an external coding agent with unrestricted filesystem access.

Reason:

A coding agent needs an auditable mutation boundary. The proposal flow makes the user decision explicit and catches edits made between review and apply.

Tradeoff:

Proposals are persisted in SQLite and survive an API restart. The Code Drawer now exposes proposal history, repository quota, two-step rejection, expiry and failure states, and linked owner-only lifecycle audit events. Multi-file apply is still not a complete filesystem transaction.

### Path Containment Instead Of A Process Sandbox

Chosen:

- Validate relative paths.
- Resolve within the repository root.
- Reject symlinks and protected paths.
- Limit file size and proposal count.

Alternative:

- Container or VM execution with restricted mounts, network policy, CPU, and memory limits.

Reason:

This provides a useful local tool boundary without claiming Docker or OS isolation that the project does not have.

Tradeoff:

At that phase, it was not protection against malicious code execution because
the project did not yet execute generated programs. The later remote-worker
sandbox applies only to container worker attempts, not arbitrary host code.

### Lexical Retrieval Instead Of Embeddings

Chosen:

- Split documents into overlapping chunks.
- Score term occurrences with a source-name boost.
- Return deterministic snippets.

Alternatives:

- OpenAI embeddings and a vector store.
- Local embedding model.
- BM25 or a full-text-search engine.

Reason:

The MVP must run without an API key or model download. Lexical retrieval is easy to inspect and test.

Tradeoff:

It misses semantic matches, has no reranking, and performs a table scan within the workspace.

### Historical - Role Orchestration Before Process Isolation (Superseded)

Original choice:

- The runtime streams visible coordinator, researcher, engineer, and reviewer events.
- A plan assigns tasks and updates statuses.

Alternatives:

- Independent processes with separate tools and message buses.
- An external multi-agent framework.
- One model with no visible division of labor.

Reason:

The product needed a coherent multi-agent interaction model before process
isolation and scheduling were justified. That stage exercised the protocol and
UI without pretending to provide distributed autonomy.

Historical tradeoff:

At that stage, the agents shared one runtime and did not independently spawn,
retry, or coordinate through a durable queue. The Stage 8 process-isolation pass
superseded the shared-process implementation with four sequential child
processes. The parent still owns coordination, model calls, tools, persistence,
cancellation, and cleanup; the four children are not autonomous distributed
workers.

### In-Process Workflow Execution Instead Of A Job Queue

Chosen:

- Create a durable run record.
- Stream steps from the request.
- Persist each status transition and final result.
- Abort the active step and persist `cancelled` after a client disconnect.

Alternatives:

- Cron plus a queue and worker.
- A workflow engine such as Temporal.
- Client-only simulated progress.

Reason:

The MVP needs durable evidence of a run without introducing infrastructure. A queue would add deployment, retry, and worker-health concerns before the workflow model is stable.

Tradeoff:

Closing the request, pressing Stop, or stopping the API prevents execution. Cancellation is in-process and the endpoint only affects an active server-owned run. There is no schedule, retry, resumable execution, or external integration runtime.

### Why Bounded Failure Awareness Instead Of The Full Enterprise Stack

Chosen:

- Request IDs for correlation.
- Separate liveness and readiness semantics.
- Abort propagation from the HTTP connection.
- One bounded provider timeout.
- Durable cancellation when a workflow client disconnects.
- Guarded SSE writes.

Source:

- _亿级流量系统架构设计与实战_, Chapter 3, pages 141-178, "通用的服务可用性治理手段".

Alternatives:

- Copy the production architecture wholesale: Kafka or Redis queues, distributed rate limiting, circuit breakers, automatic retry and fallback, service mesh, and distributed tracing.
- Leave the runtime unchanged because the project is only an MVP.

Reason:

At that phase, the system had one Express process, one SQLite database, local
repository tools, and no scheduler or worker fleet. A circuit breaker needs a
stream of failure observations and a fallback path. A retry policy needs to
distinguish safe reads from non-idempotent writes. A queue needs worker
lifecycle, delivery state, and operational monitoring. Adding those then would
have increased the number of failure modes without enough traffic or telemetry
to tune them. The durable-runtime iteration later added a bounded task queue,
lease recovery, and retry limits while retaining the single-host SQLite control
plane.

The selected controls map directly to observed risks:

| Risk                                          | MVP control                                                                            | Not added yet                                        |
| --------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| A failed request cannot be correlated         | Request IDs in headers, JSON errors, SSE metadata, and optional request logs           | Distributed trace export                             |
| The process is live but SQLite is broken      | Liveness and readiness probes with a real `SELECT 1`                                   | External load-balancer health policy                 |
| A browser disconnect leaves work running      | Abort signal propagated into sleeps, streams, and provider fetch                       | Background job acknowledgement and resumability      |
| A provider hangs indefinitely                 | Clamped model deadline                                                                 | Retry, fallback provider, circuit breaker            |
| A disconnected workflow remains `running`     | Durable `cancelled` run and step state                                                 | Durable worker acknowledgement and resumability      |
| A user wants to stop active work              | Stop controls abort the local stream and request cancellation of the active server run | Resumable checkpoints and background worker recovery |
| A process restart leaves stale records active | Startup reconciliation closes runs, steps, and tools with honest terminal states       | Continuing an interrupted run                        |
| SSE can write after close                     | Response-state guard                                                                   | Multi-node stream coordination                       |

Tradeoff:

At that phase, the readiness endpoint detected one local dependency, not
overall service health. Cancellation was best-effort in-process behavior. A
restarted process could not resume a run. Provider timeout messages were useful
to the user, but there was no automated recovery or fallback. The later
durable-runtime upgrade added checkpoint-based workflow resume for durable graph
tasks; it still does not replay model tokens deterministically or provide
provider fallback.

### Server-Side Provider Access

Chosen:

- Resolve `TANDEM_MODEL_PROVIDER`, `TANDEM_MODEL`, `TANDEM_MODEL_BASE_URL`, and `TANDEM_MODEL_API_KEY` only in the Express process.
- Support Ollama, OpenAI, and a generic OpenAI-compatible endpoint through one Chat Completions boundary.
- Read a legacy `OPENAI_API_KEY` only when the OpenAI provider is selected and no provider-specific key is set.
- Relay provider output through the same SSE contract.

Alternative:

- Call the provider directly from the browser.

Reason:

Direct browser access exposes the API key. A server boundary also provides one place for future policy, logging, and provider fallback.

Tradeoff:

The server has a bounded provider deadline and client-abort propagation, but no retry, fallback, queue, or rate-limit layer. Ollama tool calls are normalized from either structured tool calls or a strict JSON tool-intent object because the verified model does not always emit native tool calls.

## Bug And Problem History

| ID  | Area                                         | Problem                                                                                                                                                                                                | Resolution                                                                                                                                                              | Status              |
| --- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| B01 | Development shell                            | Bash commands tried to start WSL, which is unavailable because WSL2/Hyper-V is not installed.                                                                                                          | Switched all operations to native PowerShell.                                                                                                                           | Fixed               |
| B02 | Source control                               | The project is not a Git worktree.                                                                                                                                                                     | Used this Markdown log and direct file verification instead of assuming diff history.                                                                                   | Accepted            |
| B03 | Artifact review                              | The drawer displayed fixture files and diffs unrelated to actual workspace state.                                                                                                                      | Connected the drawer to repository reads and artifact content.                                                                                                          | Fixed               |
| B04 | Code apply                                   | Apply was presentation-only and changed no repository file.                                                                                                                                            | Added proposal, approval, hash validation, temporary writes, and apply.                                                                                                 | Fixed               |
| B05 | Knowledge upload                             | Upload rows could be marked indexed by a timer without chunks existing on the server.                                                                                                                  | Mark indexed only after successful ingestion; seed status is updated from actual ingestion results.                                                                     | Fixed               |
| B06 | Knowledge chat                               | Chat did not search the library or send retrieved content to the runtime.                                                                                                                              | Added retrieval before the request and knowledge-context injection in demo/live prompts.                                                                                | Fixed               |
| B07 | Workflow UI                                  | Durable history existed in the API but the product had no history view.                                                                                                                                | Added history modal and loading/error/empty states.                                                                                                                     | Fixed               |
| B08 | Workflow request                             | Workflow execution omitted the workspace identity header.                                                                                                                                              | Added shared `workspaceHeaders()` to chat and workflow requests.                                                                                                        | Fixed               |
| B09 | Async routes                                 | Chat and workflow handlers called an undeclared `next` after streaming, causing 500 responses instead of validation errors.                                                                            | Declared and used the Express `next` parameter and returned after validation failure.                                                                                   | Fixed               |
| B10 | Hydration                                    | A reload could fetch an older server snapshot and overwrite unsaved local workspace changes.                                                                                                           | Added dirty metadata, local recovery write, conflict reporting, and pending-message normalization.                                                                      | Fixed               |
| B11 | Seed knowledge                               | Seeded rows displayed indexed status without matching searchable chunks.                                                                                                                               | Added representative content, idempotent seed ingestion, and status synchronization from server results.                                                                | Fixed               |
| B12 | Knowledge test                               | A test expected replacing a source to remove a match from its name.                                                                                                                                    | Changed the test to replace body content and verify old-body removal plus new-body retrieval.                                                                           | Fixed               |
| B13 | Repository security                          | Tree/search/read routes could be called without a valid workspace identity.                                                                                                                            | Added workspace validation before repository operations.                                                                                                                | Fixed               |
| B14 | Repository protection                        | Initial repository operations accepted paths without a clear containment policy.                                                                                                                       | Added relative-path normalization, root containment, protected segments, file limits, and symlink checks.                                                               | Fixed               |
| B15 | Proposal safety                              | Approval was not enforced by the apply endpoint.                                                                                                                                                       | Added explicit `approved: true` requirement and a 403 response otherwise.                                                                                               | Fixed               |
| B16 | Proposal freshness                           | A file could change between proposal creation and apply without detection.                                                                                                                             | Stored baseline hashes and rechecked them before writing.                                                                                                               | Fixed               |
| B17 | Attachment persistence                       | Data URLs can exceed browser storage quotas.                                                                                                                                                           | Strip binary data URLs from the persisted snapshot while retaining attachment metadata.                                                                                 | Fixed               |
| B18 | Composer input                               | There was no clear upload boundary.                                                                                                                                                                    | Enforced file-count and per-file limits with feedback.                                                                                                                  | Fixed               |
| B19 | Workflow definition                          | Edited workflow steps could be ignored because the endpoint used only a server ID.                                                                                                                     | Send the current workflow definition with the run request and validate it server-side.                                                                                  | Fixed               |
| B20 | Workflow concurrency                         | A second run could be started while another run was active.                                                                                                                                            | Added running-state guards and disabled controls for the active run.                                                                                                    | Fixed               |
| B21 | Run identity                                 | Solo runs could display team labels because labels came from static assumptions.                                                                                                                       | Persisted per-conversation run options and derived labels from them.                                                                                                    | Fixed               |
| B22 | Workflow edit                                | A completed result could remain attached to an edited workflow definition.                                                                                                                             | Clear the active run when the same workflow is saved.                                                                                                                   | Fixed               |
| B23 | Patch operation                              | A previous multi-file patch failed atomically because context no longer matched.                                                                                                                       | Re-read the affected sections and applied smaller scoped patches; no partial edit from the failed patch remained.                                                       | Fixed               |
| B24 | Build output                                 | Vite reported a JavaScript chunk over the 500 KiB advisory threshold.                                                                                                                                  | Lazy-loaded the main product surfaces; the final build emits 32 chunks with no large-chunk warning.                                                                     | Fixed               |
| B25 | Production security                          | Authentication and owner/viewer authorization now exist, but MFA, password recovery, invitations, enterprise identity, distributed rate limits, secret management, and OS sandboxing are still absent. | Keep the app local; plan identity lifecycle and infrastructure hardening before public deployment.                                                                      | Partially resolved  |
| B26 | Proposal durability                          | Proposals were in memory and expired after 30 minutes.                                                                                                                                                 | Added the `repository_proposals` table, persisted proposal JSON, and restart coverage.                                                                                  | Fixed               |
| B27 | Apply rollback                               | Rollback is best effort and multi-file apply is not a complete filesystem transaction.                                                                                                                 | Documented; a dedicated patch transaction layer is a follow-up.                                                                                                         | Open                |
| B28 | Provider reliability                         | Live model and SSE paths have no retry, fallback, or reconnect strategy.                                                                                                                               | Added a bounded provider deadline and disconnect cancellation; automatic retry and resumable stream IDs remain a later phase.                                           | Open                |
| B29 | Retrieval quality                            | Lexical search did not understand semantic similarity.                                                                                                                                                 | Added hybrid lexical and embedding similarity with bounded local hashing or a remote embedding provider.                                                                | Fixed               |
| B30 | Scheduling                                   | Workflow definitions are durable UI data, but no scheduler executes them without a request.                                                                                                            | Documented; add a queue and worker only when scheduling becomes a product requirement.                                                                                  | Open                |
| B31 | Visual QA                                    | Headless Edge profiles were created inside the workspace; Vite watched the profile and crashed with `EBUSY` while reading `Cookies`.                                                                   | Removed the in-workspace test profiles and changed the QA script to create its profile under the OS temporary directory.                                                | Fixed               |
| B32 | Readiness                                    | The original health response was effectively hardcoded and could still report success after SQLite failed.                                                                                             | Added a real `SELECT 1` readiness probe, split liveness from readiness, and returned `503` when storage is down.                                                        | Fixed               |
| B33 | Observability                                | Requests and stream events had no shared correlation identifier.                                                                                                                                       | Added validated or generated request IDs to response headers, errors, health data, and SSE metadata.                                                                    | Fixed               |
| B34 | Disconnect handling                          | Closing a chat request did not stop the in-process token, plan, or workflow work.                                                                                                                      | Bound request and response close events to an abort signal and made sleeps and runtime loops abort-aware.                                                               | Fixed               |
| B35 | Provider timeout                             | A live model call could wait indefinitely.                                                                                                                                                             | Added a configurable deadline clamped to 10 ms-300 s and combined it with the client abort signal.                                                                      | Fixed               |
| B36 | Workflow state                               | A disconnected workflow could remain `running` or be recorded as a generic failure.                                                                                                                    | Added `cancelled` as a durable run and step state, persisted cancellation, and stopped after disconnect.                                                                | Fixed               |
| B37 | SSE lifecycle                                | Runtime code could write after the client response had ended, causing avoidable write errors.                                                                                                          | Added a guarded send path that checks `destroyed` and `writableEnded`.                                                                                                  | Fixed               |
| B38 | Development shell                            | Several integration-pass file reads accidentally selected Bash again and reproduced the WSL/Hyper-V startup failure.                                                                                   | Re-ran every read with native PowerShell and recorded the repeated tool-selection error.                                                                                | Fixed operationally |
| B39 | Provider selection                           | Live mode depended only on `OPENAI_API_KEY` and a hardcoded OpenAI endpoint.                                                                                                                           | Added explicit provider/model/base URL/key configuration for Ollama, OpenAI, and compatible providers; health and UI now report the resolved provider.                  | Fixed               |
| B40 | Workflow history UI                          | The trace button referenced an undefined `workflowMetrics` value and could break the history view.                                                                                                     | Removed the undefined dependency and derived the visible runtime details from the selected run and persisted trace.                                                     | Fixed               |
| B41 | Workflow timing                              | The UI displayed a hardcoded duration instead of the event duration.                                                                                                                                   | Used the runtime `durationMs` from the live result and kept scripted timing only in demo mode.                                                                          | Fixed               |
| B42 | Provider status UI                           | Settings could show a connected runtime even when the provider was unreachable.                                                                                                                        | Made the UI read the readiness response and display configured/reachable/unreachable state from the server.                                                             | Fixed               |
| B43 | Proposal duplication                         | Reopening an artifact with an existing `proposalId` created another proposal.                                                                                                                          | Reused the persisted proposal when the artifact already had one.                                                                                                        | Fixed               |
| B44 | Trace visibility                             | The frontend had no persisted tool timeline even though tool traces existed in SQLite.                                                                                                                 | Added the agent-trace drawer, tool call rows, arguments/results, statuses, and timing to workflow history.                                                              | Fixed               |
| B45 | Trace layout                                 | The new trace drawer had no responsive CSS and could overflow on mobile.                                                                                                                               | Added trace modal, tool-entry, text-block, and narrow-screen styles; visual QA covers the shell at 390 px.                                                              | Fixed               |
| B46 | Authentication migration                     | Existing browser storage could still point at legacy anonymous workspace IDs after authentication was introduced.                                                                                      | Added session restoration, legacy-workspace claiming for the first account, starter-workspace creation, and workspace selection from the authenticated membership list. | Fixed               |
| B47 | Workspace client scope                       | A module-scoped workspace client could retain the previous workspace ID after a switch.                                                                                                                | Moved client construction into the authenticated workspace component with the workspace ID as its dependency.                                                           | Fixed               |
| B48 | Session expiry UX                            | An expired or revoked server session could leave the shell showing a generic API failure.                                                                                                              | Added a shared authentication-expiry event, cleared local session state, and returned the user to sign-in with a message.                                               | Fixed               |
| B49 | Shell identity                               | The workspace shell displayed hardcoded user identity and workspace count.                                                                                                                             | Replaced static identity with the authenticated user, selected workspace, and membership-derived role.                                                                  | Fixed               |
| B50 | Proposal typing                              | Nullable artifact or proposal content could violate the frontend's assumed string shape.                                                                                                               | Normalized nullable values before editing, diffing, and rendering proposal content.                                                                                     | Fixed               |
| B51 | Visual QA                                    | The visual check assumed the app could open an anonymous workspace and bypass authentication.                                                                                                          | Added unique-account registration, starter-workspace verification, and session reuse across the desktop/mobile QA browser.                                              | Fixed               |
| B52 | Sidebar rendering                            | An incorrectly nested JSX block in the workspace/account popover broke the authenticated Sidebar build.                                                                                                | Re-read the component boundary and corrected the popover nesting before rebuilding.                                                                                     | Fixed               |
| B53 | Responsive team drawer                       | Resizing from desktop to mobile could leave the team drawer in an inconsistent open state.                                                                                                             | Reset the responsive overlay state when the viewport crosses the mobile breakpoint.                                                                                     | Fixed               |
| B54 | Visual QA cleanup                            | Headless Edge could retain profile file locks during Windows cleanup.                                                                                                                                  | Made temporary-profile removal best effort without hiding screenshot or layout failures.                                                                                | Fixed               |
| B55 | Viewer hydration                             | A viewer snapshot could be mutated through seed re-indexing and stale-run normalization during load.                                                                                                   | Disabled local seed mutation, run normalization, empty-state creation, and conversation run resets for viewers.                                                         | Fixed               |
| B56 | Viewer affordances                           | Server-side viewer rejection existed, but several UI surfaces still displayed actions that implied mutation access.                                                                                    | Added explicit capability props across the shell and removed or disabled mutation controls while preserving inspection.                                                 | Fixed               |
| B57 | Proposal inspection                          | The Code Drawer looked up the first repository file instead of the artifact's matching path.                                                                                                           | Matched proposal files and apply comparisons by artifact path.                                                                                                          | Fixed               |
| B58 | Viewer administration                        | Viewer-readable membership data and owner-only audit/usage data had no frontend surface, and the existing settings dialog lacked modal focus behavior.                                                 | Added lazy API-backed settings panels, owner guards, member lifecycle controls, complete load states, and keyboard/focus management.                                    | Fixed               |
| B59 | Stop controls                                | The browser could abort a fetch without telling the server to cancel the active run.                                                                                                                   | Connected chat and workflow Stop actions to the workspace-scoped cancellation API.                                                                                      | Fixed               |
| B60 | Stale SSE callbacks                          | A stopped or replaced chat/workflow run could still apply late stream events to the current UI.                                                                                                        | Added per-run generation identifiers and guarded every event and finalizer.                                                                                             | Fixed               |
| B61 | Workflow cancellation identity               | Workflow cancellation needed the persisted agent-run identifier rather than the workflow definition identifier.                                                                                        | Stored `agentRunId` from stream metadata and used it for cancellation.                                                                                                  | Fixed               |
| B62 | Terminal state precedence                    | Cancelled messages, tasks, steps, tools, and runs could be presented as generic failures or remain visually active.                                                                                    | Added distinct cancelled states with explicit precedence and history styling.                                                                                           | Fixed               |
| B63 | Restart recovery                             | SQLite runs, steps, and tool traces could remain `running` after the process that owned them had stopped.                                                                                              | Added transactional startup reconciliation with `cancelled` runs/steps and `failed` unfinished tools.                                                                   | Fixed               |
| B64 | Production shell                             | Session middleware ran before compiled static content, so opening `/` returned `401` JSON instead of the login shell.                                                                                  | Mounted `dist` and the SPA fallback before API session middleware.                                                                                                      | Fixed               |
| B65 | Static-shell test fixture                    | The regression fixture wrote files outside the temporary `dist` path expected by the test server.                                                                                                      | Corrected the fixture paths and reran the full suite at 19/19.                                                                                                          | Fixed               |
| B66 | Visual QA default target                     | The QA script historically defaulted to Vite on port `5173`, so an unqualified run against the compiled server on `8787` timed out waiting for the login screen.                                       | Changed the default to `http://127.0.0.1:8787`, retained `TANDEM_APP_URL` as an override, and verified the compiled app directly.                                       | Fixed               |
| B67 | Overlay shortcuts                            | Global `Ctrl+K` and `Ctrl+N` handlers remained active while a modal was open, so they could stack an overlay or start a new task behind it.                                                            | Added an `aria-modal` guard to both global handlers and browser coverage for Settings and the Code Drawer.                                                              | Fixed               |
| B68 | Proposal audit query                         | The Code Drawer requested 200 audit events while the list API caps a request at 100, producing a 400 response and empty linked lifecycle evidence.                                                     | Aligned the request with the 100-event server contract and verified linked audit events in the proposal browser flow.                                                   | Fixed               |
| B69 | Dialog focus race                            | Initial focus was scheduled with `requestAnimationFrame`, so a fast browser assertion could inspect the dialog before its autofocus target had received focus.                                         | Replaced the effect with `useLayoutEffect` and focused the autofocus target synchronously before paint; build, API tests, and visual QA now pass.                       | Fixed               |
| B70 | Stress harness options                       | The initial k6 scenario contained an unsupported option and failed before producing measurements.                                                                                                      | Removed the invalid option, validated the executor schema, and preserved the design failure in the report.                                                              | Fixed               |
| B71 | Stress summary schema                        | Metrics were read from the wrong k6 JSON paths, producing incomplete or null summaries.                                                                                                                | Added normalized readers for count, rate, and latency percentile fields.                                                                                                | Fixed               |
| B72 | Capacity rate-limit poisoning                | A long capacity run exhausted the normal request quota and stopped measuring throughput.                                                                                                               | Added an explicit capacity-only bypass and verified the normal 120/20 rate-limit boundary in a second server process.                                                   | Fixed               |
| B73 | Connection storm after overload              | Excessive client concurrency produced connection refusals instead of meaningful HTTP load.                                                                                                             | Made the listen backlog configurable for capacity runs and classified network failures separately from HTTP errors.                                                     | Fixed               |
| B74 | Network failures as harness errors           | Expected overload refusals were recorded as generic test-harness failure.                                                                                                                              | Preserved them as explicit observations while retaining HTTP status classes and successful-request counts.                                                              | Fixed               |
| B75 | Elapsed-time QPS contamination               | Setup and teardown duration could lower the reported request rate.                                                                                                                                     | Preferred k6 measured rates and used elapsed time only as a fallback.                                                                                                   | Fixed               |
| B76 | Readiness quota consumption                  | The rate-limit verification request could consume the quota it was meant to test.                                                                                                                      | Used a separate server and controlled request count for the boundary check.                                                                                             | Fixed               |
| B77 | Process sampling alignment                   | CPU and RSS deltas were attached to the wrong sampling interval.                                                                                                                                       | Sampled API and k6 every 250 ms and normalized the first and last samples.                                                                                              | Fixed               |
| B78 | k6 exit-event race                           | A fast process exit could occur before the harness registered its exit listener.                                                                                                                       | Registered the exit listener immediately after spawning k6.                                                                                                             | Fixed               |
| B79 | Failed requests in QPS                       | Connection failures could inflate the apparent successful request rate.                                                                                                                                | Counted successful QPS only from 2xx status counters and reported network errors separately.                                                                            | Fixed               |
| B80 | Synchronous tree traversal                   | Recursive `stat`, `readdir`, and `lstat` calls blocked the API event loop during repository listing.                                                                                                   | Replaced the tree path with `fs.promises`, added an mtime-keyed directory cache, and coalesced concurrent rebuilds.                                                     | Fixed               |
| B81 | Incomplete SSE frames                        | Separate writes for fields could expose a partial event or be confused with a disconnect.                                                                                                              | Wrote each event as one complete `event:`/`data:` frame and guarded ended responses.                                                                                    | Fixed               |
| B82 | Unbounded slow-client buffer                 | A client that stopped reading could make the server retain output indefinitely.                                                                                                                        | Added `writableLength` checks and destroyed responses above `TANDEM_SSE_MAX_BUFFERED_BYTES`.                                                                            | Fixed               |
| B83 | Provider chunk assumption                    | Network chunks did not align with SSE lines or UTF-8 code points, corrupting fragmented deltas.                                                                                                        | Added a streaming decoder, retained line buffer, CRLF/LF handling, multiline data assembly, and delta merging.                                                          | Fixed               |
| B84 | Final answer waited for synthesis completion | The UI only received `token` events after the complete Synthesizer response.                                                                                                                           | Forwarded parsed provider deltas immediately through the parent bridge and retained ordered fallback chunks.                                                            | Fixed               |
| B85 | Cancellation did not prove worker reaping    | Sending cancellation did not establish that the active child process had exited before the run was closed.                                                                                             | Added graceful shutdown, a 500 ms grace period, escalation, worker-exit waiting, and measured cleanup time.                                                             | Fixed               |

## Verification Record

Commands run with native PowerShell:

```powershell
npm.cmd test
npm.cmd run build
$env:TANDEM_APP_URL="http://127.0.0.1:8787"; npm.cmd run qa:visual
npm.cmd audit --audit-level=moderate
node --check scripts\stress-api.mjs
node --check scripts\sse-capacity.mjs
npm.cmd run bench:quick
npm.cmd run bench:sse:quick
```

Latest automated result:

```text
tests 35
pass 35
fail 0
```

Latest production build:

```text
1849 modules transformed
dist/assets/index-BKM1iWid.css  114.37 kB
dist/assets/index-BdW9MgkM.js   589.34 kB
```

The build is successful. Vite also emits its standard advisory for a chunk larger than 500 KiB. No TypeScript or bundling error occurred.

Latest browser QA result with Edge DevTools device metrics:

```text
authenticated setup
unique account registered
starter workspace created and selected

proposal lifecycle
pending proposal, quota, and linked audit event visible
first rejection click: Confirm reject
second rejection click: Rejected persisted
second proposal: approved and Applied
rejected/applied cards retained with linked lifecycle audits

accessibility
Settings initial focus and Escape restoration passed
Ctrl+K/Ctrl+N isolation passed for Settings and the Code Drawer
command palette Arrow/Home/End/Enter navigation passed

desktop
viewport/document width: 1440/1440
Code Drawer: 1412 px wide and contained

mobile
viewport/document width: 390/390
Code Drawer: 376 px wide and contained
no document horizontal overflow
```

Artifacts:

- `tandem-final-1440.png`
- `tandem-final-390.png`
- `tandem-code-history-1440.png`
- `tandem-code-history-390.png`

Stage 8 quick capacity recheck before the Stage 9 tree optimization:

```text
status: passed
live closed-loop peak: 6,445 QPS at 100 VUs, p99 21.2 ms, zero network errors
ready peak: 3,962.6 QPS
session peak: 2,893.7 QPS
workspace peak: 1,075.5 QPS
tree peak before async/cache: 54.9 QPS at useful low concurrency
contention: 1 accepted revision update, 399 conflicts
rate limit: 120 accepted, 20 rejected
failure list: empty
raw result: tmp/stress-result.json
```

The running API health check returns `status: "ready"`, `mode: "live"`, nested `provider.provider: "ollama"`, `provider.model: "qwen2.5-coder:3b"`, `provider.supportsTools: true`, `provider.supportsVision: false`, `provider.health: "configured"`, `checks.database: "up"`, and schema version `4`. The verified run and trace evidence is recorded in the current checkpoint above. The live and readiness probes both return HTTP `200` while the development API is running, and each response includes a distinct `X-Request-Id`.

The automated API suite covers registration, login, cookie/session restoration, CSRF rejection, logout revocation, owner/viewer authorization, workspace isolation, audit/usage records, independent public/authenticated rate limits, public production shell delivery, startup recovery, proposal persistence and conflict handling, cancellation, the live provider/tool path, process-isolated specialist execution, parent authority, crash handling, and secret isolation. The separate browser pass covers proposal review and decisions, linked audits, process IDs and handoffs, dialog focus, shortcut isolation, and command navigation. The k6 capacity pass covers the API throughput boundary separately. Neither the browser nor capacity check is a full cross-browser end-to-end or security test. `npm.cmd audit --audit-level=moderate` reports `0 vulnerabilities`.

## Historical Stage 8 Production Backlog

This list is preserved as part of the Stage 8 chronology. The current hardening
ledger is
[production-runtime-upgrade/15-PRODUCTION-HARDENING-BACKLOG.md](production-runtime-upgrade/15-PRODUCTION-HARDENING-BACKLOG.md).

1. Harden identity operations with email verification, password reset, MFA, invitations, SSO, secure secret management, and shared rate limiting.
2. Add durable queues, worker leases, retries, checkpoint continuation, resumable streams, and scheduled workflows.
3. Add centralized logs, traces, metrics, alerting, provider fallback, and distributed operational controls.
4. Add a real multi-file patch transaction and OS-level isolation before executing generated or untrusted programs.
5. Add backup/restore, PostgreSQL migration planning, secret rotation, incident response, and production runbooks.
6. Add cross-browser Playwright E2E, penetration, dependency-policy, and large-repository tests.
7. (Later completed) Lazy-load frontend surfaces to remove the bundle-size
   warning.
8. Add a 30-minute soak, write-heavy contention, remote-provider streaming capacity, and multi-process scaling tests.

## Documentation Map

- `README.md`: setup, implemented capabilities, API, and boundaries.
- `IMPLEMENTATION_LOG.md`: this chronological engineering record.
- `PROJECT_BUILD_REPORT.md`: complete architecture and build narrative.
- `PERFORMANCE-AND-STRESS.md`: capacity method, measured limits, raw evidence, and scaling experiments.
- `CONCURRENCY-AND-SSE-VALIDATION.md`: repository-cache, SSE, provider-streaming, cancellation, and concurrent-stream measurements.
