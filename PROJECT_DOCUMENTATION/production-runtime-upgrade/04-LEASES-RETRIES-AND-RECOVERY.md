# Leases, Retries, and Recovery

## Purpose

This page explains how a queued task becomes an owned execution attempt, how
the runtime prevents stale workers from committing results, how retries and
lease expiry work, and how interrupted workflows recover after a restart.

The central transition invariant is:

> A new terminal task transition is accepted only from the current, unexpired
> attempt whose raw lease token hashes to the stored lease hash and whose worker
> still owns that attempt. An exact replay of the attempt's already committed
> terminal outcome is read back without requiring the old lease to remain live.

The implementation lives primarily in `server/database.mjs` and
`server/task-runtime.mjs`.

## Durable Records

Three records participate in every execution:

| Record | Purpose |
| --- | --- |
| `agent_workflows` | Owns graph status, concurrency, checkpoint, and terminal state |
| `agent_tasks` | Owns one graph node, current durable status, retry policy, and final output |
| `task_attempts` | Owns one execution try, worker identity, lease hash, lease expiry, and attempt result |

These rows are separate because a task can have multiple attempts while
retaining one stable identity in the dependency graph.

## Task and Attempt States

Task states:

```text
queued -> running -> completed
   ^         |
   |         +-> queued       retryable failure or expired lease
   |         +-> failed       final failure or expired final attempt
   |         +-> cancelled    cancellation
   |
   +-- blocked dependency failure -> failed
```

Attempt states:

```text
running -> completed
        -> failed
        -> expired
        -> cancelled
```

The task state is not a copy of the attempt state. One task can have several
failed attempts and still return to `queued` before eventually completing.

## Claim Transaction

`claimAgentTaskInTransaction()` is the core queue operation. It executes inside
the store's `BEGIN IMMEDIATE` transaction.

The claim performs these steps:

1. Normalize workspace, worker, role, lease, and workflow filters.
2. Generate 32 random bytes for the raw lease token.
3. Store only the SHA-256 hash of that token.
4. Select one queued task in a running workflow.
5. Require `available_at <= now`.
6. Require `attempt_count < max_attempts`.
7. Require every inbound dependency to be `completed`.
8. Order candidates by graph sequence.
9. Compare-and-set the task from `queued` to `running`.
10. Create a `task_attempts` row with status `running`.
11. Append a `task.started` event.
12. Return the raw token once with the claimed task.

The compare-and-set condition is:

```sql
WHERE id = ?
  AND workflow_id = ?
  AND workspace_id = ?
  AND status = 'queued'
```

If another transaction already changed the task, `changes !== 1` and the claim
returns no task.

## Why `BEGIN IMMEDIATE`

SQLite WAL allows readers to continue while one writer commits. The claim
still needs a write lock before selection, not after selection. `BEGIN
IMMEDIATE` acquires that write intent at the beginning of the transaction.

Without it, two claim clients could both observe the same ready task before
either writes. The later compare-and-set would protect correctness, but one
client would do needless work and the queue would have a less predictable
claim pattern. The immediate transaction makes selection and ownership one
serialized decision.

The cost is also real: global claims serialize through the SQLite writer. That
is acceptable for a single-host control plane, not for a multi-host
high-throughput scheduler.

## Lease Token and Fencing

The raw lease token:

- is 32 random bytes rendered as 64 hexadecimal characters;
- is returned only by a successful claim;
- is not stored in plaintext;
- is required for heartbeat, completion, and failure.

The server computes `SHA-256(rawToken)` and compares it with
`task_attempts.lease_token_hash`.

A stale worker can still know its old attempt ID, but after lease expiry or
reassignment its token no longer satisfies the current attempt conditions.
Completion and failure therefore fail with HTTP `409`.

This is fencing by database condition, not a separate distributed consensus
service.

## Completion Checks

An active attempt creating a new terminal transition must satisfy all of these
conditions:

- attempt ID exists;
- workflow ID matches;
- workflow belongs to the authenticated workspace;
- lease hash matches;
- optional worker ID matches;
- attempt status is `running`;
- `lease_expires_at` is later than the current time;
- the corresponding task is still `running`;
- the task belongs to the same workflow and workspace.

Completion updates the attempt, task, checkpoint, and event inside one
transaction.

If two completion requests race, only the first can transition the attempt from
`running` to `completed`. The second is then evaluated as a replay:

- identical JSON output returns `200` with the historical attempt/event and
  `replayed: true`;
- different output returns `409` with
  `error.details.code = "task_attempt_outcome_conflict"`.

Object key ordering is ignored during comparison; array order is preserved.

## Terminal Replay After Lease Expiry

Lease expiry protects the right to create a transition. It does not erase the
history of a transition that already committed.

For an already completed or failed attempt, an exact replay still requires:

- the attempt and workflow identities;
- workspace ownership;
- the matching lease-token hash;
- the matching worker when a worker identity is supplied;
- the same stored terminal outcome.

The replay path deliberately does not require the attempt to be `running` or
the lease to remain unexpired. Creating a new completion or failure transition
still requires both.

This distinction handles the common lost-response case: the server committed
the outcome just before lease expiry and the worker retried the same request.

## Heartbeat

The local runner computes its heartbeat interval as:

```text
max(1000 ms, floor(leaseSeconds * 1000 / 3))
```

The remote worker uses the same formula.

Each heartbeat extends `lease_expires_at` by the requested lease duration only
if:

- the attempt is running;
- the old lease has not expired;
- the lease hash matches;
- the worker still owns the attempt;
- the workflow belongs to the worker's workspace.

A heartbeat does not resurrect an expired attempt. The worker must stop
execution and let a new attempt be claimed.

## Failure and Retry

When an attempt fails:

```text
exhausted = attemptNumber >= maxAttempts
retryDelay = min(60000, retryDelayMs * 2^(attemptNumber - 1))
```

The first attempt uses the configured base delay. Later attempts double it:

```text
attempt 1: base
attempt 2: base * 2
attempt 3: base * 4
...
```

The delay is capped at 60 seconds in the retry execution path.

If attempts remain:

- the attempt becomes `failed`;
- the task returns to `queued`;
- `available_at` becomes `now + retryDelay`;
- a `task.failed` event records `exhausted: false`.

If no attempts remain:

- the attempt becomes `failed`;
- the task becomes `failed`;
- the task receives a terminal completion time;
- a `task.failed` event records `exhausted: true`.

Cancellation is not retryable. It records a `cancelled` attempt and a
`cancelled` task.

## Lease Expiry

Lease expiry scans running attempts whose `lease_expires_at` is at or before
the current time. For each expired attempt:

1. Set the attempt to `expired`.
2. If attempts remain, return the task to `queued`.
3. If the final attempt expired, mark the task `failed`.
4. Apply the normal exponential retry delay when requeueing.
5. Append `task.lease_expired`.

Expiry is processed before new claims in the local loop. A remote worker does
not run the scan; the control plane or another active runner must reconcile
expiry.

## Dependency Blocking

A queued task becomes blocked when any inbound dependency is in a terminal
non-success state:

```text
failed
cancelled
skipped
```

Blocking propagation runs repeatedly, up to 32 passes, so a chain such as:

```text
A failed -> B blocked -> C blocked -> D blocked
```

is resolved transitively in one call.

Each newly blocked task becomes `failed` with an error naming the blocking
dependency and its state. This preserves the requirement that a dependent
task never executes against a missing successful handoff.

## Cancellation

Workspace cancellation is fenced by `workspace_id`.

`cancelAgentWorkflow()`:

- returns if the workflow is already terminal;
- cancels running attempts that belong to the workflow;
- preserves completed tasks;
- marks queued, running, and failed tasks as cancelled;
- marks the workflow cancelled;
- appends `workflow.cancelled`.

The API then aborts the active local run controller when its workspace also
matches. Repeated cancellation is safe because terminal workflows are returned
without another transition.

## Startup Reconciliation

Startup calls `reconcileInterruptedAgentWorkflows()` before serving requests.

For every workflow left in `running`:

1. Mark every running attempt `expired`.
2. Requeue interrupted tasks with attempts remaining.
3. Fail interrupted tasks whose final attempt was consumed.
4. Propagate blocked dependents.
5. Mark a fully completed workflow `completed`.
6. Otherwise mark the workflow `interrupted`.
7. Write a version `1` recovery checkpoint.
8. Append `workflow.completed` or `workflow.interrupted`.

The workflow is deliberately not resumed automatically. A local API restart
does not prove that a remote worker is dead. The operator must inspect state
and call resume after live leases are gone.

## Resume and Live Leases

Resume is a separate operation from startup reconciliation.

`resumeAgentWorkflow()`:

- accepts `running`, `interrupted`, or `failed`;
- expires stale leases first;
- rejects remaining live leases with `409`;
- sets the workflow back to `running`;
- requeues interrupted or failed tasks;
- increases `max_attempts` when a task consumed all attempts;
- preserves completed task output;
- appends `workflow.resumed`.

The live-lease rejection prevents an operator from starting a second executor
against work that another process still owns.

## What Recovery Does Not Do

Recovery does not:

- recreate a crashed child process;
- resume the same in-memory model conversation;
- replay provider tokens deterministically;
- prove that a remote worker has stopped;
- provide replicated queue availability;
- recover from a lost or corrupted SQLite database.

It restores durable task state and lets eligible work be claimed again.

## Failure Scenarios

| Scenario | Result |
| --- | --- |
| Worker finishes before expiry | Completion accepted once |
| Worker retries the exact completion after expiry | Original outcome/event replayed with `200` |
| Worker retries a different completion outcome | `409 task_attempt_outcome_conflict` |
| Worker sleeps past expiry | Next heartbeat or completion receives `409` |
| Two workers claim at once | One compare-and-set wins |
| API restarts | Running attempts expire; workflow becomes interrupted |
| Worker restarts with old token | Old token cannot commit after fencing |
| Dependency fails | Queued descendants become transitively blocked |
| Resume races a live lease | Resume rejected with `409` |
| Cancel runs twice | Terminal workflow remains stable |

## Invariants to Preserve

1. Never store a raw lease token.
2. Never create a completion transition without checking workspace, workflow,
   attempt, hash, running state, and lease expiry.
3. Never reset an expired lease to running through heartbeat.
4. Never claim a task whose dependency is not completed.
5. Never make cancellation retryable.
6. Never resume while a live lease exists.
7. Never mutate a terminal workflow through a stale in-flight request.
8. Keep the attempt transition and task transition in one transaction.
9. Keep workspace filters on every cross-workspace operation.
10. Record retry, expiry, cancellation, and terminal workflow events.
11. Replay only the exact terminal outcome for the same execution identity.
12. Never append a duplicate event or rewrite a checkpoint for terminal replay.

## Suggested Tests

Read `server/durable-runtime.test.mjs` and trace:

- claim uniqueness;
- non-owner heartbeat rejection;
- stale-token completion;
- exact completion replay after expiry;
- completion outcome conflict;
- exact failure and cancellation replay;
- wrong-worker, wrong-token, and cross-workspace rejection during replay;
- no duplicate event forwarded by the local durable runtime;
- retry delay;
- final attempt exhaustion;
- lease expiry and requeue;
- transitive dependency blocking;
- cancellation idempotence;
- resume with a live lease;
- startup reconciliation.

## Exercises

1. Simulate a worker that completes after its lease expires and explain which
   predicate rejects it.
2. Change the retry cap from 60 seconds to another value and identify both
   execution paths that must change.
3. Explain why the raw lease token is returned only once.
4. Draw the state transitions for two failed attempts followed by success.
5. Add one dependency to the blocking example and predict the number of
   propagation passes.
6. Explain why startup marks a workflow `interrupted` instead of resuming it.
7. Explain why a terminal replay is not a second lease grant.
8. Compare the response for a lost completion response with the response for a
   genuinely different output.

