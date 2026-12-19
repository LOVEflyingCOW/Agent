# Browser-Level DAG E2E Verification

## Status

Verification date: 2026-12-18.

Production-hardening item 5 is complete within the boundary recorded below.
The test drives the production frontend in a real Microsoft Edge browser,
through the real Express HTTP server and SSE endpoints, while the durable DAG
executor forks real Node specialist processes.

The executable entry point is:

```powershell
npm.cmd run test:e2e
```

The npm script builds the production frontend first, then runs
[`scripts/browser-e2e.mjs`](../../scripts/browser-e2e.mjs).

## What This Test Proves

The test covers the user-visible path that lower-level tests cannot prove by
themselves:

1. A new account can register through the browser UI.
2. The authenticated workspace and composer become usable.
3. The user can select DAG mode and submit a prompt through the composer.
4. `POST /api/chat` receives the selected mode and executes the durable graph.
5. `workflow_event` frames reach the browser and update the visible workflow.
6. Four real specialist child processes run and persist four distinct PIDs.
7. Durable tasks and ordered events survive a full page reload after the
   workspace hydration boundary and synchronous page-leave persistence run.
8. A failed synthesizer can be resumed from the UI.
9. Retry increments the task attempt while reusing the execution slot.
10. Cancellation stops an active workflow, releases provider work, settles
    execution rows, and reaps child processes.

The test does not merely compare prompt strings. It checks persisted database
records, SSE-rendered state, process identifiers, workflow lifecycle events,
and operating-system process exit.

## Test Architecture

```text
npm.cmd run test:e2e
  |
  +-- npm.cmd run build
  |     +-- TypeScript project build
  |     +-- Vite production bundle
  |
  +-- scripts/browser-e2e.mjs
        |
        +-- isolated temporary data directory
        +-- Express API on a free localhost port
        +-- OpenAI-compatible fake provider on a free localhost port
        +-- Microsoft Edge headless with an isolated profile
        +-- Chrome DevTools Protocol over a local WebSocket
```

The API serves the production build. This is important because the test
exercises the shell users receive after a build, not a mocked React tree or a
test-only server.

The browser automation helper is
[`scripts/lib/browser-cdp.mjs`](../../scripts/lib/browser-cdp.mjs). It already
supported the project's visual QA workflow, so the E2E check reuses the same
direct CDP boundary instead of adding a second browser-control stack.

## Isolated Runtime

The E2E runner reserves local ports and creates temporary directories for both
the Edge profile and the SQLite data. It starts the application with:

```text
PORT=<free port>
HOST=127.0.0.1
TANDEM_DATA_DIR=<temporary directory>
TANDEM_MODEL_PROVIDER=compatible
TANDEM_MODEL_BASE_URL=http://127.0.0.1:<provider port>/v1
TANDEM_MODEL=browser-e2e-model
TANDEM_RATE_LIMIT_DISABLED=1
TANDEM_TASK_GRAPH_MAX_ATTEMPTS=1
```

The temporary database prevents the test from reading or changing the normal
developer workspace. A unique account and workspace are created on every run.
The final cleanup closes Edge, the API process, the fake provider, held
provider responses, and both temporary directories.

## Fake Provider Modes

The local provider implements the same OpenAI-compatible boundary used by the
application. It identifies the specialist role from the system prompt and has
three modes:

| Mode      | Behavior                                                                   |
| --------- | -------------------------------------------------------------------------- |
| `success` | Specialists return structured text; the synthesizer streams two SSE deltas |
| `failure` | The synthesizer returns HTTP `503`; other specialists succeed              |
| `delayed` | The provider records an active request and holds the response open         |

The state endpoint exposes the request count, active request count, and role
counts so assertions can distinguish normal cancellation from a still-running
provider request.

## Scenario 1: Durable DAG Completion and Reload

The browser registers a new account, waits for the authenticated workspace,
selects `DAG`, enters a prompt, and sends it through the visible composer.

The runner then waits for:

- the exact assistant answer `Browser E2E synthesis complete.`;
- a new completed workflow;
- four completed durable tasks;
- four completed specialist executions;
- the role order `researcher, coder, reviewer, synthesizer`;
- four distinct positive process IDs;
- strictly increasing durable event sequence numbers;
- the workflow event panel and process runtime panel in the UI.

The persisted graph is checked for the current four-node, three-edge
`autonomous-fallback` topology. The assistant activity panel is opened through
the UI, and the rendered PIDs must match the persisted execution rows.

After a full page reload, the test selects the workflow conversation from the
sidebar and verifies that the answer, four tasks, ordered events, executions,
and rendered PIDs are still present. This proves more than an in-memory SSE
render: the user can recover the completed process evidence from durable state.

## Scenario 2: Failure, Durable Resume, and Idempotent Execution Reuse

The provider is switched to `failure`, and the browser starts a second DAG.
Only the synthesizer fails. The test requires:

- one failed synthesizer task;
- the browser-visible assistant state `failed`;
- a failed synthesizer execution with a persisted PID;
- a visible `Resume` action.

The provider is switched back to `success`, and the test clicks the resume
button in the browser. The resumed workflow must:

- complete with the exact expected answer;
- record synthesizer `attemptCount === 2`;
- keep one execution row rather than creating a duplicate retry row;
- reuse the failed execution ID;
- retain `task.failed`, `workflow.resumed`, and `workflow.completed` events;
- leave all failed and resumed worker PIDs exited.

The execution-row assertion captures the retry contract: an attempt changes,
but the `(run, sequence)` execution slot remains the durable idempotency key.

## Scenario 3: Cancellation and Resource Reaping

The provider is switched to `delayed`, and the browser starts a third DAG.
While a specialist is active, the test waits for:

- a running workflow;
- at least one positive running specialist PID;
- at least one active fake-provider request.

The user then clicks the visible `Stop` button. The test requires the workflow
to become `cancelled`, the assistant to render its cancelled state, provider
active requests to return to zero, and all captured specialist processes to
exit. The persisted run must also contain no execution row left in `running`.

This is the important cancellation proof: the HTTP request, provider socket,
durable state, and child operating-system process all agree on terminal
cleanup.

## Scenario 4: Worker Management UI

Before the DAG scenarios, the runner registers a worker with `coder` and
`reviewer` capabilities and deliberately leaves attestation missing. It opens
the owner-only Workers surface in the browser and verifies that the worker card
shows:

- current health and role capabilities;
- missing attestation without pretending the worker is trusted;
- a signing-key state and the available disable action.

The browser then opens the confirmation dialog, disables the worker through the
UI, and confirms that the inventory becomes empty. The test proves more than an
API mutation: the owner can inspect the trust state and complete the disable flow
through the production frontend.

## Recorded Run Evidence

The successful run on 2026-12-18 used:

```text
Browser: Microsoft Edge
Workspace:            ws-6b4c00fbbf3a41218c122913b063f3d4
Successful workflow:  7e066d8a-f1ec-41bb-b50c-bd487d98cdf1
Successful run:       93fcb320-9bb2-450b-afc0-e5310714157d
Successful PIDs:      260348, 260476, 260536, 241652
Persisted tasks:      4
Persisted events:     10
Persisted executions: 4
Reloaded PIDs:        260348, 260476, 260536, 241652

Resume workflow:      67d9de31-9637-41b2-801a-9170b1dc598e
Failed synthesizer:   260884
Synthesizer attempts: 2

Cancellation workflow: 4071b628-e570-4c76-bedc-c212cc86338f
Cancelled PID:          260236
Provider active requests after cancellation: 0

Provider requests: 10
Provider roles: researcher=3, coder=2, reviewer=2, synthesizer=3
```

The IDs and PIDs are run-specific evidence, not stable product constants.
Repeated runs create new values.

## Why Edge CDP Instead of the Alternatives

| Alternative                | Why it was not chosen for this iteration                                                                                                                      | Remaining value                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Playwright                 | Adds a large dependency, separate browser lifecycle, and browser downloads when the repository already has a working CDP helper                               | Strong candidate for a future cross-browser CI matrix |
| Selenium WebDriver         | Adds a driver protocol and service layer without improving the assertions this test needs                                                                     | Useful if an organization standardizes on WebDriver   |
| Vitest with jsdom          | Fast and useful for component contracts, but it is not a browser and cannot prove SSE-to-UI behavior, navigation reload, or process rendering                 | Keep component tests for close-to-the-code feedback   |
| API-only integration tests | Prove HTTP, SSE framing, and SQLite behavior but cannot prove that the visible composer sends DAG mode correctly                                              | Already retained in the `server/api-*.test.mjs` suites |
| Manual browser test        | Can inspect the experience but is not repeatable or suitable for regression evidence                                                                          | Useful for exploratory testing                        |
| Microsoft Edge CDP         | Uses the real installed browser, reuses existing project code, needs no new npm dependency, and can inspect durable state through an authenticated page fetch | Chosen for this Windows-first production shell        |

Direct CDP is a defensible MVP production-test choice because it tests the
actual browser boundary without pretending to be a cross-browser test grid.
Playwright can replace it later when continuous integration needs Firefox or
Safari coverage, trace artifacts, and automatic retries.

## Bugs Exposed While Building the Test

The browser test found defects that the unit suites could not see.

Detailed entries are in [09-BUG-HISTORY.md](09-BUG-HISTORY.md).

### CDP text-click helper interpolated the wrong root

The helper compared a stringified root expression to the identifier
`document`, creating a condition equivalent to `document === "document"`.
The fallback path was therefore never taken. The selector is now JSON encoded
before evaluation.

### Registration selector was too broad

The initial account-creation click did not reliably select the registration
mode control. The test now targets the mode switch's last button and waits for
the three-field registration form before entering data.

### Authentication and workspace fetches raced

Fetching workspace state immediately after submit could run before the session
and initial workspace became usable. The runner now waits for the visible
workspace shell before reading the workspace ID.

### DAG mode could be clicked before it was interactive

The composer rendered the control before its state was ready. The test now
waits for a non-disabled run-mode control and verifies `aria-pressed` after the
click.

### Reload selected the seeded conversation

The workspace response is shaped as
`{ id, name, state: { conversations, ... } }`. The first helper incorrectly
read `body.conversations`, so it never found the workflow conversation. It now
reads `body.state.conversations` before clicking the matching sidebar item.

### The first retry assertion modeled the wrong contract

The E2E initially expected a sixth execution row. Durable retries correctly
reuse the existing `(run, sequence)` execution row and increment
`attemptCount`. The test was corrected to assert the real idempotent execution
contract rather than weakening it.

### Workspace hydration and page-leave persistence raced

Cached conversations could render before server hydration completed. Because
local and server writes were debounced independently, a reload could observe
the previous server revision even though the browser had rendered newer
workflow state. The fix gates workspace content behind `workspaceReady` and
persists the latest in-memory snapshot synchronously on `pagehide`. The reload
assertions now prove that the completed DAG conversation, tasks, events,
executions, and PIDs are recovered from durable state.

### Edge retained the temporary profile during teardown

The functional run passed, but Windows cleanup could fail with `EPERM` when an
Edge descendant still held the isolated profile. Teardown now waits for normal
exit, terminates the full Windows process tree when necessary, waits again for
the child, and retries directory removal up to forty times. The rerun completed
without a cleanup warning.

## Commands and Results

The browser test command includes the production build:

```powershell
npm.cmd run test:e2e
```

Recorded result:

```text
status: passed
browser: C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe
workspace: ws-6b4c00fbbf3a41218c122913b063f3d4
successful DAG: 4 tasks, 4 roles, 4 distinct persisted PIDs, 10 ordered events
reload: answer, tasks, events, executions, and PIDs retained
resume: synthesizer attemptCount 2, execution id reused
cancellation: workflow cancelled, provider active requests 0, PID reaped
worker management: capability and trust state inspected, worker disabled
cleanup: no temporary-profile EPERM warning
```

The surrounding regression evidence at the same checkpoint is:

```text
Backend:  172 discovered, 163 passed, 0 failed, 9 environment-gated tests skipped
Frontend: 5 files passed, 26 tests passed, 0 failed
Build:    1,852 modules transformed, 32 chunks, production build passed
Vite:     no large-chunk warning
Entry JS: 259.15 kB (81.22 kB gzip)
Shared JS: 168.98 kB (51.44 kB gzip)
Server:   typecheck:server and aggregate typecheck passed
Audit:    0 production vulnerabilities
```

The default backend run keeps nine environment-gated tests skipped. The real
sandbox and specialist container suites were run separately with Docker and
rootless Podman enabled; each runtime passed 11 sandbox tests and 5 specialist
tests on 2026-12-18.

## Files Added or Changed

```text
scripts/browser-e2e.mjs
scripts/lib/browser-cdp.mjs
package.json
src/components/WorkspaceApp.tsx
src/storage.ts
PROJECT_DOCUMENTATION/production-runtime-upgrade/17-BROWSER-E2E.md
```

Related stale-claim updates were made in the project documentation index,
production hardening ledger, architecture verification page, and bug history.

## Remaining Coverage Boundaries

This test closes the browser-to-DAG-to-process path. It does not close every
production-testing concern.

1. Only Microsoft Edge on Windows is exercised. Firefox, Safari, and mobile
   browsers are not covered.
2. The provider is a local deterministic OpenAI-compatible fake, not a live
   external model service. Provider contract tests and live manual checks
   remain separate.
3. Local specialist processes are real OS processes. The separate Docker-backed
   sandbox and specialist suites pass locally, but they are not part of the
   default browser command or hosted browser job.
4. The test does not inject packet loss, DNS failure, slow networks, or
   provider rate limits.
5. The test runs once per command. A manually dispatched Windows CI job is now
   configured, but hosted execution and a broader retry/flake policy have not
   been observed.
6. The test does not replace focused unit, API, stress, accessibility, or
   visual-regression tests. It proves the integration seam between them.
7. There is no evidence artifact upload yet. The process output is currently
   the durable record.

These boundaries are intentional. A browser test is valuable because it can
fail when the assembled user path is broken, not because it proves every
deployment property at once.

## How to Study This Test

1. Run `npm.cmd run test:e2e` once and read the JSON result.
2. Read the top-level setup in `scripts/browser-e2e.mjs`.
3. Follow `registerThroughUi()` and `waitForAuthenticatedWorkspace()`.
4. Follow `runSuccessfulDag()` through the browser, HTTP, SQLite, and worker
   lifecycle.
5. Read `runFailedDag()` and compare its assertions with the resume section.
6. Follow `waitForRunningPids()` through cancellation and reaping.
7. Read `assertWorkflowShape()` to see which claims are considered evidence.
8. Compare the browser test with the API integration tests in
   `server/api-team-dag.test.mjs` and `server/api-worker-process.test.mjs`.
9. Explain which parts are production code, which are test infrastructure, and
   which boundaries remain mocked.

The ownership question is not "did a browser click a button?" It is "can I
explain why this assertion would fail if the durable user path were fake?"

Next: [15-PRODUCTION-HARDENING-BACKLOG.md](15-PRODUCTION-HARDENING-BACKLOG.md).
