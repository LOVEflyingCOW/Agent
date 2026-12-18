# Concurrency And SSE Validation

> **Historical Stage 9 notice, 2026-12-09:** The traversal, SSE, and
> cancellation measurements below remain useful evidence, but this page was
> written against the earlier sequential specialist runtime. Current runtime
> architecture is in
> [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).
> Statements that execution is sequential-only, leases or replay are absent,
> the suite is `35/35`, or no sandbox exists are historical. The current
> runtime uses local SQLite schema version `11` and distributed PostgreSQL
> schema version `5`, bounded parallel DAG execution, durable leases and
> replay, and a fail-closed remote container sandbox. The latest aggregate
> verification discovers 172 backend tests (163 passed, 9 environment-gated
> tests skipped) and passes 26 frontend tests in 5 files. The
> public DAG chat, HTTP resume, incremental replay, frontend graph, and sandbox
> lifecycle evidence is recorded in
> [production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md](production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md).
> Runtime metrics are documented in
> [production-runtime-upgrade/16-METRICS-CONTRACT.md](production-runtime-upgrade/16-METRICS-CONTRACT.md).
>
> **Current stress evidence:** use
> [production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md](production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md)
> for the latest host-specific stream, DAG fan-out, memory-safety, and cleanup
> results, and
> [production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md)
> for the earlier solo-stream frontier. The
> historical `32`-stream normal-goodput envelope and the smaller sweep tables
> below must not be quoted as the current capacity boundary. In the later
> frontier profile, `64` through `512` streams passed the recorded stress
> assertions; `768` was the first degraded level; `4,096` completed only as a
> degraded breaking-point experiment; and `8,192` was not attempted. A passing
> stress level is not an SLA.

Date: 2026-12-07

## Purpose

This document records the historical Stage 9 concurrency work that followed
the initial HTTP capacity sweep. It explains what changed in repository
traversal, Server-Sent Events (SSE), provider streaming, worker cancellation,
and the measurement method used to evaluate an agent product. The current
large-scale evidence is kept separately in
[production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md).

The short conclusion is:

- Raw request QPS is not the primary product metric for a long-lived agent
  stream. Stream event quality, first-token latency, event-loop responsiveness,
  and cancellation cleanup matter more.
- The repository tree path now uses asynchronous filesystem calls and a
  directory-metadata cache. It sustained 399.9 successful requests/second at a
  400 requests/second open-loop target on the 576-file fixture.
- The SSE path now writes complete frames, parses fragmented provider streams,
  forwards Synthesizer deltas immediately, and destroys a response that exceeds
  its buffered-byte limit.
- At this historical stage, the tested normal-goodput envelope was 32
  concurrent SSE streams. At 64 streams, health latency crossed one second. A
  128-stream run completed, but it is a pressure result, not a supported
  normal-capacity claim. The later frontier sweep superseded this envelope for
  current stress reporting.
- The latest quick run reaped the active worker in 65.0 ms. Earlier extended
  runs measured 48.6 ms in the standard case and 62.2 ms under overload, with
  persisted state changed to `cancelled` in every case.

## Why QPS Is Secondary For This Product

An HTTP request-response benchmark asks how many short operations one process
can finish per second. An Agent workspace is different. A normal user may keep
one or more chat streams open for seconds or minutes while the model reasons,
calls tools, and hands work between processes. The user-visible failures are:

- The event loop stops servicing health checks or cancellation while a stream
  produces output.
- Progress events arrive in bursts rather than as work advances.
- The first useful answer character appears only after all prerequisite stages
  finish.
- A cancelled request leaves a child process, database row, or socket active.
- A slow client causes unbounded server-side buffering.

For that workload, useful measurements are:

1. **First-token latency:** time from stream start to the first Synthesizer
   delta, or the first bounded fallback chunk if the provider cannot stream.
2. **Token-event interval p99:** the gap between adjacent token events under
   concurrent streams.
3. **Health latency p99:** a small independent request that proves the same
   event loop is still responsive.
4. **Completion count:** whether all opened streams reached a terminal event.
5. **Events per second:** useful stream output rather than request starts.
6. **Cancellation cleanup time:** time from cancellation request to worker
   exit and persisted terminal state.

QPS remains useful for health, authentication, and other short routes. It is
not a sufficient model for concurrent agent execution.

## Repository Tree Changes

### Asynchronous traversal

`RepositoryService` now performs traversal with `fs.promises` operations:

- `stat` for directory metadata and file size.
- `readdir` with `withFileTypes` for directory entries.
- No synchronous filesystem calls in the recursive tree path.

The traversal is still bounded by the existing maximum entry count and depth.
It ignores protected and binary paths before adding them to the result.

### Directory cache

The cache is keyed by the absolute directory path. Each entry stores:

- The directory `mtimeMs`.
- The sorted child descriptors.
- A last-used timestamp for eviction.

On a request, the service checks the directory metadata. A matching `mtimeMs`
reuses the cached descriptors; otherwise it reads and sorts that directory
again.

The cache does not claim perfect filesystem invalidation semantics. A file edit
normally changes the parent directory metadata on the tested filesystem, but
the cache is an optimization for tree enumeration, not a substitute for file
hash checks when a proposal is applied.

### In-flight coalescing

Concurrent tree requests share one `treeInFlight` promise. If a rebuild is
already running, another caller waits for the same result instead of starting a
second recursive walk over the same repository.

### Generation-based invalidation

Applying a proposal increments `treeCacheGeneration` and clears the directory
cache. A traversal records the generation when it starts. If the generation
changes before the result is returned, the walk restarts with the newer
generation rather than publishing a mix of old and new entries.

### Bounded cache

The cache is pruned to the 5,000 least-recently-used directory entries. Pruning
is explicit and tracked in cache statistics, so a large repository cannot grow
the metadata cache without a bound.

## SSE Framing And Backpressure

`server/sse.mjs` provides `writeSseEvent`. It:

- Rejects writes after a response is destroyed or ended.
- Sanitizes the event name.
- Serializes the data with `JSON.stringify`.
- Writes one complete `event:` and `data:` frame followed by a blank line.
- Checks the response's `writableLength` before and after the write.
- Destroys a client whose buffered output exceeds the configured limit.

The default limit is `1,048,576` bytes. `TANDEM_SSE_MAX_BUFFERED_BYTES` is
clamped to `16,384..67,108,864` bytes.

This is a correctness control as well as a performance control. Without a
bound, a client that stops reading can make the process retain output that can
no longer be delivered. Destroying that response lets the normal disconnect
cancellation path run instead of allowing a hidden memory leak.

Complete-frame writes also prevent a partial event from being confused with a
normal disconnect or a second event.

## Fragmented Provider Streaming

The provider reader handles response bodies that do not align with SSE frames:

- A `TextDecoder` uses `{ stream: true }` so a UTF-8 code point split across
  network chunks is not corrupted.
- A line buffer retains incomplete lines between reads.
- CRLF and LF delimiters are both accepted.
- Multiple `data:` lines are joined into one payload.
- Empty events and `[DONE]` markers are ignored appropriately.
- Finish reason, usage, and streamed tool-call deltas are merged into the final
  assistant message.

Provider deltas are forwarded through `onToken` as soon as they are parsed. The
orchestrator does not wait for the Synthesizer's final message before emitting
the first token event.

Only the Synthesizer requests `stream: true`. Researcher, Coder, and Reviewer
remain ordinary bounded model/tool stages. This is deliberate: the user sees
progress for those stages through agent, task, tool, and handoff events, while
the final answer can use true provider-token streaming.

If a provider does not stream, the final text is split into ordered
18-character chunks. That path is a compatibility fallback, not the preferred
latency path.

## Worker Lifecycle And Cancellation

The live team path runs four actual child processes in sequence:

```text
Researcher -> Coder -> Reviewer -> Synthesizer
```

The parent owns provider credentials, model requests, repository tools,
persistence, cancellation, and cleanup. Each child receives a bounded role
contract and a distinct PID.

On cancellation:

1. The run controller aborts provider requests.
2. The orchestrator sends a graceful `shutdown` message to the active child.
3. It waits up to 500 ms for the child to exit.
4. It sends `cancel` and then escalates to `SIGKILL` only if the child remains
   alive.
5. It waits for worker exit and closes the persisted run and specialist state.

The latest quick run measured 65.0 ms from cancellation to worker exit and
65.1 ms to stream end. Earlier extended runs measured 48.6 ms in the standard
case and 62.2 ms under overload. Every run persisted `cancelled`, not a
successful or generic failed state.

## Measurements

### Repository tree

Fixture: 576 files in 24 directories. Open-loop k6 runs, zero reported
application errors:

| Offered rate | Successful QPS |     p99 |
| -----------: | -------------: | ------: |
|         50/s |           50.0 | 18.1 ms |
|        100/s |          100.0 | 16.5 ms |
|        200/s |          200.0 | 15.8 ms |
|        400/s |          399.9 | 16.9 ms |

A closed-loop run at 100 virtual users measured 1,597.4 QPS with p99 83.3 ms
and zero errors. The API process used 105.1 percent of one core, consistent
with one event loop plus measured sampling overhead.

The older approximate 50 requests/second result was a historical measurement
from a different implementation and test state. It is not a controlled A/B
comparison, so the correct claim is that the current version measured 399.9
successful requests/second at a 400/s target, not that the change caused an
exact eightfold multiplier.

### Concurrent SSE streams

Latest quick sweep:

| Streams | Completed | First token p99 | Token interval p99 | Health p99 | Events/s |
| ------: | --------: | --------------: | -----------------: | ---------: | -------: |
|       8 |       8/8 |        609.0 ms |            32.8 ms |    28.8 ms |    286.5 |
|      16 |     16/16 |      1,057.3 ms |            34.6 ms |    77.2 ms |    469.7 |
|      32 |     32/32 |      2,283.0 ms |            69.3 ms |   363.5 ms |    645.1 |
|      64 |     64/64 |      5,236.1 ms |            55.3 ms | 1,024.6 ms |    720.4 |

Earlier higher-pressure sweep:

| Streams | Completed | First token p99 | Token interval p99 | Health p99 | Events/s |
| ------: | --------: | --------------: | -----------------: | ---------: | -------: |
|      64 |     64/64 |      5,718.9 ms |            55.5 ms | 1,053.0 ms |    668.4 |
|      96 |     96/96 |      9,857.2 ms |            71.4 ms | 1,474.5 ms |    633.0 |
|     128 |   128/128 |     15,668.6 ms |           112.3 ms | 1,884.9 ms |    556.4 |

Interpretation:

- At this historical stage, 32 concurrent streams was the tested
  normal-goodput envelope.
- In this historical sweep, degradation began at 64 streams because independent
  health-request p99
  crosses one second even though all streams complete.
- 96 and 128 streams prove bounded completion under pressure. They are not a
  supported normal-capacity claim.
- First-token latency in that earlier graph was dominated by three prerequisite
  model stages. Progress events arrived earlier. A streaming Synthesizer could
  not make the first final token appear before its upstream handoffs existed.
- The token interval is a better event-loop health signal than aggregate QPS.
  At 128 streams its p99 rises to 112.3 ms, which is visible to a user even
  though the run eventually finishes.

### Cancellation

| Run                  | Worker reaped | Persisted state |
| -------------------- | ------------: | --------------- |
| Latest quick run     |       65.0 ms | `cancelled`     |
| Earlier standard run |       48.6 ms | `cancelled`     |
| Earlier overload run |       62.2 ms | `cancelled`     |

The overload result is included because cleanup must remain bounded when the
process is already busy. It does not imply that cancellation is always under
100 ms on a loaded production host.

## Reproduction

Run these commands from the project root with native PowerShell:

```powershell
node --version
node --check scripts\stress-api.mjs
node --check scripts\sse-capacity.mjs
npm.cmd test
npm.cmd run build
npm.cmd run bench:sse:quick
```

Full SSE pressure sweep:

```powershell
npm.cmd run bench:sse
```

Repository tree open-loop sweep:

```powershell
node scripts\stress-api.mjs --profile=quick --duration-seconds=10 --levels=100 --endpoints=tree --open-loop-rates=50,100,200,400 --open-loop-endpoint=tree
```

The tree and SSE harnesses create temporary data and should not be pointed at a
production database. Capacity runs disable the normal request limiter only in
their isolated test process; the normal limiter is verified separately.

## Evidence

Local raw evidence:

- `tmp/stress-result.json`
- `tmp/stress-result-before-tree-cache.json`
- `tmp/sse-capacity-full.json`
- `tmp/sse-capacity-128.json`
- `tmp/sse-capacity-result.json`

These are local benchmark artifacts, not production telemetry. They are useful
for reproducing a claim on this machine, not for promising capacity on another
host, network, provider, or deployment topology.

## Why Clustering Was Deferred At That Stage

Using multiple cores is a reasonable future direction, but adding Node
`cluster`, PM2 replicas, or worker threads now would make correctness harder
before the shared ownership model existed.

The state at that historical stage was intentionally local to one parent
process:

- SQLite ownership is process-local.
- Rate-limit counters are process-local.
- Active-run and cancellation registries live in one parent.
- A cancel request could reach a different cluster worker than the one that
  owns the child process.
- A tool request and its persisted trace are tied to the active execution.

Alternatives considered:

- **`worker_threads`:** less process isolation and does not solve shared run
  ownership or cancellation routing.
- **Node `cluster`:** would duplicate state unless the rate limiter, run
  registry, and cancellation path moved to shared infrastructure.
- **PM2 or multiple replicas:** same shared-state problem plus a new routing
  contract.
- **External queue and worker fleet:** the right later architecture, but it
  needs leases, idempotency, retry policy, checkpointing, and a durable event
  log first.

The present choice is one bounded runtime with an asynchronous event loop. The
next scaling step should be a shared run store and worker lease protocol, not
an uncontrolled fork of the existing process.

## Limitations

- The measurements are from one Windows host and loopback networking.
- The model inference path was not capacity-tested against a remote provider.
- The 576-file fixture does not represent a very large monorepo.
- The provider streaming path depends on the provider honoring the
  OpenAI-compatible delta format.
- The SSE stream was not resumable and had no event replay cursor at that stage.
- The tests do not prove a 30-minute soak or the absence of slow leaks.
- No Node cluster, worker fleet, or OS sandbox was running at that stage.
- A local child process could still see files and network access available to
  the OS account; the parent's tool boundary was not an OS-level sandbox.
- The later durable-runtime upgrade added a fail-closed container sandbox for
  remote workers. Local specialists remain process-isolated rather than
  container-sandboxed.

## Related Documents

- [PERFORMANCE-AND-STRESS.md](PERFORMANCE-AND-STRESS.md)
- [production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md)
- [IMPLEMENTATION_LOG.md](IMPLEMENTATION_LOG.md)
- [real-multi-agent-runtime/03-PROCESS-ISOLATION.md](real-multi-agent-runtime/03-PROCESS-ISOLATION.md)
- [real-multi-agent-runtime/05-PERSISTENCE-AND-EVENTS.md](real-multi-agent-runtime/05-PERSISTENCE-AND-EVENTS.md)
- [real-multi-agent-runtime/06-PARAMETERS.md](real-multi-agent-runtime/06-PARAMETERS.md)
- [real-multi-agent-runtime/08-VERIFICATION.md](real-multi-agent-runtime/08-VERIFICATION.md)
