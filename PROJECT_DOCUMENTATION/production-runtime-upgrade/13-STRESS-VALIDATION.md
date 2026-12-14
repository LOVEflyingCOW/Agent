# Stress Validation

This page is the authoritative record for the large-scale stress work completed
on 2026-12-08 and 2026-12-09. It records both successful measurements and
failed experiments. It does not convert the highest stream count into a
production capacity promise.

The short conclusion is:

- A solo SSE sweep passed through 512 concurrent streams under the recorded
  thresholds. The highest passing result was not promoted into an SLA.
- The first frontier level to breach the stress thresholds was 768 streams.
- Runs at 1,024, 2,048, and 4,096 streams completed every opened stream, but
  they were degraded. The 4,096-stream run is a breaking-point experiment, not
  supported normal capacity.
- A separate process-isolated DAG test ran 4 concurrent DAGs, 16 overlapping
  specialist workers, 16 successful model calls, and 28 persisted executions
  without a health failure.
- Team-mode SSE fan-out is much heavier than solo streaming. A 128-stream
  experiment failed before completion when 39 processes reached 1,590.3 MiB
  aggregate RSS and available memory fell to 56 MiB.
- An 8,192-stream solo run was not attempted because available memory was only
  731.9 MiB, below the roughly 2.5 GiB safety target chosen for that experiment.

## Why This Test Uses Stream Metrics

An agent workspace is not primarily a short request-response workload. Users
hold long SSE connections while planning, tool calls, handoffs, cancellation,
and token delivery happen. Raw QPS would count stream starts and hide the
problems users actually experience.

This validation therefore reports:

- first-token latency p99;
- token-event interval p99;
- all-event interval p99;
- independent health-request latency and timeout count;
- completed and failed streams;
- aggregate stream event rate;
- RSS, handles, process count, and available memory;
- cancellation, abrupt-disconnect, and slow-reader cleanup.

QPS remains useful for health, authentication, and repository metadata routes.
It is not the primary capacity unit for this product.

## Test Environment

| Item | Value |
| --- | --- |
| Host | Local Windows machine |
| OS | Windows `10.0.26300` |
| CPU | AMD Ryzen 7 7840H with Radeon 780M Graphics |
| Logical CPUs | 16 |
| RAM | 15.2 GiB |
| Node.js | `v24.18.0` |
| Transport | Loopback `127.0.0.1`, HTTP/1.1 |
| API topology | One Tandem Node process |
| Mock provider | Separate Node process |
| Harness | Separate Node process |
| Server listen backlog | `8192` for the large runs |
| Database | Temporary built-in `node:sqlite` database per run |

The measured process tree usually contained the Tandem API and mock provider.
The DAG and team experiments additionally created one child process per active
specialist.

These results apply to this host, loopback networking, this synthetic provider,
and one API process. They are not estimates for a remote model provider,
reverse proxy, TLS, HTTP/2, a container cluster, or another machine.

## Frontier Thresholds

The `frontier` profile used the following assertions:

| Metric | Passing ceiling |
| --- | ---: |
| First-token p99 | `30,000 ms` |
| Token-event interval p99 | `500 ms` |
| All-event interval p99 | `1,000 ms` |
| Health p99 | `2,000 ms` |
| Aggregate RSS | `9,000 MiB` |
| Process count | `128` |
| Handles | `400,000` |
| Available memory floor | `512 MiB` |

These ceilings are stress assertions, not product SLOs. A run can be classified
as degraded even when every stream completes. Health timeouts are also counted
independently because a successful-request p99 can look acceptable while other
health probes time out.

## Status Semantics

The stress harness now uses schema version `2`:

- `passed`: all streams completed and every assertion held.
- `degraded`: all or some streams produced data, but one or more thresholds
  failed.
- `failed_assertions`: a required measurement, resource, cleanup, or completion
  assertion failed.

A degraded result exits nonzero. This prevents a completed-but-unhealthy run
from being reported as a success.

Some earlier artifacts in this record use schema version `1`. Their terminal
`status` fields can be wrong, but their `degradation.degraded` and
`degradation.reasons` fields are authoritative. In particular:

- `tmp/sse-frontier-1024.json` says `status: "passed"` but records
  `degraded: true`.
- `tmp/sse-frontier-2048.json` says `status: "passed"` but records
  `degraded: true`.

Schema version `2` fixes that reporting defect.

## Solo SSE Results

The workload was an authenticated chat stream against a mock
OpenAI-compatible provider. The provider emitted tokens every 20 ms. The
largest run used 32 tokens per stream.

| Streams | Normalized result | Completed | First token p99 | Token p99 | Event p99 | Health p99 | Events/s |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 64 | Passed | 64/64 | 303.5 ms | 60.0 ms | 163.0 ms | 221.8 ms | 2,424.8 |
| 128 | Passed | 128/128 | 604.9 ms | 90.1 ms | 250.4 ms | 451.7 ms | 4,170.6 |
| 256 | Passed | 256/256 | 1,090.4 ms | 165.0 ms | 497.5 ms | 846.3 ms | 6,411.5 |
| 512 | Passed | 512/512 | 1,950.2 ms | 298.5 ms | 882.6 ms | 1,484.3 ms | 7,590.0 |
| 768 | Degraded | 768/768 | 3,579.5 ms | 398.7 ms | 1,707.0 ms | 1,075.9 ms | 7,257.4 |
| 1,024 | Degraded | 1,024/1,024 | 4,919.5 ms | 465.9 ms | 1,560.8 ms | 1,276.7 ms | 8,835.1 |
| 2,048 | Degraded | 2,048/2,048 | 10,329.9 ms | 1,424.3 ms | 4,956.0 ms | 1,963.5 ms | 7,791.8 |
| 4,096 | Degraded | 4,096/4,096 | 19,181.2 ms | 2,033.5 ms | 11,907.8 ms | 1,400.3 ms | 7,645.9 |

The 768-stream result breached the all-event interval and health criteria. The
1,024- and 2,048-stream results also recorded health timeouts. The successful
health p99 in the 4,096 row must be read with its timeout count: 9 of 18 health
probes timed out, so the reported percentile covers only the requests that
returned.

Artifacts:

- `tmp/sse-frontier-smoke-16-32-64.json`
- `tmp/sse-frontier-128-256-512.json`
- `tmp/sse-frontier-768-degraded.json`
- `tmp/sse-frontier-1024.json`
- `tmp/sse-frontier-2048.json`
- `tmp/sse-frontier-4096-degraded.json`

## 4,096-Stream Breaking Point

The clean 4,096-stream run completed every stream in 43.6 seconds.

| Measurement | Result |
| --- | ---: |
| Completed streams | `4,096/4,096` |
| Aggregate stream event rate | `7,645.9 events/s` |
| First-token p99 | `19,181.2 ms` |
| Token-event interval p99 | `2,033.5 ms` |
| All-event interval p99 | `11,907.8 ms` |
| Successful health p99 | `1,400.3 ms` |
| Health probes | 9 timeouts of 18 |
| Peak aggregate RSS | `547.5 MiB` |
| Peak handles | `8,522` |
| API and provider CPU | `85.2%` of one core |
| Harness event-loop delay p99 | `96.67 ms` |
| Harness event-loop utilization | `44.61%` |
| Cancellation cleanup p99 | `10.6 ms` |
| Abrupt-disconnect cleanup p99 | `35.8 ms` |
| Slow-reader cleanup | `3.9 ms` |

The slow-reader probe paused after the first token, exceeded the 16 KiB
buffered-byte limit, caused the server to abort the stream, persisted
`cancelled`, and left no surviving specialist PID. That is the intended
backpressure path.

The run still passed its cancellation and disconnect probes. Completing all
streams and cleaning up workers does not make the run healthy: first-token
latency, event cadence, and health timeouts are far outside a usable interactive
experience.

Reproduction command:

```powershell
node scripts\sse-capacity.mjs --profile=frontier --levels=4096 --tokens=32 `
  --token-interval-ms=20 --cancel-waves=1 --cancel-per-wave=1 `
  --disconnect-probes=1 --slow-reader-pause-ms=1000 `
  --slow-reader-token-count=4096
```

The harness writes its latest result to `tmp/sse-capacity-result.json`. The
preserved evidence copy for this run is
`tmp/sse-frontier-4096-degraded.json`.

## Contaminated 4,096 Run

The first 4,096 attempt completed 4,064 streams and failed 32. Every failed
sample reported a mock-provider `fetch failed`, not an HTTP failure from the
Tandem application path. The mock provider was the connection-admission
bottleneck.

That run is preserved as `tmp/sse-frontier-4096-breaking.json`. It is useful
evidence that a harness or provider can become the limiting component. It is
not the Tandem capacity result. The mock provider and Tandem listen backlog were
raised to 8,192 before the clean run.

## Process-Isolated DAG Fan-Out

This test is separate from solo SSE capacity. Each DAG uses four real OS child
processes for the Researcher, Coder, Reviewer, and Synthesizer roles. The mock
provider delays each role for 600 ms, making overlap observable.

| Concurrent DAGs | Workers | Completed | First token p99 | Health p99 | DAG wall p99 | Minimum overlap |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 4 | 1/1 | 1,729.7 ms | 21.6 ms | 1,863.7 ms | 599.1 ms |
| 2 | 8 | 2/2 | 1,690.6 ms | 27.3 ms | 1,839.1 ms | 587.4 ms |
| 4 | 16 | 4/4 | 1,767.9 ms | 45.8 ms | 1,916.0 ms | 575.1 ms |

The four-DAG run persisted 16 specialist executions and 16 completed tasks.
The provider observed four simultaneous calls for each role. The minimum
specialist overlap stayed above 575 ms, which proves the roles ran
concurrently instead of merely being labeled as separate agents.

The run had no health timeout and no surviving worker PID. The DAG wall time
did not grow linearly from one to four DAGs because each role in every DAG ran
at the same time.

Artifact:

- `tmp/dag-quick-after-concurrency-fix.json`

Reproduction:

```powershell
npm.cmd run bench:dag
```

## Team-Mode Fan-Out Safety

Team mode is intentionally much heavier than a solo stream because a full team
DAG can create several specialist processes per request. A 128-stream
team-fan-out experiment is not comparable to 128 solo SSE streams.

The process-isolated experiment failed `0/128` streams. The resource breaker
stopped it when available memory fell to 56 MiB:

| Resource | Result |
| --- | ---: |
| Completed streams | `0/128` |
| Peak process count | `39` |
| Peak worker process count | `38` |
| Peak aggregate RSS | `1,590.3 MiB` |
| Peak handles | `7,175` |
| Peak threads | `440` |
| CPU | `271.5%` across the sampled tree |
| Minimum available memory | `56 MiB` |

Artifact:

- `tmp/sse-scale-128-memory-breaker.json`

This is a successful safety failure. The harness stopped the run instead of
continuing until the host exhausted memory. It must not be presented as a
128-agent capacity result.

## 8,192-Stream Safety Decision

No 8,192-stream run was started. Before that experiment, free memory was
731.9 MiB. The planned safety margin was roughly 2.5 GiB, based on the observed
growth from smaller runs and the need to leave room for the API, mock provider,
harness, sockets, and operating system.

Starting the run would have violated the resource breaker before producing a
credible capacity measurement. The correct result is:

```text
8,192 streams: not run; insufficient available memory for a safe experiment
```

Do not describe 8,192 as tested, passed, failed, or supported.

## Bugs Found During Stress Work

### Schema version 1 mislabeled degraded runs

The older harness could write `status: "passed"` while also recording
`degradation.degraded: true`. Schema version `2` centralizes status
classification and makes degraded runs exit nonzero.

### Event-loop duration units were multiplied by 100

The harness recorded nanoseconds as milliseconds and then applied a second
conversion. The active and idle event-loop durations were therefore too large
by a factor of 100. The reporting code now keeps the measured values in
milliseconds and reports utilization consistently.

### The first 4,096 run measured provider admission

The mock provider accepted fewer connections than the API opened. The resulting
32 `fetch failed` samples made the application look responsible for a
harness-side bottleneck. Raising the provider and server backlog removed that
contamination from the clean run.

### Windows directory deletion could leave stale cache entries

On Windows, removing a child directory does not always update the parent
directory's `mtimeMs`. A recursive watcher is now used to invalidate directory
cache entries, and `RepositoryService.close()` releases the watcher. This fixed
a correctness bug that the asynchronous cache could otherwise introduce.

### Team fan-out could exhaust host memory

The process-isolated fan-out test showed that many DAG streams multiplied into
too many child processes for this 15.2 GiB host. The resource breaker now stops
on aggregate RSS, process count, handles, and available-memory boundaries.

## Non-Claims

This validation does not prove:

- that 4,096 streams are safe or usable in production;
- that 512 streams are an SLA for other hardware or providers;
- that 8,192 streams were tested;
- that one API process uses all 16 logical CPUs;
- that the synthetic provider represents a real model's latency or quota;
- that team-mode 128-stream fan-out is supported;
- that the application is horizontally scalable;
- that a 30-minute or multi-hour soak has no memory leak;
- that TLS, HTTP/2, a reverse proxy, a remote network, or a container cluster
  will produce the same numbers.

The current production lesson is architectural: one Node event loop can serve
many idle or moderately active streams, but a large DAG fan-out must be bounded
by process and memory budgets. More concurrency is not automatically better
when each stream creates real OS processes.

## Current Follow-Up Work

1. Add a 30-minute soak with the same p99, RSS, handle, and health-timeout
   assertions.
2. Run the frontier sweep against a real provider and record provider quota,
   network, and time-to-first-token separately.
3. Add per-profile team fan-out budgets instead of treating team and solo
   streams as one unit.
4. Repeat the clean 4,096 run after reducing per-stream allocations or moving
   stream fan-out to a process/cluster topology.
5. Run k6 or the SSE harness from a second machine to remove generator
   coupling.
6. Test behind the intended reverse proxy with TLS and HTTP/2.

The next performance claim should require a new artifact and a documented
command. A label in a README is not evidence.
