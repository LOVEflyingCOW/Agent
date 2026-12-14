# DAG and Dynamic Topology

## What Changed

The earlier specialist path used a fixed sequence:

```text
Researcher -> Coder -> Reviewer -> Synthesizer
```

That is a real multi-process pipeline, but it is not a runtime-defined
topology. The new path accepts a graph as request data, validates it, persists
it, and executes any independent branches whose dependencies are satisfied.

The graph can change:

- node count;
- node roles;
- dependency edges;
- task titles and inputs;
- retry count;
- retry delay;
- task timeout;
- graph concurrency.

The change is bounded by server limits. "Dynamic" does not mean unlimited
recursive planning.

## Graph Contract

```json
{
  "name": "Release review",
  "key": "release-review",
  "version": 1,
  "maxConcurrency": 3,
  "nodes": [
    {
      "key": "inspect-api",
      "role": "researcher",
      "title": "Inspect the API surface",
      "input": {
        "scope": "server/app.mjs"
      },
      "maxAttempts": 2,
      "retryDelayMs": 1000,
      "timeoutMs": 120000
    },
    {
      "key": "inspect-ui",
      "role": "researcher",
      "title": "Inspect the chat UI",
      "input": {
        "scope": "src"
      }
    },
    {
      "key": "write-fix",
      "role": "coder",
      "title": "Implement the fix",
      "dependsOn": ["inspect-api", "inspect-ui"]
    },
    {
      "key": "review-fix",
      "role": "reviewer",
      "title": "Review the fix",
      "dependsOn": ["write-fix"]
    },
    {
      "key": "summarize",
      "role": "synthesizer",
      "title": "Summarize the result",
      "dependsOn": ["review-fix"]
    }
  ],
  "edges": [
    ["inspect-api", "write-fix"],
    ["inspect-ui", "write-fix"]
  ]
}
```

`dependsOn` and `edges` are merged. An edge is a directed dependency from
`from` to `to`.

## Node Roles

The supported roles are:

- `researcher`
- `coder`
- `reviewer`
- `synthesizer`

Role determines the specialist prompt, allowed repository tools, role-specific
model override, and presentation label. It does not override graph
dependencies. A `coder` task still waits for its declared dependencies.

## Validation Pipeline

`normalizeTaskGraph` performs the following sequence:

1. Require an object input.
2. Require a non-empty graph name.
3. Validate the graph key pattern or fall back to `dynamic`.
4. Clamp graph version to `1..100000`.
5. Clamp graph concurrency to `1..maxConcurrencyLimit`, default 4.
6. Require a non-empty node array.
7. Reject graphs above the node limit.
8. Validate each node key, role, title, dependencies, timeout, and attempts.
9. Reject duplicate node keys.
10. Normalize edges from arrays or edge objects.
11. Reject unknown edge endpoints and self-edges.
12. Apply per-node dependency limits.
13. Topologically sort nodes.
14. Reject cycles when the sorted count is shorter than the node count.
15. Compute depth from dependencies.
16. Reject graphs above the depth limit.
17. Store dependencies sorted and sequence in topological order.

The output graph is deterministic for a given valid input except for values
that are explicitly normalized to defaults.

## Default Limits

| Limit | Default | Environment hard clamp |
| --- | ---: | ---: |
| Nodes | 32 | 128 |
| Depth | 12 | 32 |
| Dependencies per node | 12 | 32 |
| Graph concurrency | fallback 4; environment ceiling 8 | environment maximum 64; SQLite persistence clamp 32 |
| Task timeout minimum | 1,000 ms | fixed |
| Task timeout maximum | 600,000 ms | fixed |
| Attempts | fallback 1; environment ceiling 5 | environment maximum 10; SQLite persistence clamp 5 |
| Retry delay | fallback 1,000 ms; environment ceiling 60,000 ms | environment maximum 300,000 ms; SQLite persistence clamp 60,000 ms |
| Task input | 120,000 characters | fixed |

The four concurrency values have different jobs:

- `4` is the normalized fallback when a graph omits `maxConcurrency`.
- `8` is the default ceiling applied by `createTaskGraphLimits()`.
- `64` is the highest value an environment setting may select.
- `32` is the independent persistence clamp in `createAgentWorkflow()`.

The same distinction explains attempts and retry delay. Public graph validation
may accept up to the environment maximum, but SQLite stores at most 5 attempts
and a 60,000 ms retry delay. Operators should treat the persistence values as
the effective durable contract unless those clamps are deliberately changed.
The environment can lower these limits but cannot raise them above the source
maximum.

## Task State Machine

```text
queued
  |
  | claim and lease
  v
running
  | \
  |  \ failure with attempts left
  |   v
  |  queued (available_at delayed)
  |
  | success
  v
completed

running -- final failure --> failed
running -- lease expiry ---> queued or failed
queued/running -- cancel --> cancelled
queued -- dependency failed --> failed ("blocked")
```

Only `queued` tasks are claimable. A queued task is ready only if all inbound
dependencies are `completed`.

## Parallelism

Suppose the graph is:

```text
        +-> inspect-api --+
start --+                  +-> write-fix -> review -> summarize
        +-> inspect-ui ---+
```

With concurrency 3, the two inspection tasks can run at the same time. The
coder cannot be claimed until both inspection tasks are completed.

Parallelism is enforced twice:

- the runner stops claiming when active local work reaches graph concurrency;
- the database allows only one claim per task row under a transaction.

Remote workers add a third source of competition: multiple workers may poll
the same workspace. They can claim different ready tasks, but the transaction
prevents two workers from claiming the same task.

## Dependency Handoff

The claim result includes dependency data:

```json
{
  "dependencies": [
    {
      "key": "inspect-api",
      "role": "researcher",
      "output": {
        "findings": "..."
      },
      "error": null
    }
  ]
}
```

Dependencies are ordered by their original topological sequence. The task
prompt includes the producer role and the dependency output. This is a
structured handoff, not shared mutable memory between child processes.

## Output Normalization

The durable output is JSON:

- an object is preserved as an object;
- an array or primitive becomes `{ "output": value }`;
- plain text becomes `{ "output": "text" }`;
- empty executor output becomes `{}`.

This gives downstream tasks a consistent shape and prevents an accidental
string from breaking object access.

## Dynamic Topology Without Magical Autonomy

There are two possible meanings of "dynamic agents":

### Bounded graph construction

A trusted layer or model produces a graph from a request. The runtime
validates, persists, and executes it. This is what the current implementation
does.

### Unrestricted recursive planning

An agent can create and execute arbitrary new agents indefinitely, with no
fixed graph limit. This is not implemented.

The current choice is deliberate:

- graph shape is inspectable before execution;
- limits prevent runaway fan-out;
- cycles are rejected before persistence;
- retries and timeouts are explicit;
- the operator can inspect a workflow after the fact.

If a future version adds automatic planning, it should produce a graph through
the same validation boundary and preserve a human-readable plan.

## Why a DAG Instead of a Prompt List

A prompt list cannot express fan-out, joins, or independent branches cleanly.
A DAG can express:

- two research branches in parallel;
- a join before implementation;
- a review that depends on one change;
- a synthesis that depends on multiple results;
- different retry policies per node.

The DAG is also durable. A process restart can reconstruct readiness from
`agent_tasks` and `agent_task_edges` rather than relying on an in-memory list.

## Why a DAG Instead of Free-Form Agent Chat

Free-form agent-to-agent messages are difficult to audit and easy to loop.
The DAG gives each handoff a schema, a producer, a consumer, and an event
sequence.

The model still has role instructions, but the runtime controls who can run,
when they can run, how many attempts they get, and what output reaches the
next node.

## Security Considerations

- Node keys are lower-case identifiers with a fixed pattern.
- Roles are allowlisted.
- Graph input is bounded.
- Explicit edges cannot reference unknown nodes.
- Cycles are rejected.
- The graph cannot choose arbitrary model provider credentials.
- A remote worker cannot claim a role outside its registration.
- A worker cannot claim a task in another workspace.
- A graph does not grant a new operating-system capability.

## Tests to Read

Start with:

```text
server/durable-runtime.test.mjs
server/api.test.mjs
server/remote-worker.test.mjs
```

Look for:

- cycle rejection;
- unknown dependency rejection;
- limits;
- ready-task ordering;
- parallel claims;
- retry and exhaustion;
- blocked dependents;
- workspace isolation;
- replay after resume.

## Exercises

1. Draw the graph from the example and identify all tasks that can run when
   concurrency is 2.
2. Add a third research branch and predict claim order.
3. Remove the join dependency and explain why the coder may start too early.
4. Create a cycle in a test-only request and confirm the request is rejected.
5. Set concurrency above the limit and verify it is clamped.
6. Change a node timeout and trace where the value is persisted.
7. Explain why a completed dependency's output is copied into the claim
   result instead of read from child-process memory.

## Common Mistakes

- Treating `maxConcurrency` as global worker concurrency. It is the maximum
  active task count for one workflow.
- Treating a role as a dependency. Roles only select behavior; edges select
  order.
- Assuming every node runs. A node can be blocked, retried, cancelled, or
  failed.
- Assuming a graph with an edge array is unordered. The normalizer computes a
  deterministic topological sequence.
- Assuming dynamic topology gives a model host access. It does not.
