# External Environment Evidence

## Status

Evidence capture date: 2026-12-18.

This page separates four kinds of evidence that are often conflated:

- `Verified locally`: a command or integration path ran on this host and
  produced an observable result.
- `Measured locally`: a host-specific performance experiment produced raw
  data, but the result is not an SLA or a guarantee for another deployment.
- `Single-host rehearsal`: a failure or recovery path was exercised inside one
  Docker host and one Compose network.
- `Blocked external prerequisite`: the repository contains a runnable path,
  but required credentials, hosted infrastructure, or an independent reviewer
  were not available.
- `Not provided by this machine`: the property requires hardware, a second
  host, a formal process, or an operational environment that cannot be created
  by this workstation alone.

The evidence in this page applies to the source tree that generated the
artifacts under `tmp/evidence/` and `tmp/capacity-evidence/`. A later commit
must not inherit these measurements automatically.

## Container Runtimes

### Docker

`Verified locally`:

```text
Docker Engine: 29.3.1
Docker Compose: 5.1.1
Container mode: Linux containers
Storage driver: overlayfs
CPUs exposed to engine: 16
Cgroup version: 2
Seccomp: enabled
```

Real container suites:

| Suite | Result | Evidence boundary |
| --- | ---: | --- |
| `server/sandbox.test.mjs` with Docker | 11/11 passed | Real container, read-only repository mount, network isolation, non-root user, cancellation, and named-volume subpath lifecycle |
| `server/specialist-container.test.mjs` with Docker | 5/5 passed | Real specialist image over JSON-lines stdio |

The tests execute a real local Linux container. They do not prove every Docker
Desktop storage driver, every Windows filesystem mapping, or a multi-host
container scheduler.

### Rootless Podman

`Verified locally`:

```text
Client: Podman 5.8.10
Engine: Podman 5.8.11
Mode: rootless
Storage driver: overlay
CPUs exposed to engine: 16
Cgroup version: 2
Seccomp: enabled
Executable: C:\Program Files\RedHat\Podman\podman.exe
```

Podman was not initially on `PATH`. The verified shell setup was:

```powershell
$env:PATH = 'C:\Program Files\RedHat\Podman;' + $env:PATH
$env:TANDEM_SANDBOX_RUNTIME = 'podman'
node --test server\sandbox.test.mjs
node --test server/specialist-container.test.mjs
```

Real container suites:

| Suite | Result | Evidence boundary |
| --- | ---: | --- |
| `server/sandbox.test.mjs` with rootless Podman | 11/11 passed | Same local lifecycle contract as Docker |
| `server/specialist-container.test.mjs` with rootless Podman | 5/5 passed | Same local specialist protocol |

This verifies rootless Podman on this Windows host. It does not verify the
optional hosted GitHub Actions Podman job, every Podman machine or storage
configuration, or Podman across a multi-host deployment.

## Full Verification Matrix

The following commands passed on the implementation host:

| Command | Observed result |
| --- | --- |
| `npm.cmd run verify` | ESLint, strict checked-JavaScript server types, TypeScript project references, backend tests, frontend tests, production build, and Markdown-link audit passed |
| Backend portion of `verify` | 172 discovered, 163 passed, 9 environment-gated skips, 0 failed |
| Frontend suite | 26 tests passed in 5 files |
| Production build | 1,852 modules transformed, 32 chunks, no Vite large-chunk warning |
| `npm.cmd run verify:compose-scopes` | Migration, runtime database, provider, worker, and metrics credentials remained scoped to their intended services |
| `npm.cmd run test:postgres:embedded` | 12/12 passed against embedded PostgreSQL 17 |
| `npm.cmd run test:distributed` | 32 discovered, 27 passed, 5 PostgreSQL-gated skips, 0 failed; the gated contracts were exercised by the embedded PostgreSQL run |
| `docker compose config --quiet` | Passed |
| `npm.cmd run test:e2e` | Passed in headless Microsoft Edge with DAG persistence, reload, resume, replay, cancellation cleanup, worker management, provider cleanup, and process reaping |
| `npm.cmd audit --omit=dev --audit-level=high` | 0 production dependency vulnerabilities |
| `git diff --check` | No whitespace errors; Git reported expected Windows line-ending conversions |

The nine environment-gated backend skips are intentional contracts for a
PostgreSQL URL, a real container runtime/image, and a specialist image. The
corresponding suites were run separately and are recorded above.

## Distributed Compose Smoke

`Verified locally`:

The Compose smoke expects an already-running stack. The verified order was:

```powershell
docker compose up -d --build
npm.cmd run smoke:distributed
docker compose down
```

Observed result:

```text
19 tasks
workers: worker-a, worker-b, worker-c
40 REST events
40 SSE events
replay after sequence 20
real sandbox cleanup confirmed
cancellation passed
dead-letter persistence passed
```

Running `npm.cmd run smoke:distributed` without starting Compose first is not
a valid smoke test; it fails because the API endpoint is not listening. This is
an execution-order requirement, not a product defect.

The hosted repository-defined `Distributed Compose Smoke` job performs the
start, readiness wait, smoke, log capture, and teardown itself. Its result is
reported separately from this local run.

## Single-Host Failure Rehearsal

`Single-host rehearsal`: passed.

Evidence:

- `tmp/evidence/single-host-failure-rehearsal.json`

Covered scenarios:

- start the two-replica, three-worker Compose topology;
- complete a baseline durable workflow;
- restart `api-a` and replay events after a cursor;
- restart `api-b` and recover the workflow through the remaining service;
- kill `worker-b` during a leased task and let the replacement worker recover
  it;
- restart PostgreSQL and recover the control plane;
- inspect for an orphaned sandbox container;
- tear down the stack.

Observed recovery values:

| Check | Result |
| --- | ---: |
| `api-a` restart and replay | 1,490 ms, 8 events replayed after sequence 8 |
| `api-b` recovery | 2,607 ms |
| Killed worker | `worker-b` |
| Replacement worker | `worker-c` |
| Lease requeue latency | 30,785 ms |
| PostgreSQL restart recovery | 2,973 ms |
| Final sandbox container present | false |
| Cleanup | passed |

This proves one-host process and container recovery within a shared Docker
network. It does not prove multi-host network partitions, physical machine
loss, a managed PostgreSQL failover, or transparent load-balancer rerouting.

## Internal Security Assessment

`Verified locally`: repository-contained internal assessment passed.

Evidence:

- `tmp/evidence/internal-security-assessment.json`

Observed checks:

- production dependency audit: 0 findings;
- all-dependency audit: 0 findings;
- tracked-secret scan: 507 files, 0 findings;
- Compose database credential scope: passed;
- tracked environment-file check: passed;
- live-provider credential scope: `blocked external prerequisite` because
  `TANDEM_DISTRIBUTED_MODEL_PROVIDER` and
  `TANDEM_DISTRIBUTED_MODEL_API_KEY` were absent.

`Not provided by this machine`: an independent formal security audit,
penetration test, compliance certification, or review by an external security
team.

## Hardware Attestation Probe

`Verified locally`: Windows reported a TPM device.

`Blocked external prerequisite` and `Not provided by this machine`: no
hardware-rooted worker attestation was verified.

Evidence:

- `tmp/evidence/hardware-attestation-probe.json`

Observed values:

```text
tpmDeviceReported: true
managementInterfaceAccessible: false
hardwareQuoteObserved: false
hardwareRootedAttestationVerified: false
```

A visible TPM is not an attestation implementation. This probe did not create
an attestation identity key, request a nonce-bound TPM quote, verify the quote,
or bind measured worker state to a trust policy.

The implemented worker boundary remains Ed25519 software attestation from
[27-ATTESTATION-BOUNDARIES.md](27-ATTESTATION-BOUNDARIES.md).

## Capacity Evidence

`Measured locally`: the following are host-specific experiments, not QPS
records and not service-level agreements.

Host:

```text
CPU: AMD Ryzen 7 7840H w/ Radeon 780M Graphics
Logical CPUs: 16
Total memory: 15,554.4 MiB
Available memory at start: 1,115.5 MiB
Node.js: v24.18.0
Transport: loopback HTTP/1.1
Provider: deterministic local mock provider
```

Raw evidence:

- `tmp/capacity-evidence/summary.json`
- `tmp/capacity-evidence/sse-scale.json`
- `tmp/capacity-evidence/dag-scale.json`
- `tmp/capacity-evidence/dag-extreme.json`

### Concurrent team-mode SSE

The scale profile stopped at the first level after the memory safety breaker
fell below its 512 MiB floor.

| Measurement | Result |
| --- | ---: |
| Attempted concurrent streams | 128 |
| Completed streams | 0 |
| Status | `resource_limited` |
| Minimum available memory | 3.4 MiB |
| Peak observed worker processes | 55 |
| Health p99 before the breaker | 1,800.5 ms |
| Cancellation cleanup | 16/16 clean; worker-exit p99 62.2 ms |
| Abrupt disconnect cleanup | 16/16 clean; worker-exit p99 37.7 ms |
| Slow reader | backpressure cancelled, worker reaped in 2.7 ms |

This is evidence that the resource breaker fails safely under a team-mode
fan-out that is too large for the free memory on this machine. It is not a
128-agent capacity result and does not establish a supported stream count.

### DAG fan-out

The DAG scale profile completed every requested level:

| DAGs | Completed | Observed specialists | First-token p99 | Health p99 | Wall p99 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 4 | 4/4 | 16 | 2,791.9 ms | 63.0 ms | 3,168.1 ms |
| 8 | 8/8 | 32 | 2,956.2 ms | 110.7 ms | 3,334.0 ms |
| 12 | 12/12 | 48 | 3,365.9 ms | 256.3 ms | 3,726.8 ms |
| 16 | 16/16 | 64 | 3,595.5 ms | 408.2 ms | 3,905.3 ms |
| 24 | 24/24 | 96 | 4,865.8 ms | 659.4 ms | 5,179.1 ms |
| 32 | 32/32 | 128 | 6,495.8 ms | 1,631.4 ms | 7,024.2 ms |

The extreme profile reached 32 successful DAGs with 128 specialists. At 48
DAGs and 144 observed specialists, the memory guard stopped the level before
completion when available memory fell to 274.3 MiB.

These results demonstrate real process fan-out and bounded failure. They do not
prove live-provider latency, remote network behavior, proxy capacity, or linear
horizontal scaling.

## Bugs Found And Fixed

The harder stress pass exposed three capacity-test defects:

1. The SSE admission ceiling prevented the harness from measuring the intended
   capacity frontier. The capacity-only boundary now allows the experiment to
   reach the target while preserving normal admission behavior.
2. Resource-limiter stops were classified as generic assertion failures even
   though the resource breaker intentionally stopped the run. Resource-limited
   and degraded outcomes are now distinguished without being treated as a
   harness crash.
3. Summary calculations could be taken from an aborted level rather than the
   last meaningful completed or observed level. Summary metrics now preserve
   the correct level and its raw reason for stopping.

The distributed smoke also produced an operational lesson: it requires a
running Compose stack. The documented command order now starts the stack before
the smoke and tears it down afterward.

## Exact Capability Boundaries

`Verified locally`:

- Docker real-container lifecycle;
- rootless Podman real-container lifecycle;
- specialist container execution on both runtimes;
- single-host Compose smoke;
- two-API, three-worker single-host recovery;
- one-host PostgreSQL restart recovery;
- software worker attestation and key revocation;
- documentation, static checks, tests, build, dependency audit, and link
  audit.

`Measured locally`:

- DAG fan-out through 32 completed DAGs and 128 observed specialists;
- team-mode SSE resource limiting at the first 128-stream level;
- cancellation and disconnect cleanup under the stress harness.

`Single-host rehearsal`:

- worker kill and lease recovery;
- API and PostgreSQL restart recovery;
- sandbox cleanup and event replay.

`Blocked external prerequisite`:

- live-provider distributed smoke;
- hosted optional browser/container/Podman job observations;
- independent security audit;
- hardware-backed attestation provisioning.

`Not provided by this machine`:

- multi-host high availability;
- cross-host failover and network-partition testing;
- managed PostgreSQL failover;
- a shared external load balancer;
- hardware-rooted worker attestation;
- contractual end-to-end capacity guarantees;
- formal compliance certification.

## Reproduction Order

```powershell
npm.cmd run verify
npm.cmd run verify:compose-scopes
npm.cmd run test:postgres:embedded
npm.cmd run test:distributed
npm.cmd run test:e2e
npm.cmd audit --omit=dev --audit-level=high
```

Real Docker suites:

```powershell
$env:TANDEM_SANDBOX_RUNTIME = 'docker'
$env:TANDEM_SANDBOX_TEST_IMAGE = 'node:24-slim'
$env:TANDEM_SPECIALIST_TEST_IMAGE = 'tandem-specialist:local'
node --test server\sandbox.test.mjs server\specialist-container.test.mjs
```

Compose smoke:

```powershell
docker compose up -d --build
npm.cmd run smoke:distributed
docker compose down
```

Capacity evidence:

```powershell
npm.cmd run bench:evidence
```

The capacity command is destructive to the configured temporary application
state and must not be run against production data.

## Reading Rule

Treat `Verified locally`, `Measured locally`, and `Single-host rehearsal` as
bounded evidence. Treat a workflow definition, a script, or a product feature
as intent until its result appears in a recorded run. Do not silently promote
any item from the boundary sections into a production guarantee.
