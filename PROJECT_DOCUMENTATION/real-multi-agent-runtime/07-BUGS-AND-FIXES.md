# Bugs And Fixes

## How To Read This Document

> **Historical documentation notice, 2026-12-08:** This is the engineering
> history for the earlier fixed specialist runtime and its surrounding product
> path. Current durable-runtime defects are documented in
> [../production-runtime-upgrade/09-BUG-HISTORY.md](../production-runtime-upgrade/09-BUG-HISTORY.md).

This page records failures that were actually encountered, why they happened,
what changed, and how the result was checked during that earlier stage.

The older chronological log is still preserved in
[`../IMPLEMENTATION_LOG.md`](../IMPLEMENTATION_LOG.md). It contains the larger
B01-B69 defect register. This document focuses on the defects that shaped the
real multi-agent transition and includes additional context that is useful
when explaining the project.

## Defect 1: Prompt Personas Were Presented As Agents

### Symptom

The interface could show a team of agents, but one model loop performed all
the roles. The labels were role prompts rather than separate execution
entities.

### Cause

The original MVP modeled division of labor as conversational instructions. It
had no process boundary, separate PID, bounded handoff contract, or independent
execution record.

### Fix

The live team path now forks a fresh child for each of:

```text
Researcher -> Coder -> Reviewer -> Synthesizer
```

Each child has its own model/tool loop and exits before the next child starts.
The parent persists each execution and handoff. The test asserts four distinct
PIDs and three ordered handoffs.

### Why It Matters

Changing labels without changing execution would make the product claim
misleading. The fixed process graph makes the claim testable.

## Defect 2: IPC Responses Had No Reliable Correlation

### Symptom

During the transition to a parent-child bridge, a response could be applied to
the wrong pending request when more than one request was outstanding or when a
late response arrived.

### Cause

An early protocol relied on message order or a shared "current request" idea.
That is fragile under cancellation, provider latency, and child teardown.

### Fix

Every `model_request` and `tool_request` now gets a UUID. The child keeps
separate pending maps for model and tool promises. The parent keeps separate
maps for active provider controllers and pending tool calls.

Duplicate or malformed request IDs are rejected. Unknown late responses cannot
resolve a different request.

### Proof

The IPC loop is exercised by all four role integrations, the denial test, the
crash test, and the cancellation test.

## Defect 3: Child-Side Tool Definitions Leaked Capability

### Symptom

An isolated worker could receive enough tool metadata or implementation
knowledge to make a request outside its assigned role.

### Cause

The first design treated the child's allowed-tool list as the authority. A
compromised or faulty child could alter that local list.

### Fix

The parent performs an independent role check on every `tool_request`.
Children receive names, not executable schemas or repository objects. The
parent supplies provider tool schemas only when it proxies a model call.

The test `a compromised reviewer cannot escape parent tool authority` makes
the Reviewer child locally believe it can call `repository_propose`. The
parent records `denied` and returns no proposal.

## Defect 4: Environment Filtering Used A Denylist

### Symptom

A new secret or private endpoint could be inherited by a child because nobody
remembered to add it to the forbidden list.

### Cause

The initial child environment was built by copying the parent environment and
removing known sensitive names.

### Fix

`workerEnvironment()` now constructs a new environment from an explicit
lowercase-key allowlist. Tests assert that these values do not cross:

```text
OPENAI_API_KEY
TANDEM_MODEL_API_KEY
TANDEM_MODEL_BASE_URL
GITHUB_TOKEN
AWS_SECRET_ACCESS_KEY
DATABASE_URL
```

This is an allowlist, so a new secret is excluded by default.

## Defect 5: A Child Crash Could Leave A Run Hung

### Symptom

If a specialist exited unexpectedly, the parent could continue waiting for a
result that would never arrive.

### Cause

The parent initially modeled child execution as a promise that only settled on
an explicit `result` message.

### Fix

The worker handle now settles both readiness and run state on:

- Child exit.
- Child `error`.
- Readiness timeout.
- Specialist timeout.
- Malformed IPC.
- Explicit error message.

The integration test forces the Coder process to exit with code 17 and verifies
that the run becomes failed without hanging.

## Defect 6: Windows Child Teardown Returned `EPERM`

### Symptom

Normal completion or cancellation on Windows could produce a permissions-style
error while a child was being closed or disconnected.

### Cause

The parent combined process exit, IPC disconnect, and kill operations without a
fully idempotent close path. Windows can report teardown errors when the
channel or process is already gone.

### Fix

Worker cleanup now:

- Uses a cached close promise so repeated calls do not start competing
  teardown paths.
- Settles pending promises before waiting.
- Sends `abort` only when the child is connected.
- Treats a closed channel as an expected race.
- Waits briefly for exit, then kills if necessary.
- Reaps the process and removes it from the registry.

A failed cleanup is treated as cleanup work where appropriate, while unexpected
exit still fails the run.

## Defect 7: API Close Was Not Idempotent

### Symptom

Shutdown and tests could call `close()` more than once, producing cascading
errors or repeated child cleanup.

### Cause

The cleanup contract assumed exactly one caller.

### Fix

The API and worker close paths cache their close promise and tolerate repeated
shutdown calls. Tests and normal server shutdown can now converge on the same
terminal cleanup behavior.

## Defect 8: A Worker Could Outlive Its Controller

### Symptom

A disconnected or aborted request could leave a child waiting on a model or
tool response after the parent had stopped caring about it.

### Fix

The run signal is propagated into the worker. Cancellation sends `abort`,
rejects pending maps in the child, aborts the parent's provider controllers,
and adds a forced kill fallback. The child also exits on IPC disconnect.

The cancellation integration verifies that the active worker is terminated
and the persisted execution is `cancelled`.

## Defect 9: Startup Left Interrupted Records As Running

### Symptom

After a process restart, the UI could show a run or tool as active even though
the process that owned it no longer existed.

### Cause

There was no reconciliation step for records that survived in SQLite.

### Fix

Startup reconciliation runs in a transaction:

- Agent runs become `cancelled`.
- Specialist executions become `failed`.
- Unfinished tool traces become `failed`.
- Workflow runs and steps become `cancelled`.

The recovery test verifies the terminal timestamps and restart explanation.

## Defect 10: UI Still Showed Stale Agent Names

### Symptom

The execution graph could display old labels that no longer matched the live
roles: Researcher, Coder, Reviewer, and Synthesizer.

### Cause

Static frontend seed data and older agent definitions survived the runtime
change.

### Fix

The agents view now filters to the live runtime roles and renders the
execution contract for each one. The visual QA rejects the old names if they
reappear.

## Defect 11: Per-Role Models Were Backend-Only

### Symptom

The parent routed the correct model to each specialist, but the UI could show
only the base model or no route at all.

### Cause

The `meta` event and execution graph did not carry the resolved
`specialistModels` map into the presentation layer.

### Fix

The orchestrator emits `specialistModels`, the browser stores the route with
the conversation, and the Agents view renders the model per role. The visual
QA checks `research-model`, `coding-model`, `review-model`, and
`synthesis-model`.

## Defect 12: Execution Graph And Composer Could Overlap

### Symptom

At narrow widths, the process graph, message trace, or composer could overlap
or cause horizontal overflow.

### Cause

The added runtime panels used fixed desktop assumptions without a stable
mobile containment rule.

### Fix

The layout was constrained and checked at `1440x1000` and `390x844`. Visual QA
asserts:

- No document horizontal overflow.
- No composer overlap.
- The execution graph remains contained.
- The trace panel remains inside the viewport.

## Defect 13: Visual QA Fixture Missed Role-Model Metadata

### Symptom

The browser test claimed to verify per-role model routing, but its fixture
shape did not include the same `specialistModels` metadata as the real API.

### Cause

The test fixture evolved separately from the runtime event shape.

### Fix

The fixture now mirrors `meta.specialistModels`. The browser assertion tests
the same fields the real client consumes.

This is a useful example of a test defect: a passing UI check is not meaningful
if its fixture cannot expose the behavior being claimed.

## Defect 14: WSL Was Unavailable

### Symptom

Several commands started the WSL wrapper and failed because WSL2/Hyper-V was not
installed. The output was not a project failure.

### Fix

All project operations were moved to native Windows PowerShell. Commands in
this documentation use `npm.cmd`, Windows paths, and PowerShell environment
syntax.

The project itself has no WSL requirement. The development environment does
require Node 24 and a working SQLite runtime through `node:sqlite`.

## Defect 15: PowerShell Quoting Caused A Parser Failure

### Symptom

A complex escaped `rg` expression produced a PowerShell
`MissingEndParenthesisInExpression` error.

### Cause

The expression mixed shell quoting with PowerShell's parser rules.

### Fix

Keep search commands simple, use single quotes where possible, and split
complex searches into smaller commands. This is a tooling lesson rather than a
source-code defect.

## Defect 16: Vite Bundle Size Warning

### Symptom

The production build succeeds but Vite reports a JavaScript chunk over the
500 KiB advisory threshold.

### Cause

The app ships React, Markdown rendering, icons, and the full workspace shell in
one main chunk.

### Current Status

Open optimization item. It does not fail the build or compromise correctness.
The next useful step would be route-level lazy loading, especially for the
execution graph and Markdown-heavy history, but that is outside the current
runtime hardening scope.

## Defect 17: Provider Calls Could Wait Forever

### Symptom

An unavailable endpoint could leave a live request pending indefinitely.

### Fix

The provider path now has a configurable deadline combined with the run abort
signal. The error message is correlated with the request and specialist where
possible.

## Defect 18: Client Disconnect Did Not Stop Work

### Symptom

Closing the browser request could leave server-side agent or workflow work
running.

### Fix

The HTTP response close event aborts the request controller. The multi-agent
orchestrator combines that signal with worker cancellation and provider
aborts.

## Defect 19: SSE Could Write After The Response Ended

### Symptom

Late events could cause avoidable write errors after a client disconnected or a
run completed.

### Fix

The guarded send path checks `destroyed` and `writableEnded`. The frontend also
uses generation ownership so late callbacks cannot overwrite a newer active
view.

## Defect 20: Proposal Audit Query Exceeded The API Limit

### Symptom

The Code Drawer requested 200 audit events while the server capped list
requests at 100, producing a 400 response and hiding lifecycle evidence.

### Fix

The request was aligned to the server contract and the browser QA now checks
linked proposal audit events.

## Defect 21: Dialog Focus Could Be Observed Before It Happened

### Symptom

A focus assertion could inspect a dialog before the scheduled autofocus
target had actually received focus.

### Fix

The dialog effect was changed to a layout-time focus path so the initial focus
is established synchronously before paint. This eliminated the browser race
without weakening focus restoration or Escape behavior.

## Defect 22: The Test Suite Was Easier To Fool Than The Runtime

### Symptom

Some browser checks proved that a panel existed but not that it used the real
API contract or remained stable under mobile layout.

### Fix

The visual QA was expanded to test the process graph shape, specialist names,
PID and model labels, handoff count, composer containment, viewport width, and
keyboard behavior.

### Lesson

An integration test should verify the claim, not merely the presence of a
component. This is especially important for a project making an architectural
claim such as "real multi-agent execution."

## Defect 23: Repository Traversal Blocked The Event Loop

### Symptom

Recursive repository enumeration used synchronous filesystem work. Under
concurrent requests it delayed unrelated HTTP and SSE work, so a repository
scan could make chat progress appear to freeze.

### Fix

The traversal now uses `fs.promises.stat`, `readdir`, and `lstat` with bounded
depth, bounded entry count, and the existing protected-path rules.

### Lesson

Asynchronous I/O does not make CPU-heavy JavaScript parallel, but it does let
the event loop service other requests while filesystem work is outstanding.

## Defect 24: Concurrent Tree Requests Repeated Work And Could Race A Cache Invalidation

### Symptom

Multiple callers could start the same recursive scan. A proposal apply during
an active walk could also publish a result assembled from an older directory
state.

### Fix

Tree builds share `treeInFlight`. Directory entries are cached by absolute path
and `mtimeMs`. A generation counter invalidates an active build, and the cache
is pruned to 5,000 least-recently-used directories.

### Lesson

Coalescing and invalidation are separate concerns. A cache without an
in-flight contract creates duplicate work; a cache without generation checks
can return a coherent response made from incoherent snapshots.

## Defect 25: SSE Events Could Be Written As Partial Frames

### Symptom

Separate writes for the event name, data, and trailing blank line could leave a
partial frame after a disconnect or a failed write.

### Fix

`writeSseEvent` builds one complete framed string and checks response lifecycle
state before writing it.

### Lesson

SSE is a wire protocol, not a sequence of convenient log lines. Framing belongs
in one owned helper.

## Defect 26: A Slow Client Could Grow Server-Side Output Without A Bound

### Symptom

When a client stopped reading, Node retained queued response bytes while the
producer continued emitting model deltas.

### Fix

The response is checked against `writableLength` before and after a write. A
response above `TANDEM_SSE_MAX_BUFFERED_BYTES` is destroyed with
`SSE_BUFFER_OVERFLOW`, which enters the normal disconnect and cancellation
path.

### Lesson

Backpressure is a correctness feature. Unbounded buffering turns a slow client
into a server memory risk.

## Defect 27: Provider Streaming Was Assumed To Align With Network Chunks

### Symptom

An SSE line, UTF-8 character, tool-call delta, or `[DONE]` marker could arrive
split across response chunks. A naive per-chunk parser produced corrupted text
or missed completions.

### Fix

The parser uses a streaming `TextDecoder`, a retained line buffer, multiline
data handling, CRLF/LF support, `[DONE]` handling, usage parsing, and tool-call
delta merging.

### Lesson

Network chunk boundaries are not semantic boundaries. The parser must be
incremental and preserve incomplete state between reads.

## Defect 28: The Final Answer Waited For A Complete Synthesis Response

### Symptom

The Synthesizer returned one complete answer and the parent split it into
events. The UI looked streamed, but the first final token could not arrive
until the provider had finished the whole response.

### Fix

Only the Synthesizer requests `stream: true`. Parsed deltas are forwarded
immediately through `onToken`; a bounded 18-character chunking fallback remains
for providers that return a complete response.

### Lesson

Chunking a completed answer is not token streaming. The transport, provider
parser, orchestrator callback, and SSE writer all have to preserve the same
incremental contract.

## Defect 29: Cancellation Needed Bounded Graceful Teardown

### Symptom

Terminating a child immediately could skip normal shutdown work, while waiting
indefinitely could leave the request and worker registry active.

### Fix

The orchestrator sends `shutdown`, waits up to 500 ms, then sends `cancel` and
escalates only if necessary. The run remains `cancelled` and the worker exit is
observed before cleanup completes.

### Lesson

Cancellation is a lifecycle, not a single kill call. The process must be
reaped, the request must reach a terminal state, and the user-visible status
must match the persisted status.

## Authorship And Source Provenance

The implementation is original integration work for this project. It uses
standard dependencies (`express`, `react`, `vite`, `zod`, and related
packages), Node's documented `child_process`, IPC, HTTP, and SQLite APIs, and
public provider APIs. The attached PDF was used as reference material for
project structure and learning, not as executable instructions.

Some code and documentation were produced with AI assistance during the build.
That is not the same as copying an entire project from GitHub or a website.
The repository contains project-specific role definitions, parent/child
contracts, persistence methods, API routes, tests, and user-interface changes.

When reviewing authorship, distinguish:

- Framework/runtime code installed as dependencies.
- Standard API usage described by public documentation.
- Project-specific code written or assembled for Tandem.
- Historical documentation that intentionally records the build process.

The project is not a wholesale copy of a third-party agent platform. It is
also not a claim that every line was typed without references. The honest
interview answer is that you used documentation, an example book, frameworks,
and AI help to build and verify an original integration, and you can now
explain and modify the result.

## Open Risks

The following are still open boundaries, not hidden successes:

- No distributed durable queue or lease.
- No automatic retry or provider fallback.
- No resumable SSE stream.
- No checkpoint and resume after a server crash.
- No per-worker memory or CPU quota.
- No OS/container sandbox for arbitrary generated code.
- Provider streaming depends on an OpenAI-compatible delta endpoint; a complete
  response still uses bounded fallback chunking.
- A single Node API event loop still owns the parent, rate limits, SQLite, and
  active-run registry. Clustering is deferred until those are shared safely.
- One fixed sequential DAG rather than a dynamic planner at that stage.
- Vite bundle-size warning.

Next: [08-VERIFICATION.md](08-VERIFICATION.md).
