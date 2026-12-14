# Alternatives and Trade-offs

## Decision Summary

Tandem moved from prompt-level role simulation to a durable, bounded task graph
executed by independent workers. The design is deliberately conservative:

- durable state before clever scheduling;
- explicit graph edges before free-form agent conversation;
- lease fencing before automatic retries;
- container execution before arbitrary host code;
- a single-host SQLite authority before a distributed database.

Each choice gives up something. This page records those costs so the current
architecture is not mistaken for the only possible one.

## Sequential Persona Prompting

The simplest "multi-agent" design is one model loop with several role prompts:

```text
Researcher prompt -> Coder prompt -> Reviewer prompt -> Synthesizer prompt
```

### Advantages

- smallest implementation;
- no IPC or process lifecycle;
- easy to demo;
- one model connection and one failure domain.

### Costs

- the "agents" share one context and one execution identity;
- role output boundaries are not enforceable;
- one runaway loop affects every role;
- there is no independent PID, attempt, lease, or execution record;
- the product can accidentally claim multi-agent behavior it does not have.

Tandem retains role prompts, but each live specialist runs in a child process
with parent-owned tool authority and persisted execution metadata. Prompt text
still influences behavior. Process and persistence make the division of labor
observable.

## Fixed Sequential Process Pipeline

Tandem already has a fixed process pipeline:

```text
Researcher -> Coder -> Reviewer -> Synthesizer
```

Each stage is a separate child process. This is a real division of labor.

### Advantages

- simpler than a graph;
- deterministic stage order;
- straightforward progress UI;
- bounded number of workers;
- easy to test handoffs.

### Costs

- no true fan-out for independent research;
- every join is hard-coded;
- a slow stage blocks the entire tail;
- adding conditional branches turns the code into a graph anyway;
- the request cannot describe a different topology.

The durable graph is the general path for request-defined work. The fixed
pipeline remains useful as a known workflow and as a compatibility path.

## Free-Form Agent Chat

Another design lets agents send arbitrary messages to each other and decide who
speaks next.

### Advantages

- flexible exploration;
- can react to unexpected findings;
- resembles human group chat;
- no topology must be declared up front.

### Costs

- loops are easy to create;
- message schemas drift;
- causality is hard to reconstruct;
- fan-out and joins are implicit;
- cancellation must chase an unbounded set of peers;
- cost and latency are difficult to bound;
- security review becomes a distributed conversation problem.

The current design permits dynamic topology, but topology is bounded data with
validated nodes and edges. It is not unrestricted recursive agent creation.
If a planner is added later, its output should still pass the same graph
validator.

## In-Memory Queue

An in-memory queue is often enough for a single process:

```js
const ready = [];
ready.push(task);
```

### Advantages

- very low overhead;
- trivial implementation;
- fast local scheduling;
- easy unit tests.

### Costs

- queued work disappears on restart;
- another process cannot inspect or claim the queue safely;
- no durable attempt history;
- an in-memory queue lacked a durable event cursor;
- no operator view after a crash;
- backpressure and memory growth become process-local concerns.

Tandem instead persists workflows, tasks, edges, attempts, events, and
checkpoints in SQLite. This is slower per operation but supports restart
recovery and inspection.

## Queue Without Leases

A durable queue can still be wrong if claiming a row means "mark it running and
hope the worker finishes."

### Advantages

- fewer fields and transitions;
- simpler worker protocol;
- no token generation.

### Costs

- a worker crash leaves rows running forever;
- stale workers can report late results;
- retrying may run the same task twice with no fencing;
- operators cannot distinguish active work from abandoned work;
- cancellation and resume race with worker completion.

The current implementation uses attempts, lease expiry, heartbeat, and a random
token. SQLite stores only the token hash. Completion and failure require the
live token, so a stale worker cannot overwrite the new owner's result.

## Broad Row Locks

One possible claim algorithm is:

```text
lock every queued task
scan all candidates
choose one
unlock
```

### Advantages

- conceptually obvious;
- easy to reason about in a transaction;
- may be acceptable for tiny queues.

### Costs

- blocks unrelated claims;
- increases lock duration as the queue grows;
- makes worker polling interfere with completion;
- can starve work in SQLite under contention;
- turns a queue into a global serialization point.

Tandem performs a short `BEGIN IMMEDIATE` transaction and a targeted claim
against eligible rows. A dedicated ready-task index reduces scans. All claims
still serialize through SQLite, which is an honest single-host boundary.

## Host Subprocess Execution

Running generated code in a host child process is the easiest way to execute a
task.

### Advantages

- no container runtime dependency;
- easier file access;
- faster startup;
- simpler debugging on Windows.

### Costs

- generated code inherits host capabilities;
- repository read/write policy depends on application logic;
- environment variables may leak;
- temporary files can persist;
- CPU, memory, and PID limits are weak or absent;
- a bug can damage the developer workspace.

Tandem's remote worker refuses to run without a container sandbox. The
container has no network, a read-only repository mount, dropped capabilities,
no-new-privileges, a non-root UID/GID, resource limits, and bounded output.

The local specialist path is different: it uses forked Node processes, an
environment allowlist, parent-side tool authorization, and cancellation. It is
process-isolated, not container-sandboxed. The documentation must not blur
those boundaries.

## Worker-Held Provider Credentials

Distributed workers could call the model provider directly by receiving the API
key.

### Advantages

- simple worker code;
- provider calls run close to the worker;
- no provider proxy service.

### Costs

- credentials spread to every worker;
- a compromised container gains provider access;
- key rotation becomes fleet-wide;
- per-workspace policy is difficult;
- provider spend controls are harder to centralize.

Tandem keeps provider credentials on the API server. A remote worker receives
task data, dependency output, and a lease token. If workers must make model
calls, the next production step is a narrowly scoped provider gateway, not
credential distribution.

## Deterministic Token Replay

Durable events could be extended to record every provider request and token
for exact replay.

### Advantages

- strongest debugging reproduction;
- possible exact side-effect audit;
- model behavior can be compared byte-for-byte.

### Costs

- large storage volume;
- provider nondeterminism may remain even with the same prompt;
- secrets and sensitive content spread into event storage;
- external tools and time-dependent inputs still need recording;
- it creates a promise of reproducibility that is difficult to keep.

Tandem implements durable state replay and checkpoint resume. It does not claim
deterministic model replay. A workflow can show what was committed and resume
incomplete work without pretending a future model call will produce identical
text.

## SQLite Versus Redis and PostgreSQL

### Current: SQLite WAL

Advantages:

- one file and one transactional authority;
- easy local setup;
- durable tables for auth, workspace state, workflows, attempts, events, and
  proposals;
- strong enough for a single-host control plane.

Costs:

- writes serialize;
- `BEGIN IMMEDIATE` claims are a throughput ceiling;
- no replicated high availability;
- not a multi-host queue;
- backup and retention are operator responsibilities.

### Redis-Backed Queue

Potential advantages:

- fast multi-process claims;
- TTL and stream primitives;
- established worker patterns;
- horizontal queue consumers.

Costs:

- another service to operate;
- persistence and replication semantics must be chosen;
- workflow truth may become split between SQLite and Redis;
- fencing and idempotency are still application problems;
- replay needs a separate durable store.

Redis would make sense after the control plane moves beyond one host and the
team accepts the operational burden. It is not a free scalability button.

### PostgreSQL Plus a Queue

Potential advantages:

- multi-host transactional truth;
- mature backup and replication;
- row locking and indexing at larger scale;
- separate queue workers and API replicas.

Costs:

- migration and operational work;
- network failure becomes part of every transaction;
- still needs lease and idempotency design;
- still needs artifact storage and provider gateway decisions;
- distributed deployment increases security surface.

PostgreSQL is the likely next authority when the product needs multiple API
instances or availability beyond one machine. The graph, task, attempt, and
event contracts should remain stable across that migration.

## Present Architecture Decision

The current combination is appropriate because it improves correctness before
scale:

1. A validated graph gives explicit causality.
2. Durable rows and events survive process restarts.
3. Attempts and leases prevent silent duplicate ownership.
4. Child processes provide real specialist separation.
5. Remote workers add a container boundary.
6. SQLite keeps the first deployment inspectable.

The main accepted cost is a single-host control plane. The main unverified
cost is a real container run on the target Docker or Podman installation.

## When To Change The Decision

Change the queue authority when one of these becomes true:

- more than one API server must claim work;
- one host cannot sustain required worker throughput;
- availability requirements exceed a single SQLite disk;
- operational data must fail over between machines;
- retention or event volume no longer fits one database file.

Change the execution boundary when generated code needs write access, external
network access, or hardware devices. Those are distinct capabilities and
should be added one at a time with explicit policy.

Change the replay model when exact provider reproduction is a real product
requirement. Do not add token recording merely to make a stronger demo claim.

Next: [09-BUG-HISTORY.md](09-BUG-HISTORY.md).
