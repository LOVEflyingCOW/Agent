# Architecture

> **Historical documentation notice, 2026-12-08:** This architecture describes
> the earlier sequential process-isolated specialist runtime. The current
> architecture is in
> [../production-runtime-upgrade/01-ARCHITECTURE-AND-FLOW.md](../production-runtime-upgrade/01-ARCHITECTURE-AND-FLOW.md).
> Sequential-only execution, schema version `4`, no retry or resume, and the
> absence of durable leases, replay, or a container sandbox are historical.
> The current runtime uses local SQLite schema `11` and distributed PostgreSQL
> schema `5`, parallel bounded DAG execution, authenticated remote workers,
> durable leases and retries, checkpoint replay and resume, and a fail-closed
> remote container sandbox.

## System Context

The browser sends one authenticated request to `POST /api/chat` with:

- The user request.
- Conversation history.
- Optional workspace knowledge.
- Optional image attachments.
- Chat settings.
- `options.agentMode`.

When `agentMode` is `team`, the live route selects the process-isolated
multi-agent orchestrator. When it is `solo`, the existing single live-agent
runtime remains available as an explicit fallback. Demo mode never starts team
workers because no real model request exists.

```text
React client
  |
  | POST /api/chat, SSE response
  v
Express API
  |
  +-> session, CSRF, workspace ownership, request ID, disconnect abort
  |
  +-> team mode?
        |
        +-> multiAgentChatStream
              |
              +-> create durable agent_runs row
              +-> fork Researcher
              +-> persist handoff
              +-> fork Coder
              +-> persist handoff
              +-> fork Reviewer
              +-> persist handoff
              +-> fork Synthesizer
              +-> stream final text
              +-> complete agent_runs row
```

## Parent Responsibilities

The parent process is the only trusted orchestrator. It owns:

- Authentication and workspace authorization already completed by Express.
- Repository object selection for the workspace.
- Provider configuration and API credentials.
- Worker creation and termination.
- Provider request proxying.
- Repository tool authorization and execution.
- Request-scoped IDs and response correlation.
- SSE emission.
- SQLite writes.
- Cancellation and cleanup.
- Aggregate run status.

The parent does not use a model prompt to decide its lifecycle work. The
execution graph is deterministic code.

## Worker Responsibilities

Each specialist receives a bounded start message containing:

- Role identifier.
- Prepared model messages.
- Allowed tool names.
- Public model metadata.
- Timeout and round limits.

The worker then runs the normal bounded model/tool loop. It may ask the parent
for a model completion or tool result, but it cannot perform either operation
directly.

Each worker is one-run-only. It exits after returning a result, cancellation,
or failure. The next specialist always starts in a fresh process.

## Execution DAG

| Sequence | Role | Input | Authority | Output |
| --- | --- | --- | --- | --- |
| 1 | Researcher | User request, history, knowledge, attachments, repository reads | `repository_tree`, `repository_search`, `repository_read` | Evidence brief |
| 2 | Coder | Request plus Researcher handoff | Read tools plus `repository_propose` | Implementation report and optional reviewable proposal |
| 3 | Reviewer | Request plus Researcher and Coder handoffs | Read-only repository tools | Findings and ship-or-revise recommendation |
| 4 | Synthesizer | Request plus all upstream handoffs | No tools | Final response |

`repository_propose` creates a proposal. It does not apply a file change.
Human approval remains a separate API and UI workflow.

## Request Lifecycle

1. Express authenticates the session and verifies workspace ownership.
2. `chatSchema` validates the request body.
3. SSE headers are prepared and the client disconnect signal is bound.
4. The parent creates an `agent_runs` row.
5. The parent emits `meta`, `plan`, and queued `agent` events.
6. For each DAG node, the parent prepares messages from the original request
   and all prior handoffs.
7. The parent forks `agent-worker.mjs`.
8. The child sends `ready`.
9. The parent inserts a `specialist_executions` row with the child PID.
10. The child performs model/tool rounds through request-scoped IPC messages.
11. The parent authorizes and executes requested tools.
12. The child returns its final result.
13. The parent completes the execution row and emits `agent`, `task`, and
    optional `tool_*` events.
14. The parent persists a handoff to the next role.
15. The parent terminates and reaps the child before starting the next stage.
16. The Synthesizer result is streamed as `token` events.
17. The parent completes the agent run and emits `done`.

## Cancellation Lifecycle

The browser connection owns an `AbortController`. When the client disconnects,
the signal propagates in two directions:

- The parent marks the current child as cancelled.
- The current child aborts pending model requests and tool waits.
- The parent aborts any provider request it is proxying.
- The child is given a short grace period, then killed if needed.
- The execution is persisted as `cancelled`, not `failed`.
- Remaining DAG tasks are emitted as cancelled.
- The agent run is persisted as `cancelled`.

The `/api/agents/runs/:runId/cancel` endpoint also targets an active parent run.

## Failure Lifecycle

The parent fails the run if any stage cannot become ready, crashes, exceeds its
deadline, returns an empty result, or violates an IPC contract.

The failure path:

1. Persists the active specialist as `failed`.
2. Persists the active task and remaining tasks appropriately.
3. Persists the agent run as `failed`.
4. Cancels proxied model requests.
5. Terminates the child.
6. Throws to the existing streaming error handler for a correlated error.

There is no retry and no resume. A failed run remains evidence of a failed run.

## Concurrency Model

One team request executes its specialists sequentially. Multiple HTTP requests
can exist concurrently, but each owns its own run ID, workers, active request
maps, and persistence records.

Reasons for sequential execution in this version:

- The workflow has genuine data dependencies.
- Reviewer quality depends on the Coder result.
- Synthesis depends on all upstream work.
- Sequential execution makes the execution trace and failure attribution
  simple.
- It avoids speculative parallel branches whose results may be discarded.

Parallelism would be useful for independent research branches, repository
subsystems, or test triage. Those would require a different graph contract and
a real join policy.

## Why the Parent Calls the Model

A child process is isolated from memory, but isolation alone is not a security
sandbox. Moving provider access behind the parent provides one controlled
network boundary:

- API keys never enter worker environments.
- Provider URLs can be stripped from worker environments.
- Parent cancellation can abort in-flight network requests.
- Every provider call is request-scoped and can be counted or timed out.
- Workers cannot invent a different provider configuration.

The same principle applies to tools: the child sends a request, and the parent
decides whether the role may execute it.

## UI Model

The frontend shows:

- Four fixed specialists with truthful role names.
- The tools each role may request.
- A process ID when execution starts.
- The parent/worker authority boundary.
- Persisted specialist executions and handoffs on a completed message.
- Tool traces linked to their execution IDs in the workflow trace view.

The execution-graph screen is read-only. It does not pretend that users can add
agents that the runtime cannot execute.

## Source Map

1. Start with `ROLE_CONFIGS`, `SPECIALIST_DAG`, and `multiAgentChatStream` in
   `server/multi-agent-orchestrator.mjs`.
2. Read `createWorker` to understand process lifecycle and failure settlement.
3. Read `handleModelRequest` and `handleToolRequest` for authority boundaries.
4. Read `server/agent-worker.mjs` for the child side of the protocol.
5. Read the historical schema `4` in `server/migrations.mjs`; current durable
   state uses local SQLite schema `11` and distributed PostgreSQL schema `5`.
6. Read `createSpecialistExecution`, `recordHandoff`, and `getAgentRun` in
   `server/database.mjs`.
7. Read the team and process-boundary tests in
   `server/api-team-dag.test.mjs` and `server/api-worker-process.test.mjs`.
8. Read `AgentsView.tsx` and the execution-graph checks in
   `scripts/visual-qa.mjs`.

Next: [02-DESIGN-DECISIONS.md](02-DESIGN-DECISIONS.md).
