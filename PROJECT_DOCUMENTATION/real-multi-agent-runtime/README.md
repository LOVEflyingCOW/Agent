# Real Multi-Agent Runtime

> **Historical documentation notice, 2026-12-08:** This folder records the
> earlier sequential process-isolated runtime. The current source of truth is
> [../production-runtime-upgrade/README.md](../production-runtime-upgrade/README.md).
> Its schema version `4`, `35/35` test result, sequential-only graph, and
> statements that leases, replay, resume, retries, and a sandbox were absent
> are historical. The current runtime uses local SQLite schema `11` and
> distributed PostgreSQL schema `5`, parallel bounded DAG execution,
> authenticated workers, durable leases and retries, checkpoint replay and
> resume, and a remote container sandbox. See
> [../production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](../production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md)
> for the current release record.

This folder is the historical source of truth for Tandem's earlier sequential
multi-agent execution model. Older documents describe even earlier stages of
the project and are marked as historical where their claims no longer apply.

## Short Answer To The Main Question

Real multi-agent systems are possible, and Tandem now has one. The live team
path runs four specialist stages in four separate operating-system processes.
They are not four names attached to one prompt.

This does not mean real multi-agent systems are easy to implement well. The
model calls are the simple part. The difficult parts are process lifecycle,
request correlation over IPC, cancellation, parent-side authority, crash
handling, persistence, cleanup, and proving all of it with tests.

The implementation described in this folder is intentionally bounded:
sequential, fixed-graph, local, and auditable. It is more substantial than
prompt personas and less ambitious than the later bounded DAG and distributed
worker runtime.

## What Changed

The earlier implementation displayed several "agents" while one model loop
performed every responsibility. That was role prompting, not a multi-agent
runtime.

The current team path creates four fresh operating-system processes for every
live run:

```text
Parent coordinator process
  |
  +-> Researcher child process
  |     output: evidence brief
  |
  +-> Coder child process
  |     input: request + Researcher handoff
  |     output: implementation report + optional proposal
  |
  +-> Reviewer child process
  |     input: request + Researcher and Coder handoffs
  |     output: findings and ship-or-revise recommendation
  |
  +-> Synthesizer child process
        input: request + all three handoffs
        output: final user-facing answer
```

The parent is a lifecycle controller, not a fifth prompt persona. It creates
workers, authorizes tools, proxies provider calls, writes persistence records,
streams SSE events, cancels work, and cleans up child processes.

## Why This Is Genuinely Multi-Agent

The team path has all of the following properties:

1. Four execution records have four distinct process IDs.
2. Each specialist runs in a separate `child_process.fork()` process.
3. Each child has its own JavaScript heap, model loop, pending-response map,
   abort controller, and lifecycle.
4. A new process is created for each stage and closed before the next stage
   starts.
5. The next stage receives an explicit persisted handoff rather than sharing
   mutable conversation state with the previous stage.
6. Workers do not receive provider API keys, repository objects, database
   handles, or tool schemas.
7. The parent independently enforces each worker's tool authority. A
   compromised child cannot grant itself repository write capability.
8. Three handoff records and four specialist records are persisted and exposed
   through the API, trace UI, and execution graph UI.

The automated test `team runs four process-isolated specialists and persists
their handoffs` proves the four PIDs, execution records, handoff order, and
handoff content.

## What It Is Not

Tandem is not yet a distributed or autonomous agent platform.

- Specialists run sequentially, not in parallel.
- There is no durable lease queue.
- There is no checkpoint and resume after a server crash.
- There are no automatic retries.
- There is no event replay or resumable SSE stream.
- There is no container or OS-level sandbox around generated code.
- SQLite is the local audit store, not a distributed work broker.
- The graph is fixed rather than a planner that creates arbitrary new agents.

These boundaries are intentional. They keep the project small enough to
understand and verify while still demonstrating real process boundaries rather
than fictional prompt personas.

## Competitive Project Level

This is a strong systems-focused portfolio project. It demonstrates process
isolation, request-scoped IPC, capability enforcement, cancellation, crash
handling, persistent execution graphs, SSE event design, and integration
testing.

It is not production-grade distributed orchestration. A reviewer should see
the distinction as engineering honesty, not as a missing marketing feature.

The most convincing claim is:

> Tandem runs a four-stage coding workflow in four isolated child processes.
> The parent owns model credentials, tool execution, persistence, and cleanup.
> Every handoff and specialist execution is recorded.

The claim to avoid is:

> Tandem is a production multi-agent platform that runs autonomous agents in
> parallel and recovers from crashes.

## Architecture Documents

| Document | Question answered |
| --- | --- |
| [01-ARCHITECTURE.md](01-ARCHITECTURE.md) | How does one team request move through the system? |
| [02-DESIGN-DECISIONS.md](02-DESIGN-DECISIONS.md) | Why process isolation instead of prompt personas, threads, queues, or a swarm? |
| [03-PROCESS-ISOLATION.md](03-PROCESS-ISOLATION.md) | What is isolated, what is shared, and what are the limits? |
| [04-IPC-AND-MODEL-BRIDGE.md](04-IPC-AND-MODEL-BRIDGE.md) | What messages cross the parent-child boundary? |
| [05-PERSISTENCE-AND-EVENTS.md](05-PERSISTENCE-AND-EVENTS.md) | How are runs, handoffs, traces, and streams represented? |
| [06-PARAMETERS.md](06-PARAMETERS.md) | Which environment variables and limits control the runtime? |
| [07-BUGS-AND-FIXES.md](07-BUGS-AND-FIXES.md) | Which failures were encountered, and why did they happen? |
| [08-VERIFICATION.md](08-VERIFICATION.md) | Which claims are tested, and what remains untested? |
| [09-LEARNING-PATH.md](09-LEARNING-PATH.md) | How can the project be read and rebuilt mentally? |
| [10-RUN-AND-TROUBLESHOOT.md](10-RUN-AND-TROUBLESHOOT.md) | How is it started and diagnosed? |
| [../CONCURRENCY-AND-SSE-VALIDATION.md](../CONCURRENCY-AND-SSE-VALIDATION.md) | How do repository traversal, stream backpressure, first-token latency, concurrency, and cancellation behave under load? |

## Core Source Files

| File | Responsibility |
| --- | --- |
| [`server/multi-agent-orchestrator.mjs`](../../server/multi-agent-orchestrator.mjs) | Role definitions, DAG, worker lifecycle, parent-side model/tool bridge, persistence, SSE |
| [`server/agent-worker.mjs`](../../server/agent-worker.mjs) | Child process entrypoint, IPC request/response handling, isolated model loop |
| [`server/runtime.mjs`](../../server/runtime.mjs) | Shared bounded model/tool loop and repository tool implementation |
| [`server/app.mjs`](../../server/app.mjs) | Team-versus-solo route selection and runtime composition |
| [`server/migrations.mjs`](../../server/migrations.mjs) | Schema version 4 execution-graph tables |
| [`server/database.mjs`](../../server/database.mjs) | Specialist execution, handoff, tool trace, and run persistence |
| [`src/components/AgentsView.tsx`](../../src/components/AgentsView.tsx) | Truthful execution-graph UI |
| [`server/`](../../server) API test modules (`api-team-dag.test.mjs`, `api-worker-process.test.mjs`, and related suites) | Runtime, authority, crash, cancellation, and persistence tests |
| [`scripts/visual-qa.mjs`](../../scripts/visual-qa.mjs) | Desktop/mobile browser evidence for the execution graph and trace UI |

Continue with [01-ARCHITECTURE.md](01-ARCHITECTURE.md).
