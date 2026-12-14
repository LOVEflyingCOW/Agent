# Design Decisions

> **Historical documentation notice, 2026-12-08:** These decisions describe
> the earlier fixed, sequential process-isolated runtime. The current
> architecture and trade-offs are in
> [../production-runtime-upgrade/README.md](../production-runtime-upgrade/README.md)
> and
> [../production-runtime-upgrade/08-ALTERNATIVES-AND-TRADE-OFFS.md](../production-runtime-upgrade/08-ALTERNATIVES-AND-TRADE-OFFS.md).

## Decision Rule

The project needed a visible division of labor without inventing distributed
infrastructure that the workload did not justify.

The design question was not "which multi-agent framework looks most advanced?"
It was:

> What is the smallest architecture that creates a real execution boundary,
> preserves auditability, and can be understood and tested end to end?

Process isolation met that bar.

## Alternatives Considered

### 1. Prompt-Only Personas

One model call is instructed to behave as a researcher, coder, reviewer, and
synthesizer.

Advantages:

- Simplest implementation.
- Lowest process and latency overhead.
- Easy to run on a small local model context.

Why it was rejected:

- It is not genuinely multi-agent.
- All responsibilities share one context and one failure domain.
- A prompt can blur authority and memory boundaries.
- There are no independent process IDs or execution records to prove the
  claim.
- It becomes difficult to distinguish planning text from actual execution.

This was the original behavior and the user explicitly rejected it.

### 2. Multiple In-Process Agent Objects

The parent creates separate agent objects, contexts, queues, and state inside
one Node.js process.

Advantages:

- Cleaner code organization than one model loop.
- Fast communication.
- Easy to instrument.
- No child-process startup.

Why it was not selected:

- This alternative would still put every agent object in one heap and one
  process failure domain.
- A defect or resource leak in one component can affect all agents.
- Cancellation is cooperative and cannot reliably terminate one bad agent.
- It is too easy to accidentally share credentials, repository handles, and
  mutable state.
- The visible claim would still be weaker than process isolation.

In-process agents are a valid architecture when security isolation is not a
goal and orchestration throughput matters more. They were not the strongest
demonstration for this project.

### 3. Worker Threads

`worker_threads` can provide separate JavaScript execution contexts with lower
startup cost than processes.

Advantages:

- Better CPU parallelism than single-thread event-loop work.
- Shared-memory options.
- Lower overhead.

Why it was not selected:

- Worker threads remain in one operating-system process and failure domain.
- They add shared-memory and transferable-object complexity.
- They do not produce distinct process IDs, which weakens the observable proof.
- The main workload is network I/O and repository tool calls, not CPU-bound
  computation.

Worker threads would be reasonable for CPU-heavy parsers, embedding generation,
or local code analysis. They do not solve the capability-boundary requirement
as clearly as a child process.

### 4. Child Processes With Fork

Each specialist is forked as a fresh Node.js child process and connected with
Node IPC.

Advantages:

- Distinct PIDs and process lifecycles.
- Separate heaps and failure domains.
- Reliable process termination.
- Simple request/response IPC for one active worker at a time.
- Works with the existing Node-only local stack.
- Easy to inspect on Windows and without containers.

Costs:

- Process startup overhead per stage.
- IPC serialization.
- More lifecycle code.
- More failure modes: readiness timeout, child crash, disconnected IPC,
  orphan process, and hanging promise.

Why it was selected:

- The system already has four natural stages and one worker active at a time.
- The workload is low-volume and local.
- It demonstrates an observable, testable boundary.
- The parent can retain all credentials and dangerous capabilities.
- It is a real system, not a framework simulation.

### 5. Distributed Queue and Worker Fleet

The parent would enqueue specialist jobs to Redis, RabbitMQ, SQS, or another
broker. Separate worker services would lease jobs and persist results.

Advantages:

- Horizontal scaling.
- Durable retries and leases.
- Independent deployment.
- Failure recovery.
- Better throughput for many concurrent runs.

Why it was not selected for this iteration:

- It adds a second state authority and consistency problem.
- It requires idempotency, leases, acknowledgements, retries, dead-letter
  handling, and distributed tracing.
- A crashed job must be recoverable without repeating side effects.
- Local development and tests become materially more complex.
- The sequential DAG at that stage did not need horizontal scale.

A queue becomes justified when work must survive a server restart, when many
users need concurrent runs, or when specialist execution time exceeds request
lifecycle expectations.

### 6. A Multi-Agent Framework

An external framework could model agents, tools, state, and graphs.

Why it was not selected:

- The core graph is small enough to implement directly.
- A framework would hide the exact IPC and authority behavior the project
  needs to demonstrate.
- Framework abstractions would add dependency and version risk.
- The project benefits more from explicit contracts and tests than from another
  orchestration layer.

This is not a general rejection of frameworks. A larger graph, human-in-the-loop
pause points, or many tool providers would make a framework more attractive.

### 7. Autonomous Swarm

Agents would create peers, negotiate work, and decide their own topology.

Advantages:

- Expressive behavior.
- Potential for exploratory problem solving.

Why it was rejected:

- Fixed coding workflow has known roles and dependencies.
- Autonomous topology is difficult to audit.
- Agent creation can become unbounded.
- Authority and cost attribution become ambiguous.
- The project would optimize for spectacle rather than reliable software.

A swarm is a poor fit for a product where repository access and code proposals
need deterministic authorization and human approval.

## Why the Parent Owns Tools

Process isolation prevents direct memory sharing, but a child can still make
network requests or access the filesystem if it inherits enough capability.
The runtime therefore limits capabilities structurally:

- Workers do not receive the repository object.
- Workers do not receive SQLite handles.
- Workers do not receive provider credentials.
- Workers receive tool names, not executable tools.
- The parent repeats the role authorization check on every tool request.

This gives defense in depth:

1. The child's local tool loop only offers allowed names.
2. The parent independently verifies the same names.
3. The tool itself applies path containment and protected-file rules.

## Why Workers Do Not Call the Provider Directly

Direct provider calls from workers would be simpler, but would create several
problems:

- API keys would exist in every child environment.
- Provider URLs would be controlled by child configuration.
- Parent cancellation would need another coordination protocol.
- Timeout accounting would be split across processes.
- Request logging and usage attribution would be duplicated.

The model bridge centralizes these concerns in the trusted parent.

## Why Sequential Rather Than Parallel

The graph contains dependencies:

```text
Researcher -> Coder -> Reviewer -> Synthesizer
```

The Coder needs evidence. The Reviewer needs the implementation report. The
Synthesizer needs all three. Running these stages in parallel would produce
stale or contradictory inputs.

A future graph could parallelize only independent nodes, such as:

```text
Researcher A --\
Researcher B ---+-> Coder -> Reviewer -> Synthesizer
Researcher C --/
```

That requires a join contract, partial failure policy, shared budget policy, and
a way to attribute conflicting handoffs.

## Why Persist Every Stage

An aggregate "run completed" row is insufficient to prove multi-agent
execution or diagnose failure. Separate execution and handoff rows provide:

- Role and sequence.
- Distinct PID.
- Input and output evidence.
- Per-specialist usage and tool-call count.
- Explicit producer-to-consumer edges.
- Tool traces linked to the execution that requested them.

SQLite is sufficient for local durable evidence. It is not being used as a
distributed lock or delivery guarantee.

## What Would Change the Decision

The architecture should evolve if one or more of these becomes true:

- A run must survive a server crash and continue automatically.
- Many users need concurrent long-running teams.
- The graph becomes dynamic or user-editable.
- Specialists need to wait for external approvals.
- Independent branches can execute in parallel.
- Tool operations are not idempotent.
- Workers execute untrusted generated code.

Those requirements point toward durable queues, leases, checkpoints,
idempotency keys, resumable streams, and OS or container sandboxing.

Until then, adding that machinery would create more failure modes than product
value.

Next: [03-PROCESS-ISOLATION.md](03-PROCESS-ISOLATION.md).
