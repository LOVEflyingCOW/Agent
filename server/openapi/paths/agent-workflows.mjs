import { schemaRef, jsonResponse, errorResponse, sseResponse, pathParameter, queryLimit, workspaceHeader, readSecurity, writeSecurity } from "../helpers.mjs";

export const agentWorkflowPaths = {
  "/chat": {
    post: {
      tags: ["Agents"],
      operationId: "streamChat",
      summary: "Run or stream an agent response",
      description:
        "Returns server-sent events. Event names are `meta`, `planner`, `plan`, `agent`, `task`, `workflow_event`, `token`, `artifact`, `tool_start`, `tool_end`, `error`, and `done`. A `taskGraph` selects the durable DAG path; live DAG mode without one invokes the autonomous planner. The `artifact` event is emitted only after a completed `repository_propose` tool trace is durable; `done.executionReceipt` is the authoritative record of whether the run produced an answer only or a reviewable proposal. Neither outcome applies repository writes. Attachments are bounded to 12 records, 4 MiB decoded bytes per file, 8 MiB decoded aggregate bytes, and 120,000 extracted text characters per attachment. Clients may provide inline content or a base64 data URL; the server detects the effective type from bytes.",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: schemaRef("ChatRequest") },
        },
      },
      responses: {
        200: sseResponse(
          "SSE stream. The first event identifies the run and execution mode. `artifact` is emitted only for a completed durable repository proposal; the final `done` event carries the authoritative execution receipt.",
          'event: meta\ndata: {"runId":"run-123","mode":"dag"}\n\nevent: planner\ndata: {"plannerRunId":"plan-123","status":"completed","source":"model"}\n\nevent: workflow_event\ndata: {"sequence":1,"type":"workflow.started"}\n\nevent: artifact\ndata: {"proposalId":"proposal-1","title":"Create the game","path":"snake/index.html","additions":186,"deletions":0}\n\nevent: done\ndata: {"status":"completed","executionReceipt":{"version":1,"status":"proposal_ready","filesChanged":0,"proposalCount":1,"proposals":[{"proposalId":"proposal-1","path":"snake/index.html","additions":186,"deletions":0}],"summary":"No repository files were changed. 1 durable proposal is awaiting human approval."}}\n\n',
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        413: errorResponse(
          "The JSON body or decoded attachment exceeds an upload limit.",
        ),
        415: errorResponse(
          "The effective model cannot inspect the supplied image attachments.",
        ),
        429: errorResponse("Active streaming capacity is exhausted."),
      },
    },
  },
  "/agent-workflows": {
    get: {
      tags: ["Workflows"],
      operationId: "listAgentWorkflows",
      summary: "List durable DAG workflows",
      security: [readSecurity],
      parameters: [workspaceHeader, queryLimit],
      responses: {
        200: jsonResponse(
          schemaRef("AgentWorkflowListResponse"),
          "Durable workflow snapshots ordered by start time.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/agent-workflows/{id}": {
    get: {
      tags: ["Workflows"],
      operationId: "getAgentWorkflow",
      summary: "Read a durable workflow with tasks, checkpoint, and progress",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Durable workflow identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("AgentWorkflow"),
          "Durable workflow snapshot.",
        ),
        401: errorResponse("A valid session is required."),
        404: errorResponse("The workflow was not found in this workspace."),
      },
    },
  },
  "/agent-workflows/{id}/events": {
    get: {
      tags: ["Workflows"],
      operationId: "listAgentWorkflowEvents",
      summary: "Replay ordered durable workflow events",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Durable workflow identifier."),
        {
          name: "after",
          in: "query",
          description:
            "Return events with sequence greater than this cursor.",
          schema: { type: "integer", minimum: 0, default: 0 },
        },
        {
          name: "limit",
          in: "query",
          schema: {
            type: "integer",
            minimum: 1,
            maximum: 2000,
            default: 500,
          },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("WorkflowEventListResponse"),
          "Ordered workflow events.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        404: errorResponse("The workflow was not found."),
      },
    },
  },
  "/agent-workflows/{id}/resume": {
    post: {
      tags: ["Workflows"],
      operationId: "resumeAgentWorkflow",
      summary: "Resume an interrupted or failed durable workflow",
      description:
        "Requires owner access and a live model provider. The SSE stream includes replayed events after the supplied cursor and new execution events.",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Durable workflow identifier."),
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: schemaRef("AgentWorkflowResumeRequest"),
          },
        },
      },
      responses: {
        200: sseResponse(
          "Resumed workflow SSE stream and event replay.",
          'event: workflow_event\ndata: {"sequence":8,"type":"workflow.resumed"}\n\nevent: done\ndata: {"status":"completed"}\n\n',
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The workflow or agent run was not found."),
        409: errorResponse(
          "A live lease or agent-run mismatch prevents resume.",
        ),
        429: errorResponse("Active streaming capacity is exhausted."),
        503: errorResponse("No configured live model provider is available."),
      },
    },
  },
  "/agent-workflows/{id}/cancel": {
    post: {
      tags: ["Workflows"],
      operationId: "cancelAgentWorkflow",
      summary: "Cancel a durable workflow idempotently",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Durable workflow identifier."),
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: schemaRef("AgentWorkflowCancelRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("AgentWorkflowCancelResponse"),
          "Cancelled workflow snapshot.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The workflow was not found."),
      },
    },
  },
};
