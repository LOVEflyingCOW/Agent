# DAG Frontend and Sandbox Verification

## Status

Verification date: 2026-12-18.

This page closes the gap between the durable-runtime implementation and the
public user path. It records three things that must be tested separately:

1. The HTTP API accepts a complete DAG and streams durable workflow events.
2. The frontend can request autonomous planning or send an explicit graph, then
   presents the resulting execution evidence.
3. The sandbox has lifecycle tests plus separately gated real-container tests
   that have now passed locally on Docker.

The distinction matters. A store-layer unit test proves persistence logic. It
does not prove that `POST /api/chat` routes the request through the durable
runtime or that a browser receives the corresponding SSE frames.

## HTTP DAG Chat

The public DAG request path is covered in the focused API integration suite
under [`server/`](../../server), primarily
`server/api-team-dag.test.mjs`.

### Streaming and persistence

The test named `DAG chat streams ordered workflow events and persists the
graph` performs a real HTTP request:

```text
POST /api/chat
  options.agentMode = "dag"
  options.taskGraph = { research -> synthesize }
```

It checks the following observable behavior:

- the response starts with DAG metadata that identifies
  `durable-parallel-dag` orchestration and `dynamic` topology;
- the `plan` frame contains the graph tasks and dependency;
- `agent` and `task` frames report node lifecycle;
- every `workflow_event` has a strictly increasing sequence;
- the last streamed workflow event matches the completed-run event sequence;
- the final assistant tokens are delivered;
- `GET /api/agent-workflows/:id` returns the persisted graph and task results;
- `GET /api/agent-workflows/:id/events` replays ordered history;
- `after=<cursor>` returns only later events.

This is the main HTTP-to-SSE-to-SQLite contract. It fails if graph routing,
event ordering, task persistence, or cursor replay is disconnected.

### Resume over HTTP

The test named `DAG resume HTTP replays after a cursor and completes a failed
workflow` covers:

- a first request that fails in the provider;
- persisted `failed` workflow and task state;
- rejection of a resume request carrying the wrong run identifier;
- a successful `POST /api/agent-workflows/:id/resume`;
- `workflow.resumed` and `workflow.completed` events in the resumed stream;
- incremental replay after the supplied cursor;
- preservation of completed work while the failed node is retried.

The guard test named `DAG resume HTTP rejects live leases, demo mode, and
viewers` covers live-lease ownership, demo-mode refusal, and viewer
authorization.

## Frontend DAG Path

The reusable five-node reviewable graph is defined in
[`src/task-graph.ts`](../../src/task-graph.ts):

```text
key: tandem-reviewable-delivery
nodes: scope, architecture, risk, review, synthesize
edges: scope -> architecture
       scope -> risk
       architecture -> review
       risk -> review
       review -> synthesize
maxConcurrency: 3
depth: 4
```

This graph is an explicit graph contract and frontend fixture. It is not
injected by the composer's DAG button. The user-visible flow is:

1. `Composer` exposes a DAG mode button.
2. `runOptionsForMode()` sends `agentMode: "dag"` without a fixed graph, which
   requests autonomous planning.
3. The server planner emits a strict 2-8 node graph. An unavailable, invalid,
   timed-out, or cancelled planner falls back to four deterministic nodes:
   researcher, coder, reviewer, and synthesizer.
4. `WorkspaceApp` sends those options in `POST /api/chat`. An API client may
   instead provide an explicit `taskGraph`, including the five-node graph above.
5. The SSE handler consumes `workflow_event`.
6. Task updates are merged with graph metadata.
7. `AgentPanel` shows topology, dependency levels, and concurrency.
8. `WorkspaceView` shows persisted workflow events and the DAG synthesizer.

### Frontend test coverage

The frontend suite is in [`src`](../../src) and runs under Vitest with jsdom.

| Test                                                                                   | What it proves                                                                                |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [`src/task-graph.test.ts`](../../src/task-graph.test.ts)                               | Graph key, five nodes, five edges, depth, concurrency, task merging, and bounded event replay |
| [`src/components/Composer.test.tsx`](../../src/components/Composer.test.tsx)           | DAG mode requests autonomous planning without injecting a fixed graph                        |
| [`src/components/AgentPanel.test.tsx`](../../src/components/AgentPanel.test.tsx)       | The panel renders topology, dependencies, depth, and concurrency                              |
| [`src/components/WorkspaceView.test.tsx`](../../src/components/WorkspaceView.test.tsx) | Persisted `workflow_event` records appear in the workspace                                    |

These are component and contract tests. They are complemented by the browser
E2E described below.

## Browser DAG Path

[`scripts/browser-e2e.mjs`](../../scripts/browser-e2e.mjs) builds the production
frontend, starts an isolated Express API and fake OpenAI-compatible provider,
and drives the resulting application in headless Microsoft Edge. The test:

- registers through the visible authentication form;
- selects DAG mode through the composer;
- submits `POST /api/chat` and consumes the live SSE workflow events;
- verifies four completed tasks, four roles, four distinct persisted PIDs, and
  strictly increasing event sequences for the current fallback topology;
- reloads the browser and recovers the same conversation, tasks, events, and
  execution evidence from SQLite;
- forces a synthesizer failure, calls the UI resume action, verifies
  `attemptCount === 2`, and confirms the execution idempotency slot is reused;
- cancels a delayed workflow, verifies provider requests return to zero, and
  confirms all captured specialist processes exit.

Run it with:

```powershell
npm.cmd run test:e2e
```

The detailed scenario, recorded run evidence, CDP design choice, and remaining
coverage boundaries are in [17-BROWSER-E2E.md](17-BROWSER-E2E.md).

## Sandbox Verification

[`server/sandbox.test.mjs`](../../server/sandbox.test.mjs) now covers more than
argument construction and the missing-runtime exit.

| Scenario             | Assertion                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| Successful execution | Serialized stdin reaches the child; stdout, stderr, exit code, and JSON normalization are correct |
| Non-zero exit        | Diagnostics are bounded and `rm --force` cleanup is attempted                                     |
| Cancellation         | The child receives `SIGTERM`; the result is an `AbortError`; the container is removed             |
| Unsafe options       | Network, privileged image, relative path, and empty command boundaries are rejected               |
| No runtime           | The worker fails closed and never reaches task `spawn`                                            |
| Real container       | A gated test runs a real container and checks stdout JSON                                         |

The mocked tests exercise lifecycle code, but they cannot prove the host's
container engine, kernel, bind mount, or network isolation.

### Real-container gate

The real test is skipped unless both the image and a working runtime are
available:

```powershell
docker pull node:24-slim
$env:TANDEM_SANDBOX_TEST_IMAGE = "node:24-slim"
$env:TANDEM_SANDBOX_RUNTIME = "docker"
npm.cmd run test:backend
```

`--pull=never` is used by the sandbox, so the image must exist locally before
the test starts.

On 2026-12-09, `docker version --format '{{json .Server}}'` returned `null` and
reported that the Docker Desktop Linux engine pipe was unavailable. Therefore:

- the mocked lifecycle tests passed;
- the real-container test was skipped;
- real-container execution is not claimed;
- Windows bind-mount behavior is not claimed.

The Docker backend was repaired later by enabling the WSL2 and Virtual Machine
Platform features and restoring `hypervisorlaunchtype auto`. On 2026-12-16,
Docker Engine 29.3.1 and `node:24-slim` passed the real lifecycle test, and
`tandem-specialist:local` passed the real specialist container test. The
focused suite then reported 13 passed, 0 failed, and 0 skipped. Later reruns on
2026-12-18 used Docker Engine 29.3.1 and rootless Podman 5.8.10/5.8.11 with
`node:24-slim` and `tandem-specialist:local`; each runtime passed 11 sandbox
tests and 5 specialist tests. This verifies the tested Windows Docker Desktop
bind mount and the local rootless Podman configuration; it does not claim every
host path mapping or hosted Podman execution.

## Commands and Results

The complete suite is split so that Node's test runner does not discover
Vitest TypeScript files:

```text
npm.cmd test
npm.cmd run test:backend
npm.cmd run test:web
```

The recorded result after the original DAG/frontend iteration was:

```text
Backend:  92 discovered, 91 passed, 0 failed, 1 skipped
Frontend: 4 files passed, 15 tests passed, 0 failed
Build:    1,850 modules transformed, production build passed
Browser:  DAG success, reload, resume, and cancellation passed
```

After the P1 worker-management, browser, metrics, and server-contract pass, the
current aggregate snapshot became:

```text
Backend:  172 discovered, 163 passed, 0 failed, 9 environment-gated tests skipped
Frontend: 5 files passed, 26 tests passed, 0 failed
Build:    1,852 modules transformed, 32 chunks, production build passed
Vite:     no large-chunk warning
Entry JS: 259.15 kB (81.22 kB gzip)
Shared JS: 168.98 kB (51.44 kB gzip)
Server:   typecheck:server and aggregate typecheck passed
Browser:  DAG success, reload persistence through the hydration gate and
          `pagehide` snapshot write, resume, cancellation, provider cleanup,
          worker management, worker reaping, and clean EPERM-free teardown
          passed
```

The nine default skips remain environment gates. PostgreSQL, Docker-backed
sandbox, and specialist tests were run separately and passed.

The current production build emits nine lazy-loaded product surfaces across 32
chunks and reports no Vite large-chunk warning. The largest main JavaScript
chunks are 259.15 kB and 168.98 kB.

## Remaining Boundaries

1. Repeat the container suite on Podman and additional Docker Desktop storage
   drivers.
2. Add hosted optional-job evidence for browser and container execution.
3. Add dashboards and alert rules for the exported queue, worker, retry,
   lease-expiry, SSE, and sandbox metrics.
4. Test a real remote model provider from a worker environment.

The existence of a `taskGraph` in the browser, an SSE event contract, and a
container command builder is not enough by itself. The tests above are the
evidence boundary for this iteration.
