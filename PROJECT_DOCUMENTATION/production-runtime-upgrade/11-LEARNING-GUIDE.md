# Learning Guide

## Goal

The goal is not to memorize this repository. It is to be able to explain,
trace, test, and modify the runtime without relying on a generic claim that an
AI built it.

The useful ownership questions are:

- Where does a request become durable?
- What owns authority at each boundary?
- Which process can execute code?
- Which value is a fallback, ceiling, or persistence clamp?
- What happens when a worker disappears?
- What does replay actually restore?
- Which parts remain single-host?

## Reading Order

### Pass 1: Product and Request Shape

Read:

1. `README.md` at the project root.
2. `server/app.mjs` route registration.
3. `server/validation.mjs` request schemas.
4. `server/runtime.mjs` model/tool loop.

Questions:

- How does a browser session become a workspace identity?
- Where are provider credentials resolved?
- What makes a request a normal chat versus a task graph?
- Which limits are enforced before execution?

### Pass 2: Graph Validation

Read `server/task-graph.mjs`.

Trace:

1. input object validation;
2. node normalization;
3. dependency merge;
4. unknown endpoint rejection;
5. self-edge rejection;
6. cycle detection;
7. topological order;
8. depth calculation;
9. concurrency, timeout, attempt, and input clamps.

Questions:

- Why can a graph be deterministic without preserving caller node order?
- Why is a role not a dependency?
- What happens when both `dependsOn` and `edges` are supplied?
- Which concurrency value is used if the request omits it?

### Pass 3: Persistence and Claims

Read:

1. `server/database.mjs` workflow creation.
2. `server/database.mjs` claim transaction.
3. `server/database.mjs` heartbeat and failure transitions.
4. `server/migrations.mjs` task, attempt, edge, event, and worker tables.

Questions:

- Why is `BEGIN IMMEDIATE` used?
- Which row is selected by a claim?
- What prevents two workers from claiming the same task?
- Why is only the lease-token hash stored?
- Which columns form the effective ready-task index?

### Pass 4: Local Execution

Read:

1. `server/task-runtime.mjs`.
2. `server/multi-agent-orchestrator.mjs`.
3. `server/agent-worker.mjs`.

Questions:

- Which process owns provider credentials?
- Who validates a tool request?
- How is dependency output passed to a child?
- How does cancellation reach the child?
- What is the difference between ready timeout and specialist timeout?

### Pass 5: Distributed Workers

Read:

1. `server/worker-api.mjs`.
2. `scripts/remote-worker.mjs`.
3. `server/worker-api` tests.
4. `server/remote-worker.test.mjs`.

Questions:

- How does registration return a bearer token?
- Where is the token hash stored?
- What does `204` mean on claim?
- Why do stale token operations return `409`?
- Why must a worker register with `sandbox: container`?

### Pass 6: Sandbox

Read:

1. `server/sandbox.mjs`.
2. `scripts/remote-worker.mjs` task execution.
3. `server/sandbox.test.mjs`.

Questions:

- What happens when Docker and Podman are both absent?
- Why is `--pull=never` used?
- Why is the repository read-only?
- How are stdout and stderr bounded?
- Why is this not an unrestricted code-generation terminal?

### Pass 7: Replay and Resume

Read:

1. `server/database.mjs` event append.
2. `server/database.mjs` workflow detail and event page.
3. `server/database.mjs` resume and cancel.
4. `server/durable-runtime.test.mjs`.

Questions:

- Why is the replay cursor exclusive?
- Which task outputs survive resume?
- What happens to a task with exhausted attempts when reopened?
- Why does a live lease block resume?
- Why is durable replay not deterministic token replay?

## Request Trace: Chat With a Task Graph

This is the most useful end-to-end trace.

```text
Browser POST /api/chat
  -> session authentication
  -> CSRF and rate limit
  -> Zod request validation
  -> options.taskGraph normalization
  -> provider readiness and role model resolution
  -> create durable agent workflow
  -> persist nodes and edges
  -> append workflow.started
  -> start durable runner
  -> claim ready task with BEGIN IMMEDIATE
  -> create attempt and lease token
  -> append task.started
  -> execute local child or wait for remote worker
  -> complete/fail with fenced token
  -> persist output/error
  -> refresh checkpoint
  -> append task.completed/task.failed
  -> unblock dependents
  -> repeat until terminal workflow state
  -> stream SSE events and final answer
```

Find the boundary for each step:

| Step | Authority |
| --- | --- |
| Session | Auth middleware |
| Request shape | Zod validation |
| Graph semantics | Task graph normalizer |
| Durable truth | SQLite transaction |
| Task ownership | Attempt lease |
| Execution | Child process or remote sandbox |
| Event order | Per-workflow sequence |
| Browser display | SSE consumer |

If you can explain which layer can reject or override a value, you understand
the request path.

## Request Trace: Worker Claim

```text
Remote worker starts
  -> GET /me with bearer token
  -> verifies identity and sandbox capability
  -> POST /heartbeat
  -> POST /tasks/claim
  -> server opens BEGIN IMMEDIATE
  -> selects eligible queued task by workspace and role
  -> verifies dependencies
  -> creates attempt
  -> generates 32-byte token
  -> stores token hash and lease expiry
  -> marks task running
  -> appends task.started
  -> returns 201 with task and raw token
```

The worker uses the raw token only for that attempt. It should not store it in
logs. If the lease expires, a later completion with that token is rejected.

## Request Trace: Resume

```text
Owner POST /resume
  -> workspace-scoped workflow lookup
  -> status eligibility
  -> expire stale leases
  -> reject if any live lease remains
  -> reopen only interrupted/failed tasks
  -> preserve completed tasks
  -> append workflow.resumed
  -> start claim loop
```

The key correctness idea is that resume does not mint a second owner while the
first owner can still mutate the task.

## Request Trace: Cancel

```text
Owner POST /cancel
  -> workspace-scoped transaction
  -> terminal-state check
  -> expire or fence active ownership
  -> mark eligible tasks cancelled
  -> append task/workflow cancellation events
  -> signal local work
  -> leave stale remote attempts unable to commit
```

The operation must remain idempotent because users, browser retries, and
timeouts can call it more than once.

## Architecture Trade-offs To Explain

### Durable Graph Versus Prompt List

A prompt list hides order inside model behavior. A graph stores order and
fan-out as data. The graph is inspectable before execution and replayable after
it.

### Lease Versus No Lease

A lease adds complexity, but it is the mechanism that prevents a task from
being permanently orphaned or committed by a stale owner.

### SQLite Versus PostgreSQL

SQLite is appropriate for a single-host control plane because it provides one
transactional truth with little operational overhead. It is not the final
answer for multi-host high availability.

### Container Sandbox Versus Host Child

Container execution costs startup time and requires Docker or Podman, but it
creates a stronger boundary for code that is not trusted. Local specialists are
not given arbitrary host execution tools.

### State Replay Versus Token Replay

State replay restores committed task facts. It does not recreate model
sampling. Anyone who claims deterministic model replay from this code has not
traced the provider boundary.

## Bug Lessons

### A Validation Agreement Is a Runtime Contract

Attachment-only chat failed because two validators disagreed. The fix was not a
UI special case; it was one effective content rule.

### A Fake Agent Is a Product Claim Problem

Prompt personas can be useful, but calling them independent agents is
misleading if they share one execution identity. Process boundaries,
handoffs, and tests make the claim honest.

### Lifecycle Bugs Look Like Hangs

Most child-worker bugs were not model bugs. They were missing terminal
settlement, repeated close, or cleanup races. Every lifecycle promise needs an
exit/error/timeout path.

### Caches Need Invalidation as Much as Hits

The repository tree cache improved responsiveness only after in-flight
coalescing and generation invalidation prevented stale scans.

### Backpressure Is Correctness

An unbounded SSE buffer is not merely a performance problem. A slow client can
turn server memory into an availability incident.

### Documentation Can Be a Defect Surface

Wrong event names and stale schema claims are dangerous in an integration
project. Public contracts must be audited against code.

## Ownership Exercises

These are ordered from reading to modification. They are local exercises and do
not need to be deployed.

### Exercise 1: Trace a Node

Pick `inspect-api` from the graph example. Find:

- normalized node row;
- dependency edge;
- claim method;
- attempt row;
- event sequence;
- checkpoint entry;
- downstream dependency payload.

Write the answer using file and line references.

### Exercise 2: Change a Limit

Choose graph depth. Raise the environment variable, construct a graph just over
the new depth, and explain:

- where validation rejects it;
- why no database row is created;
- what test proves the boundary.

### Exercise 3: Break the Graph

Add a test-only cycle between two nodes. Confirm the request fails before
persistence. Then add an unknown edge endpoint and compare the error path.

### Exercise 4: Force a Stale Worker

Create a fake attempt, expire its lease, start a new attempt, and try to
complete with the old token. Verify HTTP `409` and no task output mutation.

### Exercise 5: Resume Safely

Create a workflow with one completed and one failed task. Resume it. Verify the
completed task is not claimed again and the failed task receives a new attempt.

### Exercise 6: Cancel Twice

Call cancel twice. Explain why the second call is a no-op or terminal success
rather than a duplicate event transition.

### Exercise 7: Sandbox Failure

Set `TANDEM_SANDBOX_RUNTIME=definitely-not-a-runtime`. Confirm the worker fails
closed and never calls the host executor.

### Exercise 8: Event Audit

Generate a retryable failure. Confirm the event sequence contains:

```text
task.started
task.failed(exhausted=false, retryDelayMs=...)
task.started
```

and not a nonexistent `task.retry_scheduled`.

### Exercise 9: SSE Pressure

Open several long streams while a repository tree request runs. Measure:

- event interval;
- first visible token;
- health latency;
- cleanup after cancellation.

Do not report raw request QPS as the sole result.

### Exercise 10: Write a Migration

Add a nullable task priority column with an index. Explain:

- migration ordering;
- old row behavior;
- claim query impact;
- how to roll back without losing task rows.

Implement it only in a branch with tests.

## Source Reading Map

| Concern | Primary files |
| --- | --- |
| HTTP routes and auth | `server/app.mjs`, `server/auth.mjs` |
| Request schema | `server/validation.mjs` |
| Model/tool loop | `server/runtime.mjs`, `server/provider.mjs` |
| Graph semantics | `server/task-graph.mjs` |
| Durable runner | `server/task-runtime.mjs` |
| SQLite truth and leases | `server/database.mjs`, `server/migrations.mjs` |
| Worker API | `server/worker-api.mjs` |
| Worker executable | `scripts/remote-worker.mjs` |
| Container boundary | `server/sandbox.mjs` |
| Local specialist processes | `server/multi-agent-orchestrator.mjs`, `server/agent-worker.mjs` |
| SSE framing | `server/sse.mjs` |
| Repository tools | `server/repository.mjs` |
| Verification | `server/*.test.mjs`, `scripts/visual-qa.mjs` |

## Provenance

This project is original integration work. It uses:

- open-source libraries such as Express, React, Vite, and Zod;
- Node standard APIs for HTTP, child processes, IPC, SQLite, and crypto;
- Docker or Podman command-line interfaces;
- public OpenAI-compatible provider APIs;
- documentation and an attached learning reference;
- AI assistance during implementation and documentation.

Using a library or public protocol is not copying the application. The
project-specific work is the integration: graph validation, execution model,
worker protocol, fencing, replay, resume, sandbox wrapper, routes, tests, and
the explanations in this folder.

The honest ownership claim is not "every token was typed without help." It is:

> I can trace the design, explain the trade-offs, reproduce the tests, identify
> the remaining boundaries, and change the code without treating it as a black
> box.

If that sentence is not yet true, the exercises above are the path to making
it true.

Next: [12-WINDOWS-RUNBOOK.md](12-WINDOWS-RUNBOOK.md).
