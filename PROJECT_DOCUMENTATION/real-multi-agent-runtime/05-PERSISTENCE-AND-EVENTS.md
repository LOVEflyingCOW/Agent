# Persistence And Events

> **Historical documentation notice, 2026-12-08:** This page documents the
> earlier execution and handoff persistence model under schema `4`. The current
> schema `6` task, lease, checkpoint, and ordered-event model is documented in
> [../production-runtime-upgrade/04-LEASES-RETRIES-AND-RECOVERY.md](../production-runtime-upgrade/04-LEASES-RETRIES-AND-RECOVERY.md)
> and
> [../production-runtime-upgrade/05-CHECKPOINTS-REPLAY-AND-RESUME.md](../production-runtime-upgrade/05-CHECKPOINTS-REPLAY-AND-RESUME.md).

## Why The Runtime Persists A Graph

An aggregate run row can show that a request completed, but it cannot prove
which specialist processes ran, what each one received, or how work moved
between them. Tandem therefore persists three layers:

1. The parent `agent_run`.
2. One `specialist_execution` per process.
3. One `handoff` per producer-to-consumer edge.

Tool traces are a fourth layer linked to the execution that requested them.

```text
agent_runs
  |
  +-- specialist_executions (sequence 1..4)
  |     |
  |     +-- tool_traces (execution_id)
  |
  +-- handoffs (sequence 1..3)
```

## Schema Version

`CURRENT_SCHEMA_VERSION` is `4`. The migration named
`multi_agent_execution_graph` creates:

### `specialist_executions`

Important columns:

| Column | Meaning |
| --- | --- |
| `id` | Execution UUID |
| `workspace_id` | Authorization and retention scope |
| `run_id` | Parent agent run |
| `role` | `researcher`, `coder`, `reviewer`, or `synthesizer` |
| `sequence` | DAG position |
| `status` | `running`, `completed`, `failed`, or `cancelled` |
| `pid` | Actual child process ID |
| `provider`, `model` | Public routing evidence |
| `input`, `output` | Bounded role input summary and final result |
| `error` | Failure explanation |
| `tool_call_count` | Calls attempted by this specialist |
| `usage_json` | Provider usage evidence |
| `started_at`, `completed_at` | Timing evidence |

The table has `UNIQUE(run_id, sequence)`, preventing two specialists from
occupying the same DAG position in one run. The workspace/run index supports
ordered reconstruction.

### `handoffs`

Important columns:

| Column | Meaning |
| --- | --- |
| `id` | Handoff UUID |
| `workspace_id` | Authorization and retention scope |
| `run_id` | Parent agent run |
| `producer_role`, `consumer_role` | Directed graph edge |
| `sequence` | Handoff order |
| `payload_json` | Bounded task, output, tool count, and usage |
| `created_at` | Creation time |

The table has `UNIQUE(run_id, sequence)`. A run cannot silently contain two
handoffs in the same position. Handoffs are read in sequence order.

### `tool_traces.execution_id`

Migration 4 adds `execution_id` to `tool_traces`. A trace created by the parent
tool bridge is linked to the exact specialist execution that requested it.
This makes the UI able to show role-level tool activity without guessing from
the run alone.

## Status Lifecycle

The runtime uses terminal states rather than leaving records active:

```text
agent run:          running -> completed | failed | cancelled
specialist:         running -> completed | failed | cancelled
tool trace:         running -> completed | failed | denied
workflow run:       queued/running -> done | failed | cancelled
```

Failure and cancellation are distinct. A cancellation is a requested stop; a
failure is a readiness, provider, process, validation, or execution fault.

## Persistence Timing

The parent writes records at defined points:

1. Before worker execution, create the `agent_runs` record.
2. After a child sends `ready`, create the specialist execution with the PID.
3. Before or during a tool call, create a tool trace.
4. When a tool finishes, update the trace with status and bounded result.
5. When a specialist returns, update its execution with output, usage, and
   tool count.
6. Before the next stage, persist the handoff.
7. When all stages finish, complete the agent run and persist the final answer.
8. On failure or cancellation, close the active execution, run, and unfinished
   remaining task state.

The exact timing matters: the PID is inserted only after the process is known
to have started, and the handoff is persisted before the next worker is
prepared.

## Read APIs

### `GET /api/agent-runs/:runId`

Requires workspace access. Returns:

```json
{
  "id": "run-id",
  "workspaceId": "workspace-id",
  "status": "completed",
  "provider": "ollama",
  "model": "qwen2.5-coder:3b",
  "result": "final answer",
  "traces": [],
  "specialistExecutions": [],
  "handoffs": []
}
```

The records are scoped by `workspace_id` and the run identifier. A caller
cannot inspect another workspace's execution graph by guessing a run ID.

The list endpoint is:

```text
GET /api/agent-runs?conversationId=<id>&limit=<1..100>
```

### `POST /api/agents/runs/:runId/cancel`

Requires an owner role and an active run owned by the authenticated workspace.
It aborts the run controller and writes an `agent_run.cancel_requested` audit
event. The endpoint returns `202` because cancellation is requested; the
persisted terminal state is produced by the orchestrator cleanup path.

## SSE Event Contract

The team run is delivered as Server-Sent Events. The important shape is:

```text
event: meta
data: {"runId":"...","requestId":"...","orchestration":"process-isolated-dag",...}

event: plan
data: {"tasks":[...]}

event: agent
data: {"role":"researcher","status":"working","pid":1234,...}

event: task
data: {"id":"research","status":"working",...}

event: tool_start
data: {"name":"repository_read","executionId":"...","sequence":1,...}

event: tool_end
data: {"name":"repository_read","status":"completed",...}

event: handoff
data: {"producerRole":"researcher","consumerRole":"coder",...}

event: token
data: {"text":"..."}

event: done
data: {"status":"completed","runId":"...","specialistCount":4,...}
```

### Event Meanings

| Event | Meaning |
| --- | --- |
| `meta` | Run identity, provider metadata, request ID, orchestration mode, and per-role models |
| `plan` | Fixed DAG tasks and initial status |
| `agent` | Role lifecycle, including execution ID, PID, model, and tool count when available |
| `task` | Task lifecycle for the same DAG |
| `handoff` | Persisted edge and bounded preview |
| `tool_start` | Parent accepted and began a tool call |
| `tool_end` | Tool completed, failed, or was denied |
| `token` | Synthesizer text delta forwarded as it arrives; ordered 18-character fallback chunks when the provider does not stream |
| `done` | Terminal successful or cancelled stream result |
| `error` | Streaming failure path from the API error handler |

Event data is written with `JSON.stringify`, so the browser receives structured
data rather than a delimiter-sensitive text protocol.

## What Is Real And What Is Not

The process graph is real:

- Four children are forked.
- Each has a distinct PID.
- Each execution row records its model and output.
- Each handoff is persisted before the next stage.
- Tool traces identify the producing execution.

The final token path is provider-streamed when the configured endpoint supports
OpenAI-compatible deltas. The Synthesizer requests `stream: true`, the parent
parses fragmented response frames and UTF-8 boundaries, and each delta is sent
as a `token` event immediately. If the provider returns a complete answer
without deltas, the parent divides that answer into ordered 18-character
fallback chunks.

The event stream is still not a replay protocol. `token` events describe the
live connection only; they are not persisted as a replayable token log.

The SSE stream is also connection-bound:

- There is no event replay endpoint.
- There is no resumable stream ID.
- A client reconnect does not resume a run.
- A server crash closes interrupted records but does not continue the work.

Those are deliberate boundaries for the current local runtime, not hidden
claims.

## Startup Reconciliation

When the server starts, `reconcileInterruptedRuns()` closes records that
belonged to work from a previous process:

- `agent_runs` in `running` become `cancelled`.
- `specialist_executions` in `running` become `failed`.
- `tool_traces` in `running` become `failed`.
- Workflow runs and queued/running steps become `cancelled`.

The reconciliation is transactional. It prevents stale rows from appearing
active after the owner process no longer exists. It does not restart the work.

## Trace UI

The frontend reads a completed run and presents:

- Specialist cards with role, model, PID, tool count, and status.
- Handoff rows with sequence and producer-to-consumer direction.
- Tool entries with arguments, bounded result, error, status, and timing.
- Cancelled and failed states without presenting them as successful.

The visual QA fixture is intentionally shaped like the API response. It checks
four specialist names, four PIDs, three handoffs, per-role model routes, and
the absent stale role labels.

Next: [06-PARAMETERS.md](06-PARAMETERS.md).
