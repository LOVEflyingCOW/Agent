# Performance And Stress Verification

> **Evidence notice, 2026-12-09:** This page retains the earlier short-request
> and SSE measurements as historical evidence. The authoritative large-scale
> stream, DAG fan-out, memory-safety, cancellation, and backpressure record is
> now
> [production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md).
> Use that page for current capacity claims. The execution-topology and
> missing-runtime-capability wording in the older sections below describes the
> earlier design. Current runtime architecture is in
> [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).

Initial date: 2026-12-07

Last stress update: 2026-12-09

## Executive Result

Tandem is an Agent product built around long-lived streams, not a
request-response API whose primary success metric is QPS. The latest
authoritative results are:

- The solo SSE frontier sweep passed through **512 concurrent streams** under
  the recorded synthetic thresholds. At 512 streams, first-token p99 was
  **1,950.2 ms**, token-event p99 was **298.5 ms**, all-event p99 was
  **882.6 ms**, and successful health p99 was **1,484.3 ms**.
- **768 streams** was the first level to breach the frontier thresholds.
  Another run at **4,096 streams** completed all 4,096 streams, but it is a
  degraded breaking-point experiment: first-token p99 was **19,181.2 ms**,
  all-event p99 was **11,907.8 ms**, and 9 of 18 health probes timed out.
- A real process-isolated DAG test ran **4 concurrent DAGs**, **16 overlapping
  specialist workers**, and 16 successful model calls. Health p99 stayed at
  **45.8 ms**, and the minimum observed specialist overlap was **575.1 ms**.
- A 128-stream team fan-out experiment failed **0/128** when 39 processes
  reached **1,590.3 MiB** aggregate RSS and available memory fell to
  **56 MiB**. Process fan-out is not interchangeable with solo SSE concurrency.
- An 8,192-stream run was deliberately not attempted because only **731.9 MiB**
  was available, below the roughly 2.5 GiB safety target. It is not a tested
  capacity point.

The clean 4,096 run measured **7,645.9 stream events/second**, not a request
QPS claim. Its cancellation probe reaped workers in **10.6 ms**, its
abrupt-disconnect probe cleaned up in **35.8 ms**, and its slow-reader probe
closed at the 16 KiB buffer boundary in **3.9 ms**.

Short-request HTTP capacity remains useful historical context:

- The earlier open-loop liveness boundary was **4,500 requests/second for 30
  seconds**, p99 **18.7 ms**, with zero dropped iterations.
- Overload began at **4,750 requests/second**: 311 dropped iterations and p99
  **113.1 ms**.
- The repository tree path measured **399.9 successful requests/second** at a
  400/s open-loop target on the 576-file fixture.
- A closed-loop tree run at 100 virtual users measured **1,597.4 QPS**, p99
  **83.3 ms**, and zero application errors while using **105.1 percent of one
  core**.

Raw request QPS is secondary for this product. The detailed stream, provider,
cancellation, and backpressure evidence is in
[production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md)
and the earlier traversal notes are in
[CONCURRENCY-AND-SSE-VALIDATION.md](CONCURRENCY-AND-SSE-VALIDATION.md).

### Latest Verification Run

The current verification is split into short-request and stream profiles.
`npm.cmd run bench:quick` is the HTTP regression smoke. `npm.cmd run
bench:sse:quick` measures first-token latency, token-event intervals, health
latency, completion count, and cleanup under concurrent streams. The detailed
large-scale stream tables are in
[production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md).

The 400-writer conflict check produced one successful revision update and 399
`409` conflicts. The production rate-limit verification produced exactly 120
accepted and 20 rejected requests.

## Environment

| Item | Value |
| --- | --- |
| Host | Local Windows machine |
| OS | Windows `10.0.26300` |
| CPU | AMD Ryzen 7 7840H with Radeon 780M Graphics |
| Logical CPUs | 16 |
| RAM | 15.2 GiB |
| Node.js | `v24.18.0` |
| Load generator | k6 at `C:\Program Files\k6\k6.exe` |
| Database | Built-in `node:sqlite` |
| Transport | Loopback `127.0.0.1`, HTTP/1.1, keep-alive |
| API topology | One Express/Node process |
| Server listen backlog | `4096` for capacity runs |
| Client/server placement | Separate OS processes on the same host |

These numbers are reproducible locally. They are not a promise that another
machine, container, network, database, or deployment topology will produce the
same rates.

## Test Design

### Closed-Loop Load

k6 runs a configured number of virtual users. Each virtual user waits for its
response before starting the next request.

Closed-loop results show how much work a fixed client pool can generate. They
are useful for finding the maximum short-window throughput and latency curve,
but they hide overload. When the server slows down, closed-loop clients also
slow down, so the offered load is not constant.

### Open-Loop Load

k6 uses the `constant-arrival-rate` executor. The target arrival rate stays
fixed even when responses are slow. This exposes queueing, dropped iterations,
network failures, and connection admission limits.

Open-loop tests are the authoritative capacity boundary in this report.

### Isolation

The stress harness starts Tandem as a child Node process with:

- A temporary SQLite database.
- A temporary authenticated user and workspace.
- A repository fixture containing 576 files in 24 module directories.
- Request logging disabled.
- Scheduled housekeeping moved outside the test window.
- A free loopback port selected for each run.
- Rate limiting disabled through `TANDEM_RATE_LIMIT_DISABLED=1` only for
  capacity measurement.

The rate limiter is verified afterward against a second server process. That
separate run proves the limiter still produces the expected boundary. The
capacity bypass must never be enabled in a production environment.

k6 runs in another child process. This separation prevents the load generator
from competing for the same JavaScript event loop as the API. The API and k6
CPU samples are collected every 250 ms by
`scripts/load/process-sampler.ps1`.

## Profile Summary

| Profile | Duration per level | Closed-loop levels | Endpoints |
| --- | --- | --- | --- |
| `quick` | 4 seconds | 1 to 800 VUs | live, ready, session, workspace, tree |
| `full` | 8 seconds | 1 to 3,200 VUs | live, ready, session, workspace, tree |
| `burn` | 20 seconds | 100 to 6,400 VUs | live, ready, workspace |

Every profile performs a warmup, preserves raw JSON, runs a 400-writer
optimistic-concurrency check, verifies post-load readiness, and verifies the
rate-limit boundary.

The stream profile is separate:

| Profile | Stream levels | Primary observations |
| --- | --- | --- |
| `bench:sse:quick` | 8, 16, 32, 64 | Fast completion, first token, token interval, and health smoke |
| `bench:sse` | 64, 96, 128 | Historical higher-pressure sweep retained by the Stage 9 page |
| `bench:sse:frontier` | Configured frontier levels | Large-scale pass/degradation boundary; not a routine smoke test |
| `bench:sse:fanout` | Configured team levels | Process-heavy team fan-out and resource-breaker behavior |

## Liveness Throughput

Endpoint: `GET /api/health/live`

| Run | VUs | Duration | Successful QPS | p99 | Network errors | Server CPU, one-core basis |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Quick | 10 | 4 s | 5,933.1 | 2.7 ms | 0 | 95.8% |
| Quick | 50 | 4 s | 6,452.4 | 11.8 ms | 0 | 97.2% |
| Quick | 100 | 4 s | **6,474.4** | 21.5 ms | 0 | 99.4% |
| Quick | 400 | 4 s | 6,064.8 | 81.4 ms | 0 | 94.2% |
| Quick | 800 | 4 s | 5,687.0 | 323.8 ms | 12,897 | 89.9% |
| Full | 100 | 8 s | 5,338.4 | 25.4 ms | 0 | 106.4% |
| Burn | 100 | 20 s | 5,190.9 | 23.4 ms | 0 | 108.3% |

The short 4-second run demonstrates burst capacity. The 20-second burn result
is the better estimate of sustained closed-loop behavior.

## Open-Loop Liveness Boundary

Duration: 30 seconds per target.

| Target rate | Successful QPS | p50 | p95 | p99 | Dropped iterations | Network errors |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4,500/s | 4,499.4 | 1.6 ms | 6.5 ms | 18.7 ms | 0 | 0 |
| 4,750/s | 4,739.4 | 3.6 ms | 99.2 ms | 113.1 ms | 311 | 0 |
| 5,000/s | 4,743.1 | 196.2 ms | 453.3 ms | 505.3 ms | 5,565 | 136 |

Interpretation:

- **4,500 requests/second** is the highest measured open-loop rate that
  completed with zero drops and acceptable tail latency.
- **4,750 requests/second** is already over the stable boundary.
- Raising the target to **5,000 requests/second** does not raise successful
  service throughput. It increases queue delay, dropped work, and the number of
  open handles.

## Closed-Loop Overload Collapse

The burn profile intentionally pushed concurrency far beyond the useful
boundary.

| VUs | Successful QPS | p99 | Network errors | Server CPU, one-core basis | k6 CPU |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 5,190.9 | 23.4 ms | 0 | 108.3% | 10.5% |
| 400 | 5,067.3 | 94.4 ms | 1,003 | 107.4% | 9.9% |
| 800 | 4,992.5 | 192.7 ms | 13,217 | 106.0% | 10.9% |
| 1,600 | 4,806.6 | 375.2 ms | 71,285 | 109.2% | 17.8% |
| 3,200 | 5,469.8 | 861.7 ms | 214,483 | 97.5% | 39.2% |
| 4,800 | 2,697.7 | 1,897.5 ms | 281,564 | 53.0% | 48.9% |
| 6,400 | 1,164.5 | 3,410.0 ms | 235,261 | 33.1% | 48.4% |

The 3,200-VU row is not a credible new capacity record. It contains 214,483
failed network attempts and is a closed-loop artifact under a connection storm.
Past that point, server CPU falls because fewer connections are being admitted
successfully. Connection refusal, not useful HTTP work, dominates.

No run produced HTTP 5xx responses. The failure mode was connection-level
admission failure.

## Route-Specific Capacity

### Readiness

Endpoint: `GET /api/health/ready`

The readiness endpoint performs a SQLite health query on every request.

| VUs | Successful QPS | p99 | Network errors |
| ---: | ---: | ---: | ---: |
| 100 | 3,538.1 | 37.8 ms | 0 |
| 200 | 3,530.2 | 69.8 ms | 0 |
| 400 | 3,514.6 | 139.7 ms | 877 |
| 800 | 3,442.0 | 353.0 ms | 19,943 |

Stable readiness capacity is approximately **3,500 requests/second**. The
database probe prevents it from matching the pure liveness path.

### Authenticated Session

Endpoint: `GET /api/auth/session`

| VUs | Successful QPS | p99 | Network errors |
| ---: | ---: | ---: | ---: |
| 50 | 2,590.8 | 33.2 ms | 0 |
| 100 | 2,572.2 | 56.8 ms | 0 |
| 200 | 2,573.6 | 97.7 ms | 0 |

Stable session-restoration throughput is approximately **2,570 requests/second**
on this process.

### Authenticated Workspace JSON

Endpoint: `GET /api/workspace`

Targeted open-loop results:

| Target rate | Successful QPS | p99 | Dropped iterations |
| ---: | ---: | ---: | ---: |
| 600/s | 600.0 | 2.7 ms | 0 |
| 750/s | 750.0 | 6.7 ms | 0 |
| 900/s | 900.0 | 19.0 ms | 0 |
| 1,000/s | 978.7 | 180.5 ms | 89 |
| 1,100/s | 1,033.5 | 350.2 ms | 324 |

Stable capacity is **900 requests/second**. The path decodes the workspace
snapshot, serializes a response, passes through authentication and workspace
authorization, and records request metrics.

### Repository Tree

Endpoint: `GET /api/repository/tree`

The fixture includes 576 files. The tree response is truncated by the existing
repository limits after scanning repository metadata.

| Target rate | Successful QPS | p99 | Dropped iterations |
| ---: | ---: | ---: | ---: |
| 50/s | 50.0 | 18.1 ms | 0 |
| 100/s | 100.0 | 16.5 ms | 0 |
| 200/s | 200.0 | 15.8 ms | 0 |
| 400/s | 399.9 | 16.9 ms | 0 |

The current implementation uses asynchronous filesystem traversal and an
mtime-keyed directory cache with in-flight coalescing. A separate closed-loop
run at 100 virtual users measured 1,597.4 QPS, p99 83.3 ms, zero errors, and
105.1 percent of one core.

The earlier approximate 50 requests/second result came from a different
implementation and test state. It is historical evidence, not a controlled A/B
comparison against the current 400/s result.

## Bottleneck Evidence

1. **Single JavaScript execution path:** the API process reaches roughly
   100 to 110 percent of one core while the stable liveness test uses only
   20 to 25 percent of the whole 16-logical-CPU machine. This is expected for a
   single Node event loop; clustering was deferred because run ownership,
   cancellation, SQLite access, and rate-limit state are not yet shareable
   across workers.
2. **HTTP connection admission:** the open-loop transition from 4,500 to
   4,750 requests/second changes a clean run into 311 dropped iterations and a
   113 ms p99. A 5,000 target does not increase successful throughput.
3. **JSON snapshot cost:** authenticated workspace reads plateau near
   900 to 1,000 requests/second even though liveness can exceed 5,000.
4. **Concurrent SSE:** the historical Stage 9 sweep found a 32-stream
   normal-goodput envelope. The later frontier record passed through 512 under
   stress assertions, degraded at 768, and completed 4,096 only as a
   breaking-point experiment. See the authoritative stress page before using
   any stream number.
5. **SQLite readiness probe:** readiness plateaus near 3,500 requests/second,
   below liveness, because every readiness request performs a database check.

## Why This Approach

### Separate API And k6 Processes

An in-process JavaScript client would share an event loop with the server and
would make the generator look like server cost. Running separate processes
keeps CPU and latency attribution meaningful.

### k6 Instead Of Hand-Written `fetch` Loops

k6 provides:

- Constant-arrival-rate scheduling.
- Virtual users.
- Dropped-iteration accounting.
- Histogram percentiles.
- Lower generator CPU than a large Node `fetch` pool.

### Open-Loop And Closed-Loop Tests

Closed-loop tests find short-window peak throughput and latency curves.
Open-loop tests prove whether the service can absorb a fixed offered rate.
Using only closed-loop tests would hide the admission collapse.

### Temporary Database And Fixture

The tests do not write to the development database and do not assume existing
user data. Each run registers a fresh account, creates a workspace, and removes
its temporary data afterward.

### Capacity-Only Rate-Limit Bypass

Rate-limit poisoning would otherwise stop a capacity run after 600 requests.
The capacity process disables the limiter, while a second process verifies the
production middleware boundary:

```text
expected: 120 accepted, 20 rejected
observed: 120 accepted, 20 rejected
```

## Bugs And Problems Found During The Stress Pass

| Problem | Effect | Resolution |
| --- | --- | --- |
| Invalid k6 option | The scenario failed before generating useful measurements | Removed the unsupported option and validated the remaining executor configuration |
| Summary schema mismatch | Metrics were read from the wrong JSON path | Normalized count/rate/percentile readers for k6 summary output |
| Rate-limit poisoning | Capacity tests exhausted the request quota | Added an explicit capacity-only environment switch and verified the limiter separately |
| Connection storm after overload | Excessive client concurrency produced refusals rather than useful load | Added a configurable listen backlog and treated network failures separately from HTTP 5xx responses |
| Network errors counted as generic harness failure | Overload behavior was confused with a broken test harness | Recorded network errors as observations and retained explicit status classes |
| Elapsed-time QPS contamination | Setup and teardown time could lower the apparent request rate | Prefer k6's measured rates and use elapsed time only as a fallback |
| Rate-limit readiness quota consumption | The readiness bootstrap could consume the quota being tested | Used an isolated second server and a controlled request count |
| Incorrect process sampling | CPU and RSS deltas were attached to the wrong interval | Sampled both processes every 250 ms and normalized first/last samples |
| k6 exit-event race | A fast process exit could be missed before event registration | Registered the `once(child, "exit")` listener immediately after spawn |
| Connection errors inflated successful QPS | Failed requests could be mistaken for useful capacity | Counted successful QPS from 2xx counters and reported network errors separately |

## Reproduction

Prerequisites:

- Node.js 24 or newer.
- k6 installed at `C:\Program Files\k6\k6.exe`, or `K6_PATH` set.
- Native PowerShell.
- No production server is required. The harness creates its own server.

Syntax check:

```powershell
node --check scripts\stress-api.mjs
```

Quick capacity pass:

```powershell
npm.cmd run bench:quick
```

Full endpoint sweep:

```powershell
npm.cmd run bench
```

Sustained burn profile:

```powershell
npm.cmd run stress
```

Thirty-second open-loop liveness boundary:

```powershell
node scripts\stress-api.mjs --profile=quick --duration-seconds=30 --levels=100 --endpoints=live --open-loop-rates=4500,4750,5000 --open-loop-endpoint=live
```

Workspace open-loop sweep:

```powershell
node scripts\stress-api.mjs --profile=quick --duration-seconds=10 --levels=100 --endpoints=workspace --open-loop-rates=600,750,900,1000,1100 --open-loop-endpoint=workspace
```

Repository tree sweep:

```powershell
node scripts\stress-api.mjs --profile=quick --duration-seconds=10 --levels=100 --endpoints=tree --open-loop-rates=30,40,50,60 --open-loop-endpoint=tree
```

Check for residual test processes after a run:

```powershell
Get-Process node,k6 -ErrorAction SilentlyContinue |
  Select-Object Id,ProcessName,CPU,WorkingSet,Path
```

The harness normally stops its API and k6 children in `finally`. The command
above is a final safety check, not part of the measurement.

## Raw Evidence

The raw JSON is preserved under `tmp/`:

- `tmp/stress-quick.json`
- `tmp/stress-full.json`
- `tmp/stress-burn.json`
- `tmp/stress-open-loop-live.json`
- `tmp/stress-open-loop-live-30s.json`
- `tmp/stress-open-loop-workspace.json`
- `tmp/stress-open-loop-tree.json`
- `tmp/stress-result.json` (`bench:quick` final verification run)
- `tmp/stress-result-before-tree-cache.json`
- `tmp/sse-capacity-full.json`
- `tmp/sse-capacity-128.json`
- `tmp/sse-capacity-result.json`

Each report includes:

- Environment and profile configuration.
- Warmup results.
- Closed-loop and open-loop samples.
- 2xx/3xx/4xx/5xx counts.
- Network errors and dropped iterations.
- Latency percentiles.
- Server and generator CPU samples.
- RSS, handles, and thread counts after load.
- Concurrent-write conflict evidence.
- Rate-limit boundary evidence.
- Shutdown and temporary-directory cleanup status.

## What This Does Not Prove

- It does not prove the capacity of all 16 CPUs. Tandem currently runs as one
  API process and does not use a Node cluster.
- It does not test TLS, HTTP/2, a reverse proxy, or a remote network.
- It does not test PostgreSQL or multiple database connections.
- It does not prove multi-node or horizontal scaling.
- It does not prove a 30-minute soak or absence of a slow memory leak.
- It does not test model-provider throughput. Model inference is many orders of
  magnitude slower and requires a separate scenario.
- It does not prove that the 512-stream passing stress level is an SLA, or that
  the 768-plus degraded levels are supported normal capacity.
- It does not test heavy write contention at the rates above.
- It does not mean 6,400 VUs is a supported client count. That run was a
  deliberate collapse experiment.

## Next Capacity Experiments

1. Move active-run ownership, cancellation routing, and rate limits to a shared
   store, then add a worker fleet with leases rather than forking the current
   parent blindly.
2. Add a 30-minute liveness and workspace soak test with RSS, handle, SQLite
   WAL, and p99 trend assertions.
3. Add a write-focused test for workspace revisions, audit records, and
   repository proposal updates.
4. Repeat the provider-backed stream test against a remote provider and record
   time-to-first-token, token interval, cancellation, and reconnect behavior.
5. Run k6 from a second machine to remove loopback and generator coupling.
6. Test behind the intended reverse proxy with TLS and HTTP/2 before quoting
   externally meaningful numbers.
