# Process Isolation

> **Historical documentation notice, 2026-12-08:** This page describes the
> earlier local process-isolation stage. It is not the current remote-worker or
> sandbox architecture. Read
> [../production-runtime-upgrade/03-DISTRIBUTED-WORKERS.md](../production-runtime-upgrade/03-DISTRIBUTED-WORKERS.md)
> and
> [../production-runtime-upgrade/06-SANDBOX-THREAT-MODEL.md](../production-runtime-upgrade/06-SANDBOX-THREAT-MODEL.md)
> for current behavior.

## What Isolation Means Here

Tandem uses Node's `child_process.fork()` to create a specialist process. Each
worker has:

- Its own PID.
- Its own JavaScript heap.
- Its own event loop.
- Its own pending model-request map.
- Its own pending tool-request map.
- Its own abort controller.
- Its own model/tool loop state.
- A process lifetime limited to one DAG stage.

The parent and child communicate through structured IPC messages. They do not
share JavaScript objects.

Isolation is not the same as a security sandbox. The worker still runs under
the same operating-system account unless a container, job object, namespace,
or restricted user changes that. Tandem currently does not execute arbitrary
generated programs, which keeps this limitation bounded.

## Process Lifecycle

```text
queued
  |
  +-> fork()
        |
        +-> child sends ready
        |     |
        |     +-> parent creates specialist_executions row
        |           |
        |           +-> parent sends start
        |                 |
        |                 +-> model/tool loop
        |                       |
        |                       +-> result
        |                       +-> cancelled
        |                       +-> error
        |
        +-> parent closes and reaps process
```

The parent does not reuse a worker for another role. A fresh fork per stage
prevents state and tool authority from leaking between roles.

## Child Environment

The child does not inherit the parent environment. `workerEnvironment()` builds
a new object from an explicit lowercase-key allowlist. The allowlist contains
only runtime necessities such as `PATH`, Windows system directories, locale,
temporary-directory variables, `NODE_ENV`, and the two test-only fault switches.

Provider variables, API keys, repository paths, data-directory settings,
session configuration, and arbitrary application secrets are excluded because
they are not on the allowlist. Adding a new inherited variable now requires an
explicit decision instead of remembering to add another denylist pattern.

The child receives public model metadata in the start message, but not the
credential or base URL needed to call the provider itself.

This filtering reduces accidental exposure. It is not a complete OS sandbox
against a malicious child that can read files or make arbitrary network calls.

## Capability Boundary

Workers receive only allowed tool names. They do not receive:

- Repository service objects.
- SQLite handles.
- Workspace credentials.
- API keys.
- Tool schemas.
- Server session data.

When the model wants a tool, the worker sends a `tool_request`. The parent:

1. Looks up the role's allowed tools.
2. Validates the requested tool name.
3. Creates a trace with the execution ID.
4. Executes the repository tool in the parent.
5. Returns a bounded result.

An unauthorized request is recorded as `denied`. The child receives a denied
result and must continue with its assigned tools.

The compromised-worker integration test deliberately gives the Reviewer child
local access to `repository_propose`. The parent still denies the request. This
proves that child-side restrictions are not the only protection.

## Memory Isolation

The Researcher, Coder, Reviewer, and Synthesizer do not share a mutable
conversation array across processes.

For each stage, the parent constructs a new message list from:

- Role-specific system prompt.
- Recent conversation history.
- Original user request.
- Workspace knowledge.
- Attachment metadata or supported images.
- Persisted handoffs from earlier stages.

This has two consequences:

1. Each agent receives only the context its role needs.
2. Handoffs become explicit integration points instead of hidden shared
   memory.

The tradeoff is that large handoffs must be serialized and can consume context
window or latency.

## Failure Isolation

A child crash rejects both its readiness and run promises in the parent. The
parent does not wait indefinitely. It:

- Persists failure.
- Terminates any remaining child process.
- Aborts pending provider requests.
- Fails the agent run.
- Propagates the error through the SSE path.

This behavior is covered by the forced-specialist-crash test.

## Cancellation Isolation

Cancellation can terminate the current worker independently:

1. The parent sends an `abort` IPC message.
2. The child rejects pending model and tool promises.
3. The parent aborts in-flight provider requests.
4. The parent waits briefly for graceful exit.
5. The parent calls `child.kill()` if the worker remains alive.
6. The process is removed from the worker registry.

The cancellation test verifies that the active worker is terminated and the
run is persisted as cancelled.

## Timeouts

There are three relevant deadlines:

- Worker readiness timeout.
- Per-specialist execution timeout.
- Individual provider request timeout.

The readiness timeout catches a worker that fails before sending `ready`.
The specialist timeout bounds the complete stage. The provider timeout bounds
one network call and can fire several times within a stage.

## Cleanup Guarantees

The orchestrator uses `try/finally` around stage execution and the aggregate
run. Cleanup includes:

- Removing the abort listener.
- Closing the worker.
- Disconnecting IPC.
- Killing an unresponsive child.
- Removing the child from the registry.
- Marking active-run state complete in the parent callback.

The API's `close()` method is idempotent so tests and shutdown paths can call it
more than once without cascading cleanup errors.

## What Process Isolation Does Not Solve

- A child can still allocate excessive memory unless an external quota exists.
- A child can still read inherited files unless the OS restricts it.
- A child can still make network calls unless the OS or network policy blocks
  them.
- A crash still loses the current stage because there is no checkpoint.
- Sequential processes do not create parallel throughput.
- IPC does not guarantee exactly-once side effects after a parent crash.

The current safety story is strongest because workers do not execute generated
shell commands and the parent controls repository tools. If Tandem adds code
execution, process isolation must be upgraded to a real sandbox with resource
limits and network policy.

Next: [04-IPC-AND-MODEL-BRIDGE.md](04-IPC-AND-MODEL-BRIDGE.md).
