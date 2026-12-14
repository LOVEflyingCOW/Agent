# Task Retry and Terminal Idempotency

## Purpose

This page explains the contract that lets a worker retry a completion request
without repeating the task transition or appending a second terminal event.

The short version is:

> A task attempt has one stable execution identity. A new terminal transition
> requires a live fenced lease. An exact replay of the outcome already stored
> for that same attempt returns the original result and event without another
> mutation. A different terminal outcome is a conflict.

This is terminal-request idempotency. It does not make arbitrary code execution
exactly-once.

## Why Retries Need an Explicit Contract

A client can lose the response to a successful HTTP request. The server may
have committed the transaction, but the worker sees a socket error or timeout.

The safe client response is not:

1. assume the task failed;
2. send `/fail`; or
3. execute the task again immediately under a new identity.

Any of those can contradict state that already committed. The worker instead
retries the identical completion request. The server then decides one of three
things:

| Server state | Response |
| --- | --- |
| The first transition has not committed | Apply the terminal transition normally |
| The exact terminal outcome already committed | Return `200`, the historical attempt/event, and `replayed: true` |
| A different terminal outcome already committed | Return `409` with `task_attempt_outcome_conflict` |

## Execution Identity

Execution identity is the pair:

```text
(task ID, attempt number)
```

The attempt row ID is also unique and is the address used by worker routes:

```text
POST /api/worker/attempts/:attemptId/complete
POST /api/worker/attempts/:attemptId/fail
```

A task can have several attempts, so task ID alone is not an execution
identity. An attempt ID alone is unique in the database, but the pair is useful
when reasoning about the public task history and the terminal event payload.

The terminal event records the attempt number:

```json
{
  "type": "task.completed",
  "payload": {
    "taskId": "task-id",
    "attempt": 2
  }
}
```

This prevents a replay from being associated with a later attempt.

## Fencing and Replay Are Different Checks

Fencing protects a new state transition:

- attempt exists;
- workflow ID matches;
- workspace owns the workflow;
- lease-token hash matches;
- optional worker ID matches;
- attempt is running;
- lease has not expired;
- task is running.

An exact replay is a read of an already committed terminal outcome. It therefore
does not require the old lease to remain live:

- the attempt must still exist;
- workflow, workspace, lease hash, and optional worker identity must still
  match;
- the stored terminal status and outcome must match the request;
- lease expiry is intentionally ignored after the terminal state exists.

This distinction matters after a worker finishes just before lease expiry but
loses the response. Retrying the exact completion should confirm the committed
result, not turn the same terminal state into a false stale-lease conflict.

Running-to-terminal transitions still require a live lease. Replay never
resurrects an expired running attempt.

## Completion Replay

The stored output is compared as JSON data, not as formatting-sensitive text.

The comparison:

- ignores object key ordering;
- preserves array order;
- distinguishes arrays from objects;
- compares nested values recursively;
- uses normal JSON scalar semantics.

These two outputs are equivalent:

```json
{
  "summary": "same",
  "details": { "passed": true, "files": ["a.mjs", "b.mjs"] }
}
```

```json
{
  "details": { "files": ["a.mjs", "b.mjs"], "passed": true },
  "summary": "same"
}
```

These are not equivalent:

```json
{ "files": ["a.mjs", "b.mjs"] }
```

```json
{ "files": ["b.mjs", "a.mjs"] }
```

An exact completion replay returns:

- current task record;
- historical attempt record;
- original `task.completed` event;
- `replayed: true`.

It performs no task update, no attempt update, no checkpoint rewrite, and no
second event append.

## Failure Replay

Failure replay compares both:

- the terminal status (`failed` or `cancelled`);
- the stored error text.

An exact failure replay returns the original `task.failed` or
`task.cancelled` event with `replayed: true`.

A request with different error text, or one that changes the cancellation
classification, returns `409 task_attempt_outcome_conflict`.

A retryable first failure can leave the task itself `queued`, or the task may
already be running under a later attempt by the time the original response is
retried. The historical attempt and its original terminal event remain
authoritative; replay does not force the current task status back to the old
attempt state.

## Remote Worker Lost-Response Flow

The remote worker builds one immutable completion body before sending its first
completion request:

```text
execute task
  -> normalize executor output
  -> build completion body once
  -> mark completion transport as started
  -> POST identical body
       -> success
       -> retryable network/408/425/429/5xx
            -> wait with bounded backoff
            -> POST the same body again
```

The body is reused byte-for-byte at the JSON serialization level because the
same object is passed to every retry.

The worker retries up to five attempts. Once completion transport has started,
it never sends `/fail`, because a failed completion response does not prove
that the server failed to commit. A `replayed: true` response is treated as
success.

Before completion transport starts, genuine executor failures still send
`/fail`. This includes cancellation and failure while preparing the result.

## The Preparation-Order Bug

An early implementation set the worker's internal `completionStarted` flag
before it had finished preparing the completion body:

```text
completionStarted = true
parse executor output
send completion
```

If executor-output preparation threw, the catch path thought a completion
request might already have committed and deliberately refused to send `/fail`.
The task then waited for lease expiry instead of receiving the known execution
failure.

The order is now:

```text
parse executor output
build immutable completion body
completionStarted = true
send completion
```

The flag means "the first completion HTTP request is about to start", not
"execution finished". This is a small ordering change with a large lifecycle
consequence.

## Conflict Semantics

A terminal outcome conflict is not a generic validation error. It means two
different claims exist about what one execution produced.

Examples:

- stored completion output says `{ "filesChanged": 2 }`, request says
  `{ "filesChanged": 3 }`;
- stored attempt failed with `"provider timeout"`, request says
  `"permission denied"`;
- stored attempt is `cancelled`, request omits cancellation and tries to record
  a normal failure;
- attempt ID belongs to another workflow, workspace, worker, or lease token.

The first three return or resolve as a conflict. Identity mismatches are not
treated as replay because the caller cannot prove ownership of the historical
attempt.

## Implementation Map

Core store:

- `server/database.mjs`
  - `completeAgentTaskAttempt()`
  - `failAgentTaskAttempt()`
  - `getTaskAttemptForOutcomeInTransaction()`
  - `replayCompletedAgentTaskAttemptInTransaction()`
  - `replayFailedAgentTaskAttemptInTransaction()`
  - `getTaskAttemptTerminalEventInTransaction()`
  - `jsonValuesEqual()`

Runtime:

- `server/task-runtime.mjs`
  - forwards a task event only when `replayed !== true`.

Remote worker:

- `scripts/remote-worker.mjs`
  - `buildCompletionBody()`
  - `submitCompletion()`
  - immutable request reuse;
  - bounded retry classification;
  - no `/fail` after completion transport starts.

HTTP:

- `server/openapi.mjs`
  - documents exact replay, conflict, and retry expectations.

Contracts:

- `server/contracts.d.ts`
  - task mutation now includes `attempt` and `replayed`.

## Tests

Focused durable-runtime coverage:

- exact completion replay and one `task.completed` event;
- structurally equal completion with different object key order;
- exact replay after lease expiry;
- conflicting completion output returns `task_attempt_outcome_conflict`;
- exact failure replay and original event reuse;
- different failure text conflicts;
- changing failure to cancellation conflicts;
- attempt-one token cannot impersonate attempt two;
- wrong worker, wrong token, and cross-workspace replay requests are rejected;
- local runtime does not forward a replayed event;
- retryable failure can leave the current task queued while historical attempt
  replay remains stable.

Focused HTTP coverage:

- exact completion replay returns `200` and `replayed: true`;
- exact failure replay returns `200` and `replayed: true`;
- conflicting completion and failure return `409`;
- terminal event count stays one;
- worker authentication and workspace scope still apply.

Focused remote-worker coverage:

- lost completion response causes an identical retry;
- a completion conflict is never converted into `/fail`;
- output-preparation failure does occur before completion starts and therefore
  records `/fail`;
- ordinary executor failure and cancellation behavior remain unchanged.

The item-9 whole-project gate passed:

```text
npm.cmd run verify
  static checks: passed
  backend: 99 discovered, 98 passed, 1 gated Docker test skipped
  frontend: 23 passed
  production build: passed

npm.cmd audit --omit=dev --audit-level=high
  0 vulnerabilities
```

## What This Guarantees

This contract guarantees:

- one committed terminal task event per attempt and type;
- safe retry after an ambiguous completion response;
- stable ownership and workspace checks during replay;
- no second checkpoint transition for exact replay;
- an explicit conflict instead of last-writer-wins output replacement.

## What This Does Not Guarantee

This contract does not guarantee:

- exactly-once external side effects inside the executor;
- rollback of files, commits, deployments, or messages produced before
  completion;
- deterministic model output;
- automatic recovery when the database transaction itself is unknown or
  corrupted;
- replay across a different attempt identity;
- replay after the stored terminal event has been lost from the event table.

The task runtime still has at-least-once execution semantics. A worker can
execute, lose its lease, and have the task claimed again. The idempotency
contract protects the durable terminal state; executors must make their own
external side effects idempotent when the business operation requires it.

## Recovery Checklist

When investigating an ambiguous completion:

1. Read the workflow and all task attempts.
2. Identify the exact attempt ID and attempt number.
3. Read ordered workflow events.
4. Compare the stored outcome with the worker's immutable request.
5. If identical, retry the same request and expect `replayed: true`.
6. If different, stop and investigate; do not force the task forward.
7. If no terminal event exists and the lease is gone, let expiry/requeue or an
   explicit resume path decide the next attempt.

## Exercises

1. Explain why a task ID is not enough to identify one execution.
2. Explain why exact terminal replay is allowed after lease expiry while a new
   completion is not.
3. Change the output key order in a replay request and trace
   `jsonValuesEqual()`.
4. Change only array order and explain why the request conflicts.
5. Simulate a lost completion response and list every request the worker must
   not send.
6. Explain why `completionStarted` belongs after body preparation.
7. Describe an executor side effect that remains unsafe even with this
   contract, then design an idempotency key for it.
8. Add a test where a retryable failure is replayed after attempt two has
   started and predict the returned task and event identities.
