# P1 Production Hardening

## Status

Completed on 2026-12-18 within the acceptance boundaries recorded here.

This page closes the six P1 work items from
[15-PRODUCTION-HARDENING-BACKLOG.md](15-PRODUCTION-HARDENING-BACKLOG.md):

| P1 item | Outcome |
| --- | --- |
| Browser-level E2E testing | Microsoft Edge drives the production shell, real HTTP/SSE, durable SQLite state, specialist processes, reload, resume, cancellation, and worker management. |
| Runtime metric tracking | Application and distributed services expose bounded metrics; the distributed `_total_total` defect is fixed and regression-tested. |
| Worker management frontend | Owner controls, health, capabilities, attestation, disable, and key-revocation paths remain covered by component and browser tests. |
| Server-side static type checking | Checked JavaScript remains part of `npm run verify`. |
| Task retry idempotency | Stable attempt identity, exact replay, conflict detection, and remote-worker retry semantics remain covered. |
| CI pipeline | Mandatory hosted verification and distributed Compose jobs passed; optional platform-specific jobs remain explicit manual jobs. |

The P1 work did not add a second runtime or replace working subsystems only to
create larger claims. It corrected two defects exposed by the final evidence
pass, reconciled the documentation, and verified the existing P1 mechanisms in
their assembled form.

## Local Acceptance Evidence

The aggregate gate ran:

```powershell
npm.cmd run verify
```

Result:

```text
ESLint: passed
Server checked-JavaScript contracts: passed
TypeScript project references: passed
Backend: 172 discovered, 163 passed, 0 failed, 9 environment-gated skips
Frontend: 5 files, 26 tests passed, 0 failed
Build: 1,852 modules, 32 chunks, no large-chunk warning
Entry and shared JavaScript: 259.15 kB and 168.98 kB
Documentation link audit: passed
```

The browser E2E ran:

```powershell
npm.cmd run test:e2e
```

It passed with:

```text
Workspace: ws-6b4c00fbbf3a41218c122913b063f3d4
Successful DAG: 4 tasks, 4 roles, 4 distinct PIDs, 10 ordered events
Reload: answer, tasks, events, executions, and PIDs retained
Resume: synthesizer attempt count 2 and execution identity reused
Cancellation: provider active requests 0 and worker PID reaped
Worker management: register, inspect, disable, and backend removal passed
Cleanup: no Edge profile EPERM warning
```

The real-container gate ran with Docker Engine 29.3.1:

```powershell
$env:TANDEM_SANDBOX_RUNTIME = "docker"
$env:TANDEM_SANDBOX_TEST_IMAGE = "node:24-slim"
$env:TANDEM_SPECIALIST_TEST_IMAGE = "tandem-specialist:local"
node --test server/sandbox.test.mjs server/specialist-container.test.mjs
```

Result on Docker and on rootless Podman: 11 sandbox tests and 5 specialist
tests passed on each runtime, with 0 failed and 0 skipped.

The production dependency audit ran:

```powershell
npm.cmd audit --omit=dev --audit-level=high
```

Result: 0 vulnerabilities.

## Historical Hosted CI Evidence

GitHub Actions run
[`50030028688`](https://github.com/LOVEflyingCOW/Agent/actions/runs/50030028688)
produced:

```text
Verify: passed
Distributed Compose Smoke: passed
Browser E2E: not run
Real Container Integration: not run
Real Provider Distributed Smoke: not run
```

The mandatory job therefore reproduces locked installation, static checks,
backend and frontend tests, production build, documentation audit, dependency
audit, artifact upload, and the distributed Compose smoke on hosted
infrastructure.

Optional jobs are not described as hosted successes. Local browser and Docker
results do not substitute for observing those hosted jobs, and the protected
live-provider smoke was not dispatched.

## Defects Fixed

### Duplicate distributed counter suffix

Distributed callers used names both with and without `_total`. The registry
stored the supplied name and appended `_total` while rendering, allowing:

```text
tandem_worker_claims_total_total
```

That would make one logical counter appear under inconsistent names depending
on the call site. `RuntimeMetrics.increment()` now removes one existing
`_total` before storage, and rendering appends exactly one suffix.

`server/distributed-metrics.test.mjs` submits both spellings, verifies one
`tandem_worker_claims_total` family, checks snapshot identity, and rejects any
`_total_total` output.

### Edge temporary-profile cleanup failure

The browser test could finish every product assertion and then fail to delete
its isolated Edge profile because a descendant process still held a Windows
file handle. Killing only the immediate child left the inherited handle open.

Teardown now:

1. waits for natural browser and API exit;
2. terminates the complete process tree on Windows with
   `taskkill /PID <pid> /T /F` when normal exit exceeds the wait;
3. waits for the child exit again;
4. retries temporary-directory removal up to forty times.

The successful rerun completed without the `EPERM` cleanup warning.

## Why These Approaches

| Decision | Alternative | Why the current approach was selected |
| --- | --- | --- |
| Normalize counter suffixes at metric ingestion | Require every caller to follow one convention immediately | Call sites already used both forms. Boundary normalization removes the inconsistency without a risky repository-wide rename and leaves one explicit rendering rule. |
| Keep direct Edge CDP for browser E2E | Add Playwright or Selenium | The project already had a working CDP helper. Direct CDP adds no browser-download or second-driver dependency and proves the production UI, HTTP, SSE, and process path. Playwright is still the better future choice for a cross-browser matrix. |
| Terminate the full Windows process tree during cleanup | Kill only the direct Edge parent | Edge descendants can retain profile handles after the parent exits. Tree termination matches the actual Windows ownership model. |
| Reuse the existing P1 implementations | Build parallel replacements to make the diff look larger | The prior code already contained the right boundaries. The real remaining risk was verification and inconsistency, not an absent subsystem. |
| Keep one CI workflow with a mandatory and optional jobs | Run browser, container, and live-provider tests on every push | Platform-specific and paid-provider checks have different cost and availability. Mandatory verification stays reproducible; optional jobs expose their real execution state. |
| Use SQLite metrics for local durable state and distributed process metrics for Compose | Treat one API process as a cluster-wide observer | The services have different state authorities. Explicit scopes prevent a process-local counter from being misread as a deployment aggregate. |

## Verification Boundaries

- The hosted browser E2E and hosted container jobs were not run.
- The protected real-provider distributed smoke was not run.
- Rootless Podman is verified locally; the optional hosted Podman execution
  remains unobserved.
- Docker verification covers the tested Docker Desktop Windows configuration,
  not every storage driver or kernel combination.
- Remote worker attestation remains an Ed25519 software trust root, not TPM or
  measured-boot attestation.
- Distributed `/metrics` endpoints are process-local and intended for an
  internal collector network. The application does not aggregate them.
- External provider effects are effectively once only when the receiver honors
  an idempotency key. Without receiver deduplication, an ambiguous transport
  failure remains at least once.

## Reproduction Order

1. Run `npm.cmd ci`.
2. Run `npm.cmd run verify`.
3. Run `npm.cmd run test:e2e` on Windows with Microsoft Edge installed.
4. Start Docker Desktop.
5. Run the real sandbox and specialist suites with the three environment
   variables shown above.
6. Run `npm.cmd audit --omit=dev --audit-level=high`.
7. Push the branch and inspect the mandatory and optional GitHub Actions jobs
   independently.

## Files Added or Changed

```text
scripts/browser-e2e.mjs
server/distributed/metrics.mjs
server/distributed-metrics.test.mjs
PROJECT_DOCUMENTATION/production-runtime-upgrade/09-BUG-HISTORY.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/15-PRODUCTION-HARDENING-BACKLOG.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/16-METRICS-CONTRACT.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/17-BROWSER-E2E.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/19-CI-PIPELINE.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/35-P1-PRODUCTION-HARDENING.md
```

## How to Study This Iteration

1. Start with the browser runner's `finally` block and explain why process-tree
   ownership is a correctness requirement.
2. Read `server/distributed/metrics.mjs`, then write down the difference between
   the stored counter name and the rendered Prometheus name.
3. Read the metric contract and identify which series are durable, which are
   process local, and which labels distinguish distributed instances.
4. Compare the local P1 evidence in this page with the hosted run evidence.
5. Explain why a configured optional job is not a passed job.
6. Run `npm.cmd run test:e2e` and inspect the four PIDs, ordered events, resume
   identity, cancellation cleanup, and worker-disable evidence.
7. Run the Docker-gated suites and distinguish test discovery from a skipped
   environment gate.

Next: [15-PRODUCTION-HARDENING-BACKLOG.md](15-PRODUCTION-HARDENING-BACKLOG.md).
