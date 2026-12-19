# Verification

> **Historical documentation notice, 2026-12-08:** This page preserves the
> verification evidence for the earlier sequential process-isolated runtime.
> The current runtime verification snapshot is in
> [../production-runtime-upgrade/00-BUILD-LOG.md](../production-runtime-upgrade/00-BUILD-LOG.md),
> with operational details in
> [../production-runtime-upgrade/10-OPERATIONS-AND-TROUBLESHOOTING.md](../production-runtime-upgrade/10-OPERATIONS-AND-TROUBLESHOOTING.md).
> The `35/35` result, schema version `4`, sequential-only execution, and
> statements that queues, leases, replay, resume, or a sandbox were absent are
> historical. The latest aggregate P2 verification discovered 172 backend
> tests: 163 passed and 9 gated tests were skipped. The frontend suite passed
> 26 tests in 5 files. The current local SQLite schema is `11` and the
> distributed PostgreSQL schema is `5`. Runtime metric
> semantics are documented in
> [../production-runtime-upgrade/16-METRICS-CONTRACT.md](../production-runtime-upgrade/16-METRICS-CONTRACT.md),
> and browser DAG evidence is in
> [../production-runtime-upgrade/17-BROWSER-E2E.md](../production-runtime-upgrade/17-BROWSER-E2E.md).

## Verification Goal

The goal is not to prove that a UI contains cards named like agents. The goal is
to prove that:

1. Four operating-system processes execute in sequence.
2. Each process receives a bounded role contract.
3. Work is handed off explicitly and persisted.
4. The parent, not the child, owns provider and repository authority.
5. A crash, denial, and cancellation terminate honestly.
6. The production frontend and mobile layout expose the real execution graph.

## Environment Used

```text
OS: Windows
Shell: PowerShell
Node: v24.18.0
Database: Node built-in node:sqlite
App URL: http://127.0.0.1:8787
```

WSL is not required and was not used successfully on this host. Use
`npm.cmd`, not the bare `npm` command.

## Commands

Run from the project root:

```powershell
node --version
node --check scripts\visual-qa.mjs
node --check scripts\stress-api.mjs
npm.cmd test
npm.cmd run build
npm.cmd run bench:quick
npm.cmd run bench:sse:quick
npm.cmd audit --audit-level=moderate
```

The optional full capacity sweeps are:

```powershell
npm.cmd run bench
npm.cmd run stress
```

For browser QA, start the production server first:

```powershell
npm.cmd start
```

In a second PowerShell window:

```powershell
$env:TANDEM_APP_URL = "http://127.0.0.1:8787"
npm.cmd run qa:visual
Remove-Item Env:TANDEM_APP_URL
```

The QA script also supports an explicit Edge executable through `EDGE_PATH`.

## Automated Test Evidence

The recorded `npm.cmd test` result for this historical runtime was:

```text
tests 35
pass 35
fail 0
```

The relevant tests cover the following claims.

### Process-Isolated Specialists

The process-isolated specialist integration test in
`server/api-team-dag.test.mjs` runs:

```text
team runs four process-isolated specialists and persists their handoffs
```

It verifies:

- Four specialist execution records.
- Four distinct process IDs.
- The role sequence: Researcher, Coder, Reviewer, Synthesizer.
- Three ordered handoffs.
- Per-role model routing in `meta.specialistModels`.
- Persisted models match the routes in the stream.
- The Coder receives the Researcher output as input.
- The final answer comes from the Synthesizer path.

### Parent Authority

The test suite includes a compromised Reviewer worker whose local tool list
contains `repository_propose`. The parent rejects the request and records a
denied trace. This proves that child-side policy is not the sole authority.

### Crash Handling

The forced Coder crash test uses the test-only fault switch. It verifies that:

- The run does not hang.
- The Coder execution is failed.
- The error is persisted.
- The stream reaches a terminal failure.

### Cancellation

The team cancellation test starts a provider request that waits, requests
cancellation, and verifies:

- The active worker is terminated.
- The agent run is `cancelled`.
- The specialist execution is `cancelled`.
- The stream does not continue as a successful run.

### Secret Isolation

`server/multi-agent-runtime.test.mjs` verifies that the child environment
contains only allowlisted system values and excludes:

```text
OPENAI_API_KEY
TANDEM_MODEL_API_KEY
TANDEM_MODEL_BASE_URL
GITHUB_TOKEN
AWS_SECRET_ACCESS_KEY
DATABASE_URL
```

## Build Evidence

```powershell
npm.cmd run build
```

The build is expected to complete with TypeScript and Vite successfully. The
only known advisory is Vite's chunk-size warning. It does not fail the build.

## API Capacity Evidence

The capacity harness starts the API and k6 as separate OS processes, creates a
temporary authenticated workspace and a 576-file repository fixture, samples
both processes every 250 ms, and preserves raw JSON under `tmp/`. Open-loop
constant-arrival-rate tests are the authoritative boundary because they keep
offered load fixed during overload. The capacity process disables the normal
rate limiter only for measurement; a second server verifies the production
120-request/20-reject limit afterward.

Latest results on the 16-logical-CPU Windows host:

| Scope                                                     | Stable result                                                            | First failure or collapse                              |
| --------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------ |
| `GET /api/health/live`, 30-second open loop               | 4,500 requests/second, 4,499.4 successful QPS, p99 18.7 ms, zero dropped | 4,750 target, 311 dropped, p99 113.1 ms                |
| Liveness, short closed loop                               | 6,474.4 successful requests/second at 100 VUs for 4 seconds              | More VUs increase refusals rather than useful work     |
| Liveness, sustained closed loop                           | 5,190.9 successful requests/second at 100 VUs for 20 seconds             | Latency and connection stress rise with additional VUs |
| `GET /api/workspace`                                      | 900 requests/second, p99 19 ms, zero dropped                             | 1,000 target, p99 180.5 ms, 89 dropped                 |
| `GET /api/repository/tree`, before the async/cache change | 50 requests/second, p99 63.2 ms, zero dropped                            | 60 target, 54.1 successful QPS, p99 1,089.4 ms         |

The API process reaches roughly one CPU core while total machine CPU remains
near 22 to 25 percent. The first bottleneck is HTTP connection admission;
workspace JSON cost and filesystem traversal become the next route-specific
limits. At 6,400 VUs the run fell to 1,164.5 successful requests/second with
235,261 network errors. That is an overload-collapse experiment, not a
throughput achievement or a supported client count.

The current repository-tree path sustained 399.9 successful requests/second at
a 400/s open-loop target after asynchronous traversal and the mtime-keyed
directory cache were added. A closed-loop run measured 1,597.4 QPS with p99
83.3 ms. These are current measurements, not a controlled comparison with the
earlier implementation.

## Concurrent SSE Evidence

The sweep in this section belongs to the historical Stage 9 runtime. Do not use
its 32-stream envelope as the current capacity boundary. Current large-scale
evidence is in
[../production-runtime-upgrade/13-STRESS-VALIDATION.md](../production-runtime-upgrade/13-STRESS-VALIDATION.md):
`64` through `512` streams passed the stress assertions, `768` degraded, and
`4,096` completed as a degraded breaking-point experiment. `8,192` was not
tested.

`npm.cmd run bench:sse:quick` opens concurrent live streams while sampling
completed streams, first-token latency, adjacent token-event intervals,
independent health latency, events per second, and cancellation cleanup.

Latest normal sweep:

| Streams | Completed | First token p99 | Token interval p99 | Health p99 | Events/s |
| ------: | --------: | --------------: | -----------------: | ---------: | -------: |
|       8 |       8/8 |        609.0 ms |            32.8 ms |    28.8 ms |    286.5 |
|      16 |     16/16 |      1,057.3 ms |            34.6 ms |    77.2 ms |    469.7 |
|      32 |     32/32 |      2,283.0 ms |            69.3 ms |   363.5 ms |    645.1 |
|      64 |     64/64 |      5,236.1 ms |            55.3 ms | 1,024.6 ms |    720.4 |

At 96 and 128 streams, all runs completed, but health p99 rose to 1,474.5 ms
and 1,884.9 ms respectively. The 128-stream token-interval p99 was 112.3 ms.
Those are pressure results, not a supported normal-capacity claim.

The tested normal-goodput envelope is therefore 32 concurrent streams. First
token is later than the first progress event because three prerequisite
specialist stages run before synthesis. The Synthesizer still streams provider
deltas immediately once that stage starts.

Cancellation cleanup measured 65.0 ms in the latest quick run. Earlier
standard and overload runs measured 48.6 ms and 62.2 ms. Every run observed
worker exit and persisted `cancelled`.

The complete concurrency method, evidence paths, and limitations are in
[../CONCURRENCY-AND-SSE-VALIDATION.md](../CONCURRENCY-AND-SSE-VALIDATION.md).
Short-request HTTP data remains in
[../PERFORMANCE-AND-STRESS.md](../PERFORMANCE-AND-STRESS.md).

## Dependency Audit

```powershell
npm.cmd audit --audit-level=moderate
```

Recorded result at that time:

```text
found 0 vulnerabilities
```

This is a point-in-time audit, not a permanent guarantee. It should be rerun
after dependency updates.

## Browser QA Evidence

The browser pass uses the installed Edge DevTools protocol, not a downloaded
second browser. It registers a unique account, reuses the authenticated
session, and checks the compiled app.

It verifies at `1440x1000` and `390x844`:

- Researcher, Coder, Reviewer, and Synthesizer are visible.
- Four execution rows exist.
- Four PIDs are visible.
- Three handoffs are visible.
- The per-role model routes are visible.
- The process-isolated runtime message is visible.
- The execution graph has four contracts.
- There is no horizontal overflow.
- The composer does not overlap the graph or content.
- The trace and dialog surfaces remain in the viewport.

Recorded screenshots from the latest run include:

```text
tandem-final-1440.png
tandem-final-390.png
tandem-process-runtime-1440.png
tandem-process-runtime-390.png
tandem-execution-graph-1440.png
tandem-execution-graph-390.png
tandem-code-history-1440.png
tandem-code-history-390.png
```

The screenshots are repository artifacts, not proof by themselves. The QA
script also fails on missing names, wrong counts, overflow, or overlap.

## What That Historical Verification Did Not Prove

- A malicious child cannot read every file visible to the OS account.
- A malicious child cannot make arbitrary network calls.
- A worker will continue after a server crash.
- Multiple specialists execute in parallel.
- A queued job is durably delivered after process loss.
- SSE can resume after disconnect.
- More than 32 concurrent streams is the supported normal-goodput envelope.
- Provider streaming has been tested against every OpenAI-compatible server.
- The build has no chunk-size warning.
- Cross-browser behavior is complete. The current test uses Edge.
- The local model produces high-quality answers on every task.
- The API has passed a 30-minute soak or is free of slow memory leaks.
- The measured ceiling uses all 16 logical CPUs. The current API runs in one
  process.
- The API can be safely replicated with Node cluster while rate limits,
  SQLite, active-run ownership, and cancellation remain process-local.
- 6,400 virtual users is a supported client count. That run was a deliberate
  connection-admission collapse experiment.

These were explicitly outside the runtime claim at that stage. The later
durable-runtime upgrade is verified separately in
[../production-runtime-upgrade/00-BUILD-LOG.md](../production-runtime-upgrade/00-BUILD-LOG.md).

## Manual Verification Checklist

If you are presenting the project, verify:

1. `node --version` is 24 or newer.
2. `node --check scripts\stress-api.mjs` succeeds.
3. `npm.cmd test` passes.
4. `npm.cmd run build` succeeds.
5. `npm.cmd run bench:quick` completes and writes a summary under `tmp/`.
6. `npm.cmd run bench:sse:quick` writes stream completion and latency evidence.
7. The app opens at `http://127.0.0.1:8787`.
8. The health response reports the live provider and schema `4`.
9. Team mode creates a plan.
10. Four PIDs are visible after a team request.
11. Three handoff rows appear.
12. The Synthesizer emits token events before the stream ends.
13. A solo request uses the solo path rather than the team graph.
14. Stopping an active run produces a cancelled terminal state.

## Historical Release Boundary

The result at that stage was a strong local systems project with real process
boundaries. It was not yet a public, horizontally scaled, crash-resumable agent
platform. Later pages document the durable queue, lease, resume, replay, and
remote-sandbox work that extended this boundary.

Next: [09-LEARNING-PATH.md](09-LEARNING-PATH.md).
