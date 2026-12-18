# Multi-Process Runtime Boundaries

## Status

Completed on 2026-12-10 as production-hardening backlog item 16.

This record separates the single-host durable runtime that is implemented from
the distributed high-availability system that is not.

## Implementation

The control plane is an Express process backed by SQLite. It persists
workflow graphs, tasks, attempts, leases, checkpoints, workflow events, worker
registrations, and runtime records. SQLite uses WAL mode and
`BEGIN IMMEDIATE` for the admission and claim boundaries.

The runtime supports:

- bounded parallel DAG tasks through ready-task claims;
- durable leases with expiry and fencing;
- retry attempts and terminal-state persistence;
- checkpoint and ordered workflow-event replay;
- local process-isolated specialists;
- bearer-authenticated remote worker claim, heartbeat, complete, fail, and
  event-replay APIs;
- database-backed concurrent stream admission shared by API processes that
  open the same database.

The SQLite authority is intentionally visible in the runtime. A lease or
admission row is not an in-memory counter pretending to be global.

## Accepted Limits

- The control plane is single-host. SQLite files and local process ownership
  are not a replicated cluster.
- SQLite serializes writers. It is suitable for this bounded local deployment,
  not for an availability target that requires replicated failover.
- Remote workers may connect over HTTP, but the control plane still has one
  database authority and no multi-host consensus.
- Local specialist processes are process isolation, not remote container
  isolation.
- A process crash can leave work for lease expiry or reconciliation; it cannot
  preserve in-memory provider state that was never checkpointed.
- The worker protocol is not a general-purpose broker and has no dead-letter
  console in this iteration.

## Alternatives Considered

| Alternative                               | Benefit                                              | Cost and risk                                                          | Decision                              |
| ----------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------- |
| PostgreSQL plus a distributed queue       | Stronger multi-host concurrency and failover options | New deployment, migrations, operations, and failure modes              | Deferred until multi-host is required |
| Redis-backed workers                      | Familiar queue and pub/sub model                     | Adds another authority, persistence policy, and operational dependency | Deferred                              |
| In-memory task queues                     | Lowest implementation cost                           | Lost on restart and not shared across API processes                    | Rejected                              |
| SQLite durable queue with bounded workers | Preserves local inspectability and restartable state | Single-host writer and operational ceiling                             | Chosen                                |

## Defects Learned

- A process-local admission counter does not coordinate two API processes.
- A lease must be fenced; otherwise an expired worker can finish work after a
  replacement worker has claimed it.
- Cancellation must release or settle durable state, not only abort the local
  HTTP response.
- Recovery must distinguish a live lease from an abandoned lease.
- A worker can be healthy enough to register while still failing a specific
  task; health and attempt success are separate states.

## Verified Evidence

The following commands passed:

```text
npm.cmd run verify
Server static checks passed
Backend: 143 discovered, 137 passed, 0 failed, 6 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build passed

npm.cmd run test:e2e
Passed DAG completion, four real child PIDs, 10 events, reload persistence,
failed synthesizer resume with attempt 2, cancellation/provider cleanup,
worker registration/disable, and worker reaping. The latest reload assertion
also covers the workspace hydration gate and the synchronous `pagehide`
snapshot write.
```

Durable runtime tests cover claims, lease expiry, retries, admission
saturation, worker registration, and cancellation. API tests cover shared
admission behavior for processes using the same database.

## Mocked Evidence

Remote worker HTTP boundaries, process spawning in focused worker tests, and
some container lifecycle outcomes are mocked. The browser E2E uses real local
child processes and a real temporary server, but not a remote worker host.

## Blocked or Unverified Evidence

- No multi-host failover test exists.
- No network-partition or split-brain test exists.
- No PostgreSQL migration or replicated queue benchmark exists.
- Hosted CI has not observed the workflow.

## Explicit Non-Claims

- This is not distributed high availability.
- SQLite leases do not guarantee exactly-once execution across hosts.
- The runtime does not provide unbounded autonomous scheduling.
- A remote worker registration is not proof of a hardware-rooted sandbox.
