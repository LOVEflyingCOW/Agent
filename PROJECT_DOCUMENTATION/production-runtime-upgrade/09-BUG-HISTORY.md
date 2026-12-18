# Bug History

## Purpose

This is the consolidated defect history for the project through the production
runtime upgrade. It combines:

- defects 1 through 29 from the earlier real-agent runtime report;
- runtime integration defects found while adding durable graphs, workers,
  leases, replay, and sandboxing;
- stress-harness and resource-safety defects found while pushing the runtime to
  its measured stream and process-fan-out boundaries;
- documentation defects found during the final audit.

Some defects were source bugs. Others were test, tooling, layout, lifecycle, or
documentation failures. They are included because they changed engineering
decisions.

## Defects 1 to 29

|  ID | Defect                                                                      | What changed                                                                                                    |
| --: | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
|   1 | UI labels implied several agents while one prompt loop performed every role | A live team path forks four named specialist processes and persists execution handoffs                          |
|   2 | Parent-child responses could be applied without reliable correlation        | Every model and tool request gets a request ID and separate pending maps                                        |
|   3 | Child-side tool metadata could be treated as authority                      | Parent independently validates every role/tool request; children receive names, not capability objects          |
|   4 | Child environment filtering used a denylist                                 | Environment is built from an explicit allowlist, so new secrets are excluded by default                         |
|   5 | A child crash could leave a run pending forever                             | Ready and run promises settle on exit, error, timeout, malformed IPC, or explicit failure                       |
|   6 | Windows child teardown could return `EPERM`                                 | Cleanup became cached, idempotent, race-aware, and reaps the process                                            |
|   7 | Calling API close more than once could repeat shutdown errors               | API and worker close paths cache one close promise                                                              |
|   8 | A child could outlive the request controller                                | Abort propagates through IPC, provider requests, pending maps, and forced cleanup                               |
|   9 | Startup left interrupted rows looking active                                | Reconciliation moves unfinished runs, executions, traces, workflows, and steps to terminal states               |
|  10 | UI displayed stale agent names                                              | Agents view filters to live runtime roles and checks the execution contract                                     |
|  11 | Per-role model routing existed only on the backend                          | `specialistModels` metadata reaches the browser and persisted conversation state                                |
|  12 | Execution graph and composer overlapped at narrow widths                    | Layout containment and desktop/mobile visual checks were added                                                  |
|  13 | Visual fixture omitted the real role-model metadata                         | Fixture now mirrors the API `meta.specialistModels` shape                                                       |
|  14 | Commands attempted WSL on a machine without WSL2/Hyper-V                    | Project operations moved to native Windows PowerShell and `npm.cmd`                                             |
|  15 | Complex PowerShell quoting caused a parser error                            | Search commands were simplified and split                                                                       |
|  16 | Vite reported a main chunk above 500 KiB                                    | Resolved by lazy-loading the workspace shell and product surfaces; the final build emits 32 chunks with no large-chunk warning |
|  17 | Provider requests could wait indefinitely                                   | Provider deadline and run abort signal were combined                                                            |
|  18 | Closing the browser did not always stop work                                | Response close aborts orchestration and active provider work                                                    |
|  19 | SSE code could write after response end                                     | Guarded send checks `destroyed` and `writableEnded`                                                             |
|  20 | Proposal audit request exceeded server page limit                           | Client request aligned with the server contract and QA checks linked events                                     |
|  21 | Dialog focus assertion raced the focus effect                               | Initial focus moved to a layout-time path                                                                       |
|  22 | Tests proved a component existed but not the architectural claim            | Visual QA now checks process shape, PIDs, models, handoffs, containment, and keyboard behavior                  |
|  23 | Repository traversal blocked the event loop                                 | Recursive traversal moved to `fs.promises` with bounded depth and entry count                                   |
|  24 | Concurrent tree requests repeated scans and could race invalidation         | In-flight coalescing, mtime-keyed directory cache, generation invalidation, and 5,000-entry LRU were added      |
|  25 | SSE fields could be written as partial frames                               | One helper builds and checks a complete frame                                                                   |
|  26 | A slow client could grow server buffering without bound                     | SSE buffered-byte ceiling destroys the stream and enters cancellation                                           |
|  27 | Provider SSE parser assumed network chunks matched semantic boundaries      | Parser retains partial UTF-8 and line state across chunks                                                       |
|  28 | Final answer looked streamed only after full synthesis completed            | Synthesizer uses provider deltas with a bounded fallback for complete responses                                 |
|  29 | Cancellation had no bounded graceful teardown                               | Shutdown, cancel, forced kill, terminal state, and process reap were sequenced                                  |

## Runtime Integration Defects

### Defect 30: Attachment-Only Messages Were Rejected

The validation boundary treated a message with attachments and no text as
empty. The UI could compose that state, but the API rejected it.

The schema now accepts an attachment-only message when at least one attachment
is present, while still rejecting a message with neither text nor attachment.

### Defect 31: Empty Attachment Arrays Were Accepted as Content

A second validation path treated `attachments: []` as proof that the message
had content. That allowed a semantically empty message through one route while
another route rejected it.

Validation now checks the effective attachment count, not the presence of the
array property. Browser and server behavior are aligned.

### Defect 32: `options.taskGraph` Was Not Routed to the Durable Executor

The graph parser existed and tests could normalize a graph, but the chat request
path did not reliably hand `options.taskGraph` to the durable workflow.

A request using the feature could fall back to the legacy path. The API now
normalizes the graph, creates a durable workflow, and invokes the graph runner.

### Defect 33: Startup Reconciled Legacy Runs but Not Every Durable Workflow

Recovery initially handled older workflow, step, run, and tool records. It did
not fully reconcile all durable agent workflows after process restart.

Startup reconciliation now marks affected workflows and tasks consistently and
records the interruption reason. Resume remains an explicit operator action.

### Defect 34: Cancellation Was Not Consistently Workspace-Fenced and Idempotent

An early cancellation path could operate without the full workspace predicate
or could repeat terminal transitions. That created a tenant-isolation risk and
ambiguous repeated behavior.

Cancellation now selects by workflow and workspace, uses a transaction, checks
terminal state, expires or fences active ownership consistently, and is safe to
repeat.

### Defect 35: Resume Could Race a Live Worker

Resume could reopen a task while a worker still held a valid lease. A second
worker might then run the same task and produce conflicting output.

Resume now expires stale leases, checks for any live lease after expiry, and
returns HTTP `409` instead of reopening work while an owner remains fenced in.

### Defect 36: Claims Were Scoped to One Workflow

Remote workers could claim from a requested workflow but could not fairly
compete for every ready task in their registered workspace. This weakened the
distributed-worker model and made idle workers depend on client-supplied
workflow selection.

Claims became workspace-global and role-filtered. An optional workflow scope
remains available for a worker that intentionally serves only one workflow.

### Defect 37: Operator and Worker Administration Routes Were Missing

The persistence layer could create workflows and workers, but owners had no
complete API to inspect workflows, replay events, resume, cancel, list workers,
register workers, or revoke workers.

The operator routes and the bearer-authenticated worker router were added. The
worker router is mounted at both `/api/worker` and `/api/v1/worker`.

### Defect 38: Global Claims Needed a Ready-Task Index

Once claims became workspace-global, polling without a suitable index increased
scan work and contention.

A dedicated ready-task index was added for queued claim candidates. SQLite still
serializes the claim transaction, but the selection work is narrower.

### Defect 39: Public Graph Attempts Did Not Match Persistence

Graph validation could accept up to 10 attempts when the environment allowed
it, while `createAgentWorkflow()` persisted at most 5 without making that layer
obvious.

The mismatch is now documented as an effective persistence clamp. It remains a
source-level discrepancy to resolve before advertising 10 durable attempts.

### Defect 40: Public Retry Delay Did Not Match Persistence

Graph validation could accept a retry delay up to 300,000 ms while persistence
stored at most 60,000 ms.

This is recorded as a second effective clamp. It matters because exponential
backoff starts from a different persisted value than the caller may believe.

### Defect 41: Concurrency Had Four Different Meanings

Documentation and tests sometimes described graph concurrency as `8`. The
normalized fallback is `4`; the default environment ceiling is `8`; the source
maximum is `64`; SQLite stores at most `32`.

All current documentation now names the layer. Confusing these values would
mislead both performance analysis and API use.

### Defect 42: A Nonexistent Retry Event Entered the Documentation

The replay page listed `task.retry_scheduled`, but the runtime never emitted
that event. A retryable failure is `task.failed` with `exhausted: false` and
`retryDelayMs`, followed later by `task.started`.

The wrong event was removed. This illustrates why event payloads are an
integration contract and should be audited against source.

### Defect 43: Historical Pages Still Claimed Schema 4 and 35 Tests

Older documents were accurate when written but became misleading after schema
version 6 and the expanded test suite.

The older pages are retained as history with supersession notices pointing to
the current production-runtime documentation. Historical values are not
silently rewritten because the learning record is useful.

### Defect 44: Historical Pages Claimed Missing Leases, Replay, and Sandboxing

Several older open-risk sections described the system before the production
runtime upgrade. Those claims are no longer current.

The historical pages now identify the older statements as superseded. The
current limitations are narrower: SQLite is still single-host, local
specialists are not containerized, and live Docker/Podman behavior remains
unverified in this workspace.

### Defect 45: Build Documentation Declared Completion Too Early

The build log marked documentation complete while pages 07 through 12 did not
exist. That created broken links and a false completion signal.

The status was changed to in progress and will return to complete only after
all pages exist and the consistency audit passes.

### Defect 46: The WSL Wrapper Was Selected Repeatedly

Even after the environment lesson was documented, several continuation
commands still attempted the unavailable Bash/WSL wrapper.

Those outputs were discarded rather than treated as project evidence. All
subsequent reads and audits use native Windows PowerShell. The runbook now
states that requirement explicitly.

## Stress Validation Defects

### Defect 47: Schema Version 1 Reported Degraded Runs as Passed

The first frontier harness schema wrote a terminal `status: "passed"` even
when `degradation.degraded` was true. A completed run with unacceptable
first-token latency, event cadence, or health latency could therefore be
reported as a success.

Schema version `2` centralizes status classification, distinguishes `passed`
from `degraded` and `failed_assertions`, and exits nonzero for degraded runs.
Existing schema-version-1 artifacts remain in the evidence record, but their
`degradation` object is authoritative.

### Defect 48: Event-Loop Durations Were Multiplied by 100

The harness treated nanosecond samples as milliseconds and then applied a
second conversion. Active and idle event-loop durations were therefore 100
times too large.

The reporting path now keeps the measured values in milliseconds and computes
event-loop utilization from a consistent unit. This defect affected reporting,
not the stream timings that had already been recorded in milliseconds.

### Defect 49: The First 4,096-Stream Run Measured Provider Admission

The first 4,096-stream attempt completed 4,064 samples and failed 32 with a
mock-provider `fetch failed`. The failures were not HTTP errors from Tandem.
The mock provider accepted fewer connections than the API opened.

The provider and API listen backlogs were raised before the clean run. The
failed artifact remains preserved as
`tmp/sse-frontier-4096-breaking.json` so the contaminated experiment is not
silently deleted or mistaken for application capacity.

### Defect 50: Windows Directory Deletion Could Leave Stale Cache Entries

The asynchronous repository cache was keyed by parent-directory `mtimeMs`.
Windows did not always update that timestamp when a child directory was
removed, so cached descriptors could continue to reference a deleted path.

A recursive watcher now invalidates affected cache entries, and
`RepositoryService.close()` releases the watcher during shutdown. This was a
correctness defect introduced by an otherwise successful performance change.

### Defect 51: Team Fan-Out Could Exhaust Host Memory

The process-isolated team path multiplied each stream into several specialist
processes. A 128-stream experiment created 39 processes, reached 1,590.3 MiB
aggregate RSS, and left only 56 MiB available before the run stopped at
`0/128`.

The harness now stops on aggregate RSS, process count, handle count, and
available-memory boundaries. This is a successful safety failure, not a
supported 128-agent capacity result. Solo SSE and team process fan-out remain
separate workload classes.

## Public User Path Verification Defects

### Defect 52: DAG HTTP Chat Was Only Indirectly Covered

The graph parser, store methods, and orchestrator had tests, but the main
user-visible contract did not. `server/api.test.mjs` contained no
`options.taskGraph` request, so it did not prove that `POST /api/chat` routed a
graph through the durable executor, emitted ordered `workflow_event` frames,
persisted tasks, or returned the graph from the workflow endpoint.

An HTTP integration test now sends a complete graph through the public chat
endpoint. It asserts DAG metadata, plan tasks and dependencies, agent and task
lifecycle events, strictly increasing workflow-event sequence numbers, final
tokens, persisted graph/task state, ordered history, and cursor-based replay.

### Defect 53: Resume and Incremental Replay Stopped Below HTTP

Resume and replay had been tested at the durable workflow and store layers, but
the public resume endpoint and replay cursor were not exercised over HTTP. That
left routing, authorization, conflict status, and stream behavior unproven.

The HTTP suite now covers a failed run followed by
`POST /api/agent-workflows/:id/resume`, wrong-run rejection, resumed and
completed events, preservation of completed work, and incremental event replay
after a cursor. Separate checks reject resume when a live lease exists, when
the runtime is in demo mode, and when the caller is a viewer.

### Defect 54: Sandbox Tests Did Not Exercise the Lifecycle

The sandbox tests initially checked argument construction and the
missing-runtime path. They did not execute the mocked lifecycle far enough to
prove stdin delivery, stdout/stderr capture, failed exit handling, forced
cleanup, cancellation termination, or result normalization.

The suite now covers successful execution, non-zero exit diagnostics and
cleanup, cancellation with `SIGTERM` and container removal, unsafe option
rejection, fail-closed behavior when no runtime is usable, and output
normalization. A real-container test is implemented and gated by
`TANDEM_SANDBOX_TEST_IMAGE`. It was skipped because Docker Desktop's Linux
engine was unavailable on 2026-12-09. Mocked lifecycle coverage is not a claim
of real container or Windows bind-mount validation.

### Defect 55: The DAG Feature Was Invisible to Frontend Users

The backend accepted a task graph, but `src/` had no `taskGraph` path. Users
could not send a DAG from the composer, inspect graph topology, or see
persisted `workflow_event` records. The feature existed mostly behind the API.

At that stage, the frontend defined a bounded five-node default graph, sent it
from DAG mode, consumed workflow events, merged task updates with graph
metadata, and rendered topology, dependency levels, concurrency, and persisted
events.
Vitest coverage verifies the graph helper, composer payload, agent panel
topology display, and workspace event rendering. This is component-level
coverage, not a browser-level end-to-end test.

The later autonomous-planner iteration retained the five-node reviewable graph
as an explicit contract, but changed the composer DAG button to request live
planning without injecting that fixture. The deterministic fallback is four
nodes. The browser E2E and Composer test now document that current behavior.

### Defect 56: The Root Test Command Tried to Execute Vitest Files with Node

After frontend tests were added, the root `node --test` discovery pattern also
matched TypeScript test files intended for Vitest. That caused the backend
runner to attempt files it could not parse or execute, making the combined test
command unreliable even though each suite worked in isolation.

Test discovery is now split explicitly:

```text
npm.cmd test
  npm.cmd run test:backend  -> node --test "server/*.test.mjs"
  npm.cmd run test:web      -> vitest run
```

The historical result for this iteration was 68 backend tests discovered, with
67 passed, 0 failed, and 1 gated real-container test skipped, plus 7 frontend
tests passed in 4 files.

## Production Hardening Defects

### Defect 57: Streaming Had No Global Admission Contract

Per-process request counters could not bound concurrent long-lived SSE work
across multiple API processes. Each process could independently admit its own
capacity, multiplying the real stream count and allowing provider, worker, and
database pressure to exceed the configured limit.

Admission now uses expiring leases in the shared SQLite database before SSE
headers are prepared and before durable workflow mutations begin. Chat and
workflow pools have independent capacities, each request owns a random lease,
renewal and release are owner-checked, expired leases are reclaimed, and
overload returns HTTP `429` with `Retry-After`. The test suite covers a single
shared pool across two store instances, owner misuse, TTL cleanup, release, and
HTTP retry guidance.

This boundary coordinates processes that share the same database file. It is
not a distributed semaphore for independent hosts or database servers.

### Defect 58: A Self-Declared Sandbox Capability Was Not Attestation

The worker could register with a claimed executor and sandbox name, but the
server had no signed proof that the claim came from the expected worker
runtime. A malicious or stale client could advertise capabilities it did not
have.

Worker registration now uses a server nonce challenge and an Ed25519 signature
over the worker identity, workspace, key, image digest, capabilities, issue
time, and expiry. The server rejects replay, substituted claims, unknown or
revoked keys, wrong ownership, and expired challenges. This is a software
trust chain rooted in a private key held by the worker. It does not measure the
host kernel or firmware and is not TPM-backed attestation.

### Defect 59: Attestation Negative Paths Were Not Initially Complete

The first attestation tests risked proving only the happy path. A signed token
with the wrong nonce, worker, workspace, key, image, or capability could have
been accepted if implementation and tests shared the same omission.

The integration suite now changes each signed field independently and expects
rejection. It also covers expired challenges and expired claims. Creating a
second active signing key correctly fails; the initial test setup accidentally
exercised that constraint with the same key ID and had to be corrected to use
an unrelated key before the full suite passed.

### Defect 60: Attestation Test Setup Missing `randomBytes`

After correcting the signing-key fixture, the focused test exposed a missing
`randomBytes` import in `server/api.test.mjs`. The failure was a test harness
defect rather than an attestation implementation defect, but it prevented the
new challenge path from receiving evidence.

The import was added, the focused security suite passed 9/9, and the complete
backend suite subsequently passed 71 tests with only the environment-gated
real-container test skipped.

### Defect 61: Docker CLI Presence Was Mistaken for Usable Isolation

`docker version` could find the Docker client while the Docker Desktop Linux
engine pipe was unavailable. That environment cannot execute the gated real
container lifecycle test, even though mocked command construction and cleanup
tests can pass.

The project treats the real-container test as blocked, not passed. The sandbox
also fails closed when no configured runtime is usable. Mocked lifecycle tests
are explicitly separated from proof of Windows bind-mount, user, network, and
container cleanup behavior.

### Defect 62: Identity Audit Tests Checked the Wrong Scope and Recovery Login

The initial identity tests read audit events through a workspace-scoped lookup,
even though reauthentication, MFA enrollment, login challenges, and session
revocation are account-level operations. This made correct account audit events
look absent and could have encouraged moving them into a workspace boundary
where they do not belong.

The store now exposes `listAuditEventsForUser`, and the identity tests assert
against the account audit stream. Recovery-code authentication also exposed a
second defect: `verifyMfaLoginChallenge()` returned a result object but did not
unwrap its `value`, so the login path classified a valid recovery code as an
ordinary TOTP step. The return contract is now explicit with
`value: result.value ?? result`, and the suite covers recovery-code login
through the public HTTP route.

### Defect 63: SSE Lifecycle Callbacks Lost the Registry Receiver

The SSE lifecycle instrumentation depended on callbacks that could not safely
use `this` to reach the `MetricsRegistry`. Node's `EventEmitter` invokes a
normal listener with the response emitter as its receiver, not the registry
object that configured the listener. A finalizer written around `this` could
therefore fail to reach registry state even though the stream itself worked.

`startSseStream()` now captures the registry instance and returns a closure
based lifecycle object. The `finish`, `close`, and `error` listeners delegate
through that captured object rather than relying on callback receiver
semantics.

### Defect 64: `finish` and `close` Could Count the Same Stream Twice

One SSE response can emit more than one terminal event. In particular, a
normal `finish` may be followed by `close`. Counting each event made one
logical stream appear as two completed or cancelled streams and could decrement
the active gauge twice.

Finalization is now idempotent. The first terminal classification wins, active
counts are decremented once, duration is recorded once, and later lifecycle
events are ignored. A focused test emits both `finish` and `close` and expects
exactly one terminal series and one duration sample.

### Defect 65: Wrapped Provider Errors Were Misclassified

The provider boundary wraps low-level network and protocol failures in
`ModelProviderError`. Higher runtime layers can wrap that error again. Checking
only the outer exception for `instanceof ModelProviderError` missed legitimate
provider failures hidden in the `cause` chain.

Provider classification now traverses the complete `cause` chain. The
provider-error counter increments once when any link is a
`ModelProviderError`, and a network-failure integration test verifies the
counter changes from `0` to `1`.

### Defect 66: Client Cancellation Was Counted as a Provider Failure

The provider request rejects with an `AbortError` when the client disconnects or
the active run is cancelled. Treating every rejected provider promise as a
provider failure polluted the error metric with expected cancellation.

Cancellation is now checked first. The upstream provider signal must become
aborted, the SSE lifecycle is classified as `cancelled`, and
`tandem_provider_errors_total` remains unchanged. The HTTP test holds a
provider request open, aborts the client, waits for cleanup, and asserts both
conditions.

### Defect 67: A Metrics Snapshot Could Mutate Observed State

Admission cleanup and admission observation have different contracts. Reusing
the cleanup-oriented admission snapshot for metrics could delete expired lease
rows while an operator was only trying to observe the system.

`getRuntimeMetricsSnapshot()` now performs read-only queries. Expired admission
leases are excluded from the reported gauge but remain in the table until an
acquisition or housekeeping path owns their cleanup. The regression test
expires one lease, takes a snapshot, and verifies the expired row is still
present.

### Defect 68: Slow-Client Overflow Looked Like Ordinary Cancellation

When an SSE client exceeded the buffered-byte ceiling, destroying the response
eventually emitted `close`. Without an earlier classification, the generic
close path recorded `cancelled` and hid the real backpressure failure.

The SSE writer now marks `slow_client` before destroying the response. The
idempotent lifecycle finalizer preserves that first outcome even when `close`
and `finish` follow. The test expects exactly one `chat|slow_client` outcome,
no active stream, and one duration sample.

### Defect 69: The Browser Text-Click Helper Compared an Element to a String

The CDP helper inserted the root selector through string interpolation but
compared the resulting value to the identifier `document`. The generated
condition behaved like `document === "document"`, so the normal document root
was never selected and text-targeted browser actions could fail before the
real UI path was exercised.

The helper now JSON-encodes the root expression and selects either the document
or one explicit root element. The browser E2E uses this path to choose DAG mode
and proves the corrected selector against the production UI.

### Defect 70: The Registration Browser Selector Was Too Broad

The first browser flow clicked a broad button match inside the authentication
mode switch. That did not reliably select account creation, so the later input
assertions could time out even though the registration form itself worked.

The E2E now targets the second mode-switch button explicitly and waits until
the three registration inputs exist before typing account data.

### Defect 71: Authentication Completion and Workspace Reads Raced

The test fetched the workspace immediately after submitting registration.
Sometimes the request ran before the authenticated shell and initial workspace
were ready, producing a false E2E failure unrelated to the application.

The browser runner now waits for the visible workspace shell, composer, and
conversation surface before requesting the workspace ID. This keeps the setup
race in the harness from being mistaken for an API or persistence defect.

### Defect 72: DAG Mode Could Be Clicked Before Its State Was Interactive

The run-mode control could be present in the DOM while still disabled or
uninitialized. Clicking it as soon as it existed sometimes sent the next prompt
through the wrong mode.

The E2E now waits for an enabled DAG option, clicks it, and then verifies that
the control reports `aria-pressed="true"` before submitting the prompt.

### Defect 73: Reload Looked for Conversations at the Wrong Response Level

After reload, the helper read `body.conversations`, but
`GET /api/workspace` returns the conversation array under
`body.state.conversations`. The empty lookup caused the seeded conversation to
remain selected and made persistence appear broken.

The helper now reads the actual nested workspace state before selecting the
persisted workflow conversation.

### Defect 74: The Retry Assertion Expected a New Execution Row

The first browser resume assertion expected six execution rows after a failed
task was retried. The durable contract intentionally keeps one execution slot
per `(run, sequence)` and increments `attemptCount`.

The test was corrected to require five execution rows, synthesizer
`attemptCount === 2`, and reuse of the original failed execution ID. This was
a test-model defect, but correcting it strengthened the evidence for
idempotent retry behavior instead of weakening the implementation.

### Defect 75: One Failed Trust-Detail Read Hid the Other Worker Evidence

The first worker-management implementation loaded signing keys and container
attestation with `Promise.all()`. If either endpoint failed, the whole detail
load rejected, even when the other endpoint had returned useful, current
evidence. A transient key-list failure could therefore make a valid
attestation look absent, or a missing attestation endpoint could erase the
signing-key state.

The detail reads now use `Promise.allSettled()`. Successful values are retained,
missing values are represented explicitly, and the row surfaces a contextual
partial-detail warning plus a retry action. A regression test rejects the
signing-key endpoint while requiring the attestation to remain visible.

### Defect 76: Worker Health Needed a Time Boundary, Not a Stored Online Bit

The database stores whether a worker is enabled, but it does not persist a
live connection state. Reusing the `online` field as if it were current would
make an abandoned worker look healthy indefinitely.

The UI now derives health from `lastHeartbeatAt` and the worker's
`leaseSeconds`. A recent heartbeat is online, an expired heartbeat is a stale
lease, and disabled workers are removed from the active inventory. This keeps
the display tied to the lease contract instead of inventing a second liveness
authority.

### Defect 77: SQLite Values Were Modeled Too Narrowly as Strings

The database layer treated selected SQLite values as plain strings. The actual
`node:sqlite` output union includes `null`, numbers, bigints, strings, and byte
arrays. A malformed schema, a different column type, or an optional value could
therefore reach string and date logic without being checked.

The boundary now uses `sqliteText()` for required text, rejects unsupported
byte arrays, and parses timestamps only after validating their text form.
Optional timestamps return `null` instead of becoming an invalid date.

### Defect 78: Nullable JSON and Workflow Columns Were Assumed Present

Optional workflow scopes, JSON columns, timestamps, knowledge fields, and
workspace state can legitimately be null. The compiler exposed branches that
still assumed they were present, including paths that could accept malformed
stored workflow step arrays.

Stored workflow statuses, workspace state, knowledge fields, JSON, timestamps,
and step arrays are now normalized or rejected explicitly when read.

### Defect 79: Optional Workflow Scopes Had the Wrong Inferred Default Type

Methods that accept either one workflow ID or a workspace-wide `null` scope
did not describe that contract clearly enough for checked JavaScript. The
default value could be inferred differently from the nullable value passed
through SQL and nested helpers.

The methods now use explicit nullable JSDoc contracts and normalize the scope
before constructing queries.

### Defect 80: Attachment URLs Needed Runtime Narrowing for Typed Image Parts

The provider contract requires an image part to contain a string data URL.
Attachment input is external data and may omit `dataUrl` or provide another
type.

The live runtime and orchestrator now narrow the attachment MIME type and data
URL before creating typed image content. An attachment can still be displayed
or named without qualifying as a provider image part.

### Defect 81: Empty Promise Settlement Needed an Explicit Value

Timeout and polling helpers created promises that were intended to resolve with
no useful result. Checked JavaScript exposed the difference between an empty
settlement and a `void` contract.

The helpers now call `resolve(undefined)`, making the empty result explicit
without changing timeout or polling behavior.

### Defect 82: Queue Shift and Graph Depth Could Be Undefined

`Array.prototype.shift()` returns `string | undefined`, even when a queue
appears non-empty by inspection. Graph depth aggregation also needed a
defined numeric fallback.

The DAG validation loop now stops if a shifted key is undefined and normalizes
depth with a numeric fallback before comparing or persisting it.

### Defect 83: A Type-Check-Only Workflow Could Look Like Full CI

The focused server workflow installed dependencies and ran
`npm run typecheck:server`, but it did not run backend tests, frontend tests,
the aggregate TypeScript projects, or the production build. A green result
therefore proved an important boundary while still allowing a broken test suite
or failed deployment build.

The workflow was replaced by one mandatory verification job that runs
`npm run verify` and a production dependency audit. Browser and real-container
jobs remain explicit optional jobs instead of being silently omitted from a
job described as complete.

### Defect 84: Item-8 Documentation Retained a Superseded Workflow and Inventory

After the full CI workflow replaced the focused type-check workflow, the build
log and server-contract page still linked to the deleted
`server-typecheck.yml` file. The documentation also retained the previous
19-page and 38-Markdown-file inventory.

The links, status statements, numbered page range, Markdown count, and backlog
entry were reconciled after the audit. This was a documentation correctness
defect: executable configuration and learning material described different
project states.

### Defect 85: Duplicate Terminal Delivery Had No Exact-Replay Contract

The first worker protocol treated a repeated completion or failure request as a
new attempt to mutate terminal state. After a lost HTTP response, the correct
retry could therefore receive `409` even though the server had already
committed exactly the requested outcome. That made an ambiguous client failure
look like a task conflict and could leave the worker waiting for lease expiry or
for a runner to reconcile the workflow.

Terminal requests now use the stable execution identity
`(task ID, attempt number)`. The server returns the historical attempt, task,
and original event with `replayed: true` when the stored outcome is structurally
identical. A different output, error, or cancellation classification returns
`409 task_attempt_outcome_conflict`. Replay still requires workspace, workflow,
lease-hash, and optional worker identity checks, but an already committed exact
outcome may be read back after lease expiry because replay does not create a new
transition.

The remote worker now builds one immutable completion body and retries the same
body after an unconfirmed response. Once completion transport starts, it never
sends a competing `/fail` request.

### Defect 86: Completion Was Marked Started Before Result Preparation

The remote worker's completion flag was set before executor output had been
normalized and the immutable request body had been built. If preparation
failed, the catch path assumed a completion request might already have
committed and suppressed `/fail`. A known executor-preparation failure then
looked like an uncertain transport outcome and was left to lease expiry.

Body preparation now completes first. The flag is set immediately before the
first completion HTTP request. A preparation failure remains a normal
pre-completion failure and records `/fail`; a lost response after transport
starts remains an idempotent completion retry. The regression test throws while
stringifying executor output and verifies that no completion request is sent
and exactly one failure request is recorded.

### Defect 87: Workspace Hydration and Page-Leave Persistence Raced

The workspace shell could render a cached local snapshot before the server
snapshot had finished hydrating. Local-state writes were debounced, and server
saves had a separate longer debounce. A browser reload could therefore run
before the latest workflow snapshot was written to either boundary and then
observe an older server revision. The durable workflow existed, but the reloaded
UI could select a stale workspace and fail to recover the DAG conversation.

Workspace content is now gated behind an explicit hydration-ready state.
`WorkspaceApp` uses a synchronous `pagehide` boundary to persist the latest
in-memory snapshot immediately before navigation or reload, and only marks the
workspace dirty when that snapshot differs from the last server-acknowledged
snapshot. The browser E2E now verifies that a completed workflow survives a
full reload under this boundary.

### Defect 88: Distributed Counter Names Rendered a Duplicate `_total` Suffix

The distributed runtime metric registry stored a counter name exactly as the
caller supplied it, then appended `_total` during Prometheus rendering. Many
callers already used Prometheus naming convention, so a source name such as
`tandem_worker_claims_total` was exported as
`tandem_worker_claims_total_total`.

Two spellings of one logical counter created an inconsistent scrape contract
and made dashboards depend on which caller happened to record a sample.
Counter names are now normalized at the registry boundary by removing one
existing `_total` suffix. Both `name` and `name_total` inputs produce one valid
`name_total` series. The regression test exercises both spellings, checks the
snapshot identity, and rejects any `_total_total` output.

### Defect 89: Edge Kept a Temporary-Profile Handle During E2E Teardown

The browser E2E passed its functional assertions, but shutdown could leave an
Edge child process or descendant holding the isolated temporary profile. The
cleanup path then failed with Windows `EPERM` while recursively deleting the
profile directory. Killing only the immediate child was insufficient when the
browser had created its own process tree.

Teardown now waits for natural child exit before forcing termination. On
Windows it uses `taskkill /PID <pid> /T /F` to terminate the whole tree, waits
again for the child exit, and retries temporary-directory removal up to forty
times. A clean rerun completed the same durable DAG, reload, resume, cancel, and
worker-management scenarios without a cleanup warning.

### Defect 90: The Authenticated Workspace Shell Still Dominated the Initial Bundle

The previous split delayed nine major product views, but `WorkspaceApp` was
still imported synchronously by the authentication shell. Every user paid for
the workspace implementation before the session and workspace were ready.

`WorkspaceApp` now uses `React.lazy` behind a `Suspense` boundary. The initial
entry fell from 314.30 kB to 259.15 kB before gzip, while the workspace became a
54.74 kB lazy chunk. The shared dependency chunk remained 168.98 kB rather
than being duplicated into each lazy surface.

### Defect 91: ESLint's Default `no-empty` Behavior Allowed Empty Catches

Enabling `no-empty` alone would not have enforced the stated rule because
ESLint permits empty catch blocks by default. The configuration now sets
`allowEmptyCatch: false` for both source scopes, making an empty handler fail
the mandatory verification command.

### Defect 92: OpenAPI Response Checks Sampled Only Core Operations

Core-route assertions could pass while a newer successful operation omitted a
media type or schema. The contract test now walks every successful response in
the document and requires schema-bearing content, except for an explicit `204`
response that declares no body.

### Defect 93: A Single-Document Relevance Test Could Prove Too Little

The semantic-search HTTP test previously queried only for the document it
expected to find. A permissive threshold could therefore pass without showing
that unrelated material was excluded. The test now inserts a billing document
as a distractor and requires an activation-concept query to return the research
document without returning billing.

## Why These Bugs Mattered

The most important defects were not syntax errors. They were boundary errors:

- validation disagreed with itself;
- UI labels overclaimed execution;
- graph input was not connected to execution;
- stale ownership could race resume;
- workspace scope leaked into claims;
- persistence silently narrowed public values;
- a stress report could contradict its own measurements;
- a harness bottleneck could be mistaken for application capacity;
- a performance cache could return a deleted path on Windows;
- team fan-out could exhaust the host before completing useful work;
- documentation described events that did not exist;
- a durable backend feature could remain invisible to the public HTTP or UI
  path;
- tests at a lower layer could create a false sense that the user path was
  covered;
- a combined test command could discover the wrong files and misreport the
  project state;
- a per-process counter could be mistaken for global admission control;
- a self-declared sandbox capability could be mistaken for attestation;
- a software signature could be mistaken for hardware-rooted trust;
- a present Docker CLI could be mistaken for a working container engine;
- account-level security events could be tested through the wrong tenancy
  scope, and a wrapper return value could break a valid recovery path;
- an event callback's receiver could silently prevent metric finalization;
- a response that emitted two terminal events could be counted twice;
- wrapped provider failures could be invisible to a shallow error check;
- expected cancellation could be mistaken for provider instability;
- observation could mutate the durable state being measured;
- slow-client backpressure could be hidden under a generic cancellation label;
- a browser harness bug could be mistaken for a product failure, and a test
  could encode a retry model that contradicted the durable contract;
- SQLite values could be treated as strings even though the database API
  returns a wider union;
- nullable workflow state could be mistaken for present data;
- external attachments could look typed while lacking a valid provider image
  URL;
- optional Promise and queue results could hide undefined branches;
- a counter could be exported under two spellings because naming normalization
  happened during rendering rather than ingestion;
- a browser test could pass its product assertions and still leak the isolated
  profile needed for repeatable cleanup.

Those failures show why an agent platform needs explicit contracts across
validation, persistence, process lifecycle, API, UI, and documentation.

## Test Lessons

Good tests answered questions such as:

- did four separate PIDs actually run?
- did a compromised child fail to gain a tool?
- did a stale lease token receive `409`?
- did cancel terminate and reap the active child?
- did resume preserve completed output?
- did a second workspace fail to inspect the workflow?
- did a cycle fail before persistence?
- did a slow SSE client get disconnected?
- did the parser survive split chunks?
- did a degraded run exit nonzero instead of being called a pass?
- did the load generator or provider become the limiting component?
- did process fan-out stop before available memory reached zero?
- were child workers and file watchers reaped after cancellation?
- did one SSE response produce exactly one terminal metric outcome?
- was a wrapped provider failure counted without turning cancellation into an
  outage signal?
- did taking an operational snapshot leave expired leases and other observed
  rows untouched?
- did a slow client remain distinguishable from an intentional cancellation?
- did the checked server boundary reject nullable SQLite values without
  weakening the compiler?
- did the production modules compile without excluding the difficult paths or
  adding `@ts-nocheck`?
- could one mandatory workflow fail when either test suite or the production
  build failed, instead of reporting only a successful type check?
- did the documentation link to the workflow that actually existed after the
  replacement?
- did counters supplied with and without `_total` produce one valid series?
- did the browser runner terminate the whole Edge process tree and release its
  temporary profile after the assertions passed?

Weak tests only checked that a component rendered or a function returned a
truthy object. Claims about architecture require tests that can fail when the
architecture is fake.

Next: [10-OPERATIONS-AND-TROUBLESHOOTING.md](10-OPERATIONS-AND-TROUBLESHOOTING.md).
