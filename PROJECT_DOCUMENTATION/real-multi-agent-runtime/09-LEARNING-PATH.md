# Learning Path

> **Historical documentation notice, 2026-12-08:** This learning path teaches
> the earlier fixed sequential runtime. Use
> [../production-runtime-upgrade/11-LEARNING-GUIDE.md](../production-runtime-upgrade/11-LEARNING-GUIDE.md)
> for the current DAG, lease, replay, resume, worker, and sandbox implementation.

## How To Study This Project

Do not start by reading every file. Start from one user request and follow it
through the system. At each step, write down:

- Input.
- Output.
- Owner process.
- Persistent record.
- Failure mode.

The goal is to be able to explain the architecture from memory and then make a
small safe extension.

## Stage 1: The User Request

Read:

- `src/components/Composer.tsx`
- `src/components/WorkspaceView.tsx`

Find how the browser:

- Collects the message.
- Switches between `team` and `solo`.
- Sends history, knowledge, attachments, and run options.
- Opens the streaming response.
- Applies `meta`, `plan`, `agent`, `task`, `handoff`, `tool_start`,
  `tool_end`, `token`, `done`, and `error` events.

Exercise:

1. Trace what happens when the user chooses Team.
2. Trace the same action when the user chooses Solo.
3. Identify which fields become the server's role prompt.

## Stage 2: The Express Boundary

Read:

- `server/app.mjs`
- `server/validation.mjs`
- `server/security.mjs`

Follow:

1. Session authentication.
2. CSRF protection for the mutation request.
3. Workspace access and owner/viewer role.
4. `chatSchema` validation.
5. The Team-versus-Solo branch.
6. The disconnect signal and SSE headers.

Exercise:

Draw a table with columns `middleware`, `authority`, `failure response`, and
`state written`. Do not move on until you can explain why workspace identity
is checked before repository access.

## Stage 3: The Fixed DAG

Read:

- `ROLE_CONFIGS`
- `SPECIALIST_DAG`
- `multiAgentChatStream`

Identify:

- The four roles.
- The tools assigned to each role.
- The system prompt for each role.
- The input and output of each node.
- Why the Synthesizer has no tools.

Exercise:

Add a temporary fifth node to a local branch. Do not merge it. Determine every
place that must change:

- Role config.
- DAG.
- Model environment mapping.
- Persistence sequence.
- UI contract.
- Tests and visual QA.

This shows why a dynamic graph needs more than a prompt.

## Stage 4: Worker Lifecycle

Read `createWorker` in `server/multi-agent-orchestrator.mjs`.

Trace:

1. `fork()` options.
2. Readiness timer.
3. Specialist timer.
4. Child exit and error handlers.
5. Run promise settlement.
6. Cancellation.
7. Idempotent close.

Exercise:

Explain why both a readiness timeout and a specialist timeout are needed.
Then explain why a child exit must settle the run promise even if no explicit
error message arrived.

## Stage 5: Child Message Loop

Read `server/agent-worker.mjs`.

Trace:

1. `ready` at module load.
2. `start` received once.
3. `runModelToolLoop`.
4. Model request pending map.
5. Tool request pending map.
6. Parent response settlement.
7. Abort and disconnect.
8. Result, error, and process exit.

Exercise:

Describe how the child would behave if the parent sent a response with an
unknown request ID. The correct answer is that the unknown response is ignored
because no pending entry exists.

## Stage 6: Parent Model And Tool Bridge

Read:

- `handleModelRequest`
- `handleToolRequest`
- `workerEnvironment`

Trace:

1. Child requests a model completion.
2. Parent validates the payload.
3. Parent chooses the role model.
4. Parent attaches provider configuration and tool schemas.
5. Parent applies a deadline and abort signal.
6. Parent responds with the model result.
7. Child requests a tool.
8. Parent independently checks the role authority.
9. Parent records a trace and executes the repository operation.
10. Parent returns a bounded result.

Exercise:

List the data that crosses the boundary and the data that must not cross it.
Include API keys, base URL, repository object, database handle, allowed tool
names, executable tool schema, and public model metadata.

## Stage 7: The Bounded Model/Tool Loop

Read `runModelToolLoop` and `executeRepositoryTool` in
`server/runtime.mjs`.

Look for:

- Maximum model rounds.
- Maximum tool calls.
- Serialized result bounds.
- Abort checks between rounds.
- Usage aggregation.
- Empty or malformed provider responses.

Exercise:

Set a test-only maximum of one round and predict what happens when the model
asks for a tool. Then inspect how the tool result is returned to the model
without allowing an infinite loop.

## Stage 8: Schema And Persistence

Read:

- `server/migrations.mjs`
- `server/database.mjs`
- API routes in `server/app.mjs`

Trace:

1. Migration 4 creates specialist executions and handoffs.
2. `createAgentRun`.
3. `createSpecialistExecution`.
4. `recordHandoff`.
5. `recordToolStart` and `recordToolEnd`.
6. `finishSpecialistExecution`.
7. `finishAgentRun`.
8. `getAgentRun`.
9. Startup reconciliation.

Exercise:

For each record, write the exact moment where it is created and the terminal
states it can reach. Then verify that every terminal path closes the active
record.

## Stage 9: Integration Tests

Read `server/api-team-dag.test.mjs` and
`server/api-worker-process.test.mjs` for team, DAG, and process-boundary
integration coverage, plus all of `server/multi-agent-runtime.test.mjs`.

Study:

- The test provider fixture.
- How roles are inferred from prompts.
- The four-PID assertion.
- The model-routing assertion.
- The handoff-order assertion.
- The denial fixture.
- The crash switch.
- The blocking cancellation fixture.
- Environment isolation.

Exercise:

Write a failing test before changing behavior. For example, assert that a
worker cannot inherit a new fake secret named
`TANDEM_ACCIDENTAL_SECRET`. The allowlist should make that test pass without a
new denylist entry.

## Stage 10: Browser QA

Read:

- `scripts/visual-qa.mjs`
- `src/components/AgentsView.tsx`
- `src/components/WorkspaceView.tsx`

Study how the fixture mirrors the real API response and how the browser checks
the graph at desktop and mobile widths.

Exercise:

Change a role label in the fixture only and run QA. It should fail. Then change
the matching source label and required assertion together. This demonstrates
that the test is checking a contract, not blindly trusting whatever the page
renders.

## Rebuild Exercise

A useful weekend-scale rebuild is:

1. One Express endpoint that streams SSE.
2. A fixed two-role graph in two child processes.
3. Parent-owned provider calls.
4. Parent-owned read-only tool with a role allowlist.
5. A SQLite execution and handoff table.
6. A cancellation test and a crash test.
7. A simple execution graph UI.
8. A mobile containment check.

Do not start with a dashboard or a swarm. Start with the contract and prove it.

## A Seven-Day Study Plan

| Day | Goal |
| --- | --- |
| 1 | Follow a team request from UI to API and list the input/output of every stage |
| 2 | Read role definitions, DAG, and prompt construction |
| 3 | Read worker creation, readiness, timeout, and exit paths |
| 4 | Read child IPC and parent model/tool bridge |
| 5 | Read migrations, persistence methods, and SSE events |
| 6 | Read integration tests and run failure/cancellation cases |
| 7 | Explain the architecture aloud for five minutes and extend one test |

## Interview Explanation

Use this structure:

1. "The original MVP looked like a team, but it was one model loop with role
   prompts. I changed the live team path to a fixed four-stage DAG."
2. "Each stage is a fresh child process with its own PID, pending maps, and
   model/tool loop. The parent owns credentials, provider calls, repository
   tools, SQLite, SSE, cancellation, and cleanup."
3. "Handoffs are explicit persisted records, so the next process receives a
   bounded input rather than shared mutable memory."
4. "The parent independently enforces role tool authority. A compromised child
   request is denied and traced."
5. "I tested four distinct PIDs, role model routing, denial, forced crash,
   cancellation, secret isolation, startup recovery, build, and desktop/mobile
   browser behavior."
6. "The Synthesizer parses provider deltas and forwards them immediately. A
   complete non-streaming response still falls back to ordered 18-character
   chunks."
7. "I measured concurrent streams by first-token latency, token-event interval,
   independent health latency, completion, and cancellation cleanup. QPS is
   secondary for this product."
8. "I deliberately did not claim durable queues, crash resume, resumable
   streams, or safe API clustering before shared run ownership exists."

A concise claim is stronger than an inflated one:

> Tandem demonstrates process-isolated multi-agent execution with explicit
> handoffs, parent-owned capabilities, persistent execution evidence,
> cancellation, crash handling, and integration tests.

## Questions To Be Ready For

- Why child processes instead of worker threads?
- Why not use a framework?
- What does the parent own and why?
- How does the child get a model response?
- How do you prevent a Reviewer from writing?
- What happens if the provider hangs?
- What happens if the client disconnects?
- What happens if the parent restarts?
- How do you prove that the final response is not merely chunked after
  completion?
- What does the 18-character fallback guarantee, and what does it not prove?
- Why is 32 the tested stream envelope when 128 streams completed?
- Why is adding a Node cluster unsafe while cancellation and rate-limit state
  are process-local?
- What would require a durable queue?
- What would require a real sandbox?
- How do you prove the PIDs are distinct?

Next: [10-RUN-AND-TROUBLESHOOT.md](10-RUN-AND-TROUBLESHOOT.md).
