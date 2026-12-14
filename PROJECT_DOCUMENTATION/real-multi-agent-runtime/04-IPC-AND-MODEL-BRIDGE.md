# IPC And Model Bridge

> **Historical documentation notice, 2026-12-08:** This page records the
> earlier local specialist IPC and provider bridge. Current worker transport,
> lease fencing, and sandbox boundaries are documented in
> [../production-runtime-upgrade/03-DISTRIBUTED-WORKERS.md](../production-runtime-upgrade/03-DISTRIBUTED-WORKERS.md)
> and
> [../production-runtime-upgrade/06-SANDBOX-THREAT-MODEL.md](../production-runtime-upgrade/06-SANDBOX-THREAT-MODEL.md).

## The Boundary

The parent process is trusted. A specialist child process is isolated, but it
is not trusted with provider credentials, repository objects, database
handles, or executable tool definitions.

```text
Trusted parent                              Isolated worker
--------------                              ---------------
provider configuration                      role and messages
API key and base URL                        allowed tool names
repository implementation                   limits and public model metadata
SQLite connection                           local model/tool loop
SSE response                                request/response maps
        |                                           |
        |<---------- model_request -----------------|
        |---------- model_response ----------------->|
        |<---------- tool_request ------------------|
        |---------- tool_response ----------------->|
        |<---------- result / error ----------------|
```

All communication uses Node's structured child-process IPC channel. No
JavaScript objects, credentials, or database handles are shared across the
process boundary.

## Why There Is A Bridge

The easy implementation would give each child the provider key and repository
client. That would make every child an independent authority and would weaken
the project's security story.

The bridge instead creates one controlled boundary:

- The parent chooses the provider and the per-role model.
- The parent adds tool schemas to provider requests.
- The parent decides whether a tool call is authorized.
- The parent executes repository operations and records traces.
- The parent owns cancellation and network abort behavior.
- The child can only request an operation by name and wait for a correlated
  response.

This is not a complete security sandbox. It is a capability boundary inside a
local application. Operating-system resource and network isolation would still
be required before executing arbitrary generated code.

## Message Contract

### Child To Parent

| Type | Purpose | Important fields |
| --- | --- | --- |
| `ready` | Announces that the child entrypoint loaded | `pid` |
| `model_request` | Requests one provider completion | `requestId`, `messages` |
| `model_cancel` | Cancels an in-flight provider request | `requestId` |
| `tool_request` | Requests one repository operation | `requestId`, `call`, `parsedArguments`, `sequence` |
| `usage` | Reports provider usage to the parent | `usage` |
| `result` | Returns the specialist's final output | `content`, `finishReason`, `toolCallCount`, `usage` |
| `cancelled` | Reports cooperative cancellation | `error` |
| `error` | Reports a specialist failure | `error` |

### Parent To Child

| Type | Purpose | Important fields |
| --- | --- | --- |
| `start` | Starts the only run this child may execute | `role`, `messages`, `toolNames`, `model`, timeouts, limits |
| `model_response` | Resolves a model request | `requestId`, `response` or `error` |
| `tool_response` | Resolves a tool request | `requestId`, `result` or `error` |
| `abort` | Requests cooperative shutdown | `error` |

The `start` message contains public metadata such as provider label and model
name. It does not contain an API key or provider base URL.

## Request Correlation

Every model request and tool request gets a UUID generated in the child:

```text
child: pendingModels.set(requestId, promise callbacks)
child: process.send({ type: "model_request", requestId, messages })
parent: activeModelRequests.set(requestId, abortController)
parent: call provider
parent: process.send({ type: "model_response", requestId, response })
child: pendingModels.get(requestId).resolve(response)
```

The parent also keeps a separate request-ID set for tool requests. Duplicate or
malformed IDs fail the worker instead of being silently accepted. Responses
with unknown IDs are ignored by the child because the corresponding promise is
no longer pending.

This correlation protocol prevents a late response from one request from
resolving an unrelated request in the same process.

The current worker handles one model request at a time through its model/tool
loop. Correlated maps make the protocol explicit and allow provider
cancellation to target the exact in-flight request.

## Worker Startup

The parent forks the worker with:

```js
fork(workerPath, [], {
  cwd: process.cwd(),
  env: workerEnvironment(parentEnvironment),
  execArgv: [],
  silent: true,
  windowsHide: true,
});
```

`silent: true` gives the parent control over stdout and stderr pipes.
`windowsHide: true` avoids a console window on Windows. `execArgv: []` prevents
the worker from inheriting development loader flags.

Sequence:

1. The child loads its entrypoint and sends `ready`.
2. The parent creates the `specialist_executions` row only after readiness.
3. The parent sends one `start` message.
4. The child runs the bounded model/tool loop.
5. The child sends `result`, `cancelled`, or `error`.
6. The parent settles the run promise and closes the process.

The readiness deadline defaults to `10,000 ms` and is clamped to
`100..600000 ms` by the multi-agent runtime.

## Model Bridge

The worker's `requestModelCompletion` sends only the message array and a UUID.
It does not choose the provider model. The parent applies the role-specific
model resolved for the run:

```text
model_request
  -> validate request ID and message array
  -> reject more than 200 model messages
  -> resolve role model and provider configuration
  -> requestChatCompletion with parent-owned tool schemas
  -> return model_response
```

The bridge also combines two abort sources:

- The overall run signal, which represents client disconnect or API
  cancellation.
- A request-specific signal used when the child sends `model_cancel`.

The provider deadline defaults to `120,000 ms` and is clamped to
`100..300000 ms` in the team runtime. A deadline failure is converted into a
role-specific error so the UI and persistence record can identify which
specialist timed out.

## Tool Bridge

The child receives a list of allowed tool names. It does not receive the
repository implementation or full executable tool registry.

When a model emits a function call:

1. The local loop parses the arguments and checks the child-side allowed-name
   set.
2. The child sends `tool_request` with the call and parsed arguments.
3. The parent independently checks the role's authoritative tool list.
4. The parent records `tool_start`, executes the repository operation, and
   records `tool_end`.
5. The parent returns a bounded JSON result.

The child-side check is a usability guard. It is not the security boundary.
The parent-side check is authoritative. The integration test deliberately gives
the Reviewer child access to `repository_propose`; the parent still records a
denied request and never creates a proposal.

### Tool Bounds

- A result larger than `80,000` serialized characters is replaced with an
  explicit truncation error before crossing IPC.
- The normal model/tool loop further bounds serialized tool output to
  `40,000` characters.
- Tool call arguments and results are persisted as bounded JSON.
- Tool traces are linked to a specialist execution with `execution_id`.

Unauthorized calls are not silent. They produce `tool_start` and `tool_end`
events with status `denied`, plus a persisted trace.

## Cancellation

Cancellation may begin from either side:

- The client disconnects.
- The owner calls `POST /api/agents/runs/:runId/cancel`.
- The parent aborts the run signal.

The parent then:

1. Marks the current worker's run promise as cancelled.
2. Sends `abort` over IPC when the channel is still connected.
3. Aborts all active provider request controllers.
4. Rejects pending model and tool promises in the child.
5. Waits up to `100 ms` for a graceful exit.
6. Calls `child.kill()` if the process is still alive.
7. Waits up to another `750 ms` for the process to exit.
8. Persists the active execution as `cancelled`.
9. Emits terminal agent and task states.

The worker also exits if the parent disconnects the IPC channel. This prevents
an orphaned worker from waiting forever after the controller disappears.

## Failure And Cleanup

The parent settles both readiness and run promises on:

- Readiness timeout.
- Specialist timeout.
- Child exit.
- Child `error` event.
- Malformed IPC.
- Duplicate request ID.
- Explicit child error.
- Empty final content.

The child's `finally` path closes pending timers and IPC. The worker `close()`
method is idempotent, so normal completion, failure handling, and process
shutdown can all request cleanup without causing a second close to throw.

On Windows, a process can report an unexpected exit or fail during teardown
with an `EPERM`-style error. The close path therefore treats repeated
termination and disconnect attempts as cleanup steps rather than fatal
application failures. The process exit handler still settles the worker
promise and causes the run to fail honestly if the exit was not part of
cancellation.

## Child Environment Allowlist

The child environment is rebuilt from an explicit lowercase-key allowlist. It
contains only values needed to start Node and the local runtime, such as:

```text
PATH, SystemRoot, windir, ComSpec, TEMP, TMP, HOME, USERPROFILE,
LOCALAPPDATA, APPDATA, ProgramFiles, ProgramData, LANG, LC_ALL,
TZ, NODE_ENV, TANDEM_WORKER_FAULT_ROLE,
TANDEM_WORKER_TOOL_POLICY_FAULT_ROLE
```

The following are intentionally excluded:

```text
OPENAI_API_KEY
TANDEM_MODEL_API_KEY
TANDEM_MODEL_BASE_URL
GITHUB_TOKEN
AWS_SECRET_ACCESS_KEY
DATABASE_URL
```

An allowlist is safer than a denylist because a newly introduced secret is not
inherited merely because someone forgot to add it to a list of forbidden
names.

The test in `server/multi-agent-runtime.test.mjs` verifies the exact child
environment and confirms that provider credentials and private endpoints do
not cross the boundary.

## Invariants To Preserve

If you extend this runtime, keep these invariants:

1. A child receives no provider key or private provider URL.
2. A child receives no repository object, SQLite handle, session, or tool
   implementation.
3. Every request and response is correlated by ID.
4. The parent independently enforces role authority.
5. Every provider request has an abort path and a deadline.
6. Every child process is closed in a `finally` path.
7. Tool and model payloads remain bounded.
8. A denial is auditable instead of being hidden.
9. A crash becomes a terminal run state rather than an indefinite wait.

Next: [05-PERSISTENCE-AND-EVENTS.md](05-PERSISTENCE-AND-EVENTS.md).
