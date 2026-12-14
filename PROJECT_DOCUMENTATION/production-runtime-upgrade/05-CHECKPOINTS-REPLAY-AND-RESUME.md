# Checkpoints, Replay, and Resume

## Purpose

This page separates three ideas that are often conflated:

- a checkpoint is a durable snapshot derived from task state;
- replay is ordered delivery of durable workflow events;
- resume is an operator action that reopens eligible work.

None of these makes a probabilistic model deterministic.

## Checkpoint Version

The current checkpoint version is `1`.

It is stored in `agent_workflows.checkpoint_json` and refreshed after relevant
task transitions.

Shape:

```json
{
  "version": 1,
  "capturedAt": "2026-12-08T00:00:00.000Z",
  "completedTasks": {
    "inspect-api": {
      "role": "researcher",
      "output": {
        "findings": "..."
      },
      "completedAt": "2026-12-08T00:01:00.000Z"
    }
  },
  "failedTasks": {
    "write-fix": {
      "error": "Provider timeout",
      "completedAt": "2026-12-08T00:02:00.000Z"
    }
  }
}
```

The checkpoint is derived from `agent_tasks`, not independently edited.

## What the Checkpoint Contains

For each completed task:

- node key;
- role;
- normalized durable output;
- completion timestamp.

For each failed task:

- node key;
- terminal error;
- completion timestamp.

The workflow itself retains:

- graph snapshot;
- task rows;
- dependency edges;
- workflow status;
- max concurrency;
- timestamps;
- progress counts.

The checkpoint is therefore an operator-friendly summary, not the only
persistence source.

## What the Checkpoint Does Not Contain

It does not contain:

- every provider request;
- every model token;
- model temperature or random seed;
- hidden provider state;
- browser transcript state;
- child-process heap state;
- an executable operating-system snapshot;
- a guarantee that a future model call returns the same text.

An LLM is an external nondeterministic dependency. Durable replay restores
what the system committed, not what the model might have generated on another
run.

## Event Log

Workflow events are stored in `run_events`.

Each event has:

```text
workflow_id
workspace_id
sequence
event_type
payload_json
created_at
```

Sequence is monotonic per workflow. It is calculated as:

```text
max(existing sequence for workflow) + 1
```

inside the same SQLite transaction as the state change where possible.

Important event types include:

```text
workflow.started
workflow.resumed
workflow.completed
workflow.failed
workflow.cancelled
workflow.interrupted
task.started
task.completed
task.failed
task.cancelled
task.lease_expired
task.blocked
task.lease_rejected
```

There is no `task.retry_scheduled` event. A retryable failure is recorded as
`task.failed` with `exhausted: false` and `retryDelayMs`. The task later emits
`task.started` when a worker claims its next attempt.

The exact payload depends on the transition. Treat event payloads as a public
integration contract and add fields compatibly.

## Replay Query

Operator endpoint:

```text
GET /api/agent-workflows/:id/events?after=<sequence>&limit=<count>
```

Worker endpoint:

```text
GET /api/worker/workflows/:id/events?after=<sequence>&limit=<count>
```

Rules:

- `after` is exclusive;
- default `after` is `0`;
- results are ascending by sequence;
- `limit` defaults to `500`;
- `limit` must be between `1` and `2,000`.

If the client has processed sequence `17`, it requests `after=17` and receives
sequence `18` onward, up to the limit.

## Why Exclusive Cursors

An exclusive cursor allows a client to say:

> I have durably processed everything through this sequence.

An inclusive cursor invites duplicate delivery when clients reconnect. A
strictly greater-than predicate is also simple to index and reason about.

The client must track the highest sequence it processed. A display-only client
may choose to tolerate duplicate rendering, but a stateful consumer should
commit the cursor only after applying the event.

## Reconnect Behavior

The current replay mechanism is an HTTP page, not a resumable SSE protocol
with `Last-Event-ID`.

A robust client can:

1. Load workflow detail.
2. Fetch events with `after=lastProcessed`.
3. Apply events in sequence order.
4. Persist the new high-water mark.
5. Repeat until a page contains fewer than `limit` events.
6. Continue live observation if the product exposes it.

If the browser disconnects from a live stream, durable execution continues.
The event log can later be read from the last processed cursor.

The event log is retained according to workflow retention policy. It is not an
infinite audit archive.

## Resume Preconditions

Only the owner can call:

```text
POST /api/agent-workflows/:id/resume
```

The workflow must be:

- `running` with no live lease after stale-lease expiry;
- `interrupted`;
- `failed`.

A configured live model provider is required by the API route because local
specialists may need to execute provider-backed work.

Optional body:

```json
{
  "after": 17
}
```

`after` supplies the replay cursor for the resumed response stream.

## Resume Algorithm

Inside one transaction:

1. Select the workflow by ID and workspace.
2. Require an eligible status.
3. Expire stale leases.
4. Reject if any live lease remains.
5. Set workflow status to `running`.
6. Reopen interrupted or failed tasks as `queued`.
7. Increase `max_attempts` if a task already exhausted its attempts.
8. Preserve completed tasks.
9. Append `workflow.resumed`.

The output then starts a claim loop for the reopened graph.

## Why Completed Tasks Are Preserved

Repeating successful tasks would:

- waste model spend;
- change prior outputs;
- produce inconsistent downstream handoffs;
- make resume less useful after a late failure.

The runtime therefore treats completed task output as durable evidence and
only reopens work that did not complete.

## Why a Live Lease Blocks Resume

Suppose worker A still owns an attempt and has not heartbeated recently, but
its lease is still valid. If the operator resumed immediately, worker B could
claim the reopened task. Both workers could execute, and the graph could
receive conflicting results.

The `409` response says, in effect:

> Wait for the lease to expire or cancel the workflow. Do not create a second
> owner while the first owner is still fenced in.

This is a correctness condition, not an inconvenience.

## Replay Is Not Deterministic Re-execution

There are three possible meanings:

### Durable event replay

Read committed events in sequence order.

Implemented.

### Checkpoint resume

Restore durable task outputs and re-run only incomplete work.

Implemented.

### Deterministic model replay

Record every provider request, random seed, token, and external side effect,
then reproduce the exact same execution.

Not implemented and not practical with the current provider boundary.

The documentation should always use the first two meanings unless it
explicitly discusses the third.

## Failure Matrix

| Failure | Durable state | Replay/resume behavior |
| --- | --- | --- |
| Browser closes | Committed events remain | Fetch after last sequence |
| SSE write fails | Workflow continues | Use event page |
| Provider timeouts | Attempt fails | Retry policy applies |
| Worker disappears | Lease expires | Task requeues or fails |
| API restarts | Running workflow becomes interrupted | Owner resumes |
| Resume called with live lease | No mutation | HTTP `409` |
| Workflow cancelled | Terminal state | Resume rejects |
| SQLite file lost | No durable truth | Restore backup |

## Operator Procedure

1. Read workflow detail and current status.
2. Read events from the last saved cursor.
3. If interrupted or failed, verify no worker is still intentionally running.
4. Call resume with the desired `after` cursor.
5. Follow the new stream.
6. On disconnect, fetch events again from the high-water mark.
7. Inspect checkpoint and task status after completion.

## Retention

Housekeeping removes old workflow and event data according to retention
settings. A replay cursor is only valid while the referenced events exist.

Do not treat event replay as a permanent compliance archive. Export events or
place them in durable external storage if the product needs long-term audit
history.

## Tests to Read

In `server/durable-runtime.test.mjs`, inspect:

- checkpoint refresh after completion;
- replay ordering;
- exclusive `after`;
- limit clamping;
- resume preservation of completed output;
- resume rejection with a live lease;
- restart reconciliation;
- event sequence continuity after resume.

## Exercises

1. Request events with `after=10&limit=2` and list the possible returned
   sequences.
2. Explain why `after` must be exclusive for a restarted client.
3. Simulate a completed task followed by a failed downstream task and list
   which task resume reopens.
4. Explain why a checkpoint is a derived view rather than a replacement for
   task rows.
5. Describe one product feature that would require deterministic token replay
   and why this implementation does not claim it.
6. Design a client-side cursor store with at-least-once delivery and
   idempotent event application.

