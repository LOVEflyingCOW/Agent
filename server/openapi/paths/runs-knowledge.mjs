import { schemaRef, jsonResponse, errorResponse, sseResponse, pathParameter, queryLimit, workspaceHeader, readSecurity, writeSecurity } from "../helpers.mjs";

export const runKnowledgePaths = {
  "/workflows/{id}/run": {
    post: {
      tags: ["Workflows"],
      operationId: "runWorkflow",
      summary: "Run a workflow and stream progress as SSE",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Workflow definition identifier."),
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkflowRunRequest"),
          },
        },
      },
      responses: {
        200: sseResponse(
          "Workflow SSE stream.",
          'event: step\ndata: {"index":0,"status":"running"}\n\nevent: done\ndata: {"status":"completed"}\n\n',
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        429: errorResponse("Active streaming capacity is exhausted."),
      },
    },
  },
  "/workflows/{id}/runs": {
    get: {
      tags: ["Workflows"],
      operationId: "listDefinitionRuns",
      summary: "List persisted runs for one workflow definition",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Workflow definition identifier."),
        queryLimit,
      ],
      responses: {
        200: jsonResponse(
          schemaRef("WorkflowRunListResponse"),
          "Persisted workflow runs.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/workflow-runs": {
    get: {
      tags: ["Workflows"],
      operationId: "listWorkflowRuns",
      summary: "List all persisted workflow runs in the workspace",
      security: [readSecurity],
      parameters: [workspaceHeader, queryLimit],
      responses: {
        200: jsonResponse(
          schemaRef("WorkflowRunListResponse"),
          "Persisted workflow runs.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/agent-runs": {
    get: {
      tags: ["Agents"],
      operationId: "listAgentRuns",
      summary: "List persisted agent runs",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        queryLimit,
        {
          name: "conversationId",
          in: "query",
          schema: { type: "string", minLength: 1, maxLength: 120 },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("AgentRunListResponse"),
          "Persisted agent runs.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/agent-runs/{runId}": {
    get: {
      tags: ["Agents"],
      operationId: "getAgentRun",
      summary: "Read one agent run",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("runId", "Agent run identifier."),
      ],
      responses: {
        200: jsonResponse(schemaRef("AgentRun"), "Agent run snapshot."),
        401: errorResponse("A valid session is required."),
        404: errorResponse("The agent run was not found."),
      },
    },
  },
  "/agents/runs/{runId}/cancel": {
    post: {
      tags: ["Agents"],
      operationId: "cancelAgentRun",
      summary: "Cancel an active in-process agent run",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("runId", "Active agent run identifier."),
      ],
      responses: {
        202: jsonResponse(
          schemaRef("CancellationResponse"),
          "Cancellation signal accepted.",
          { cancellationRequested: true, runId: "run-123" },
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("No active run matches that identifier."),
      },
    },
  },
  "/knowledge": {
    post: {
      tags: ["Knowledge"],
      operationId: "indexKnowledge",
      summary: "Index a text source with deterministic or remote embeddings",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("KnowledgeIngestRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("KnowledgeIngestResponse"),
          "Knowledge item chunked and indexed.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
      },
    },
  },
  "/knowledge/search": {
    get: {
      tags: ["Knowledge"],
      operationId: "searchKnowledge",
      summary:
        "Search indexed knowledge with hybrid lexical and semantic ranking",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        {
          name: "q",
          in: "query",
          required: true,
          schema: { type: "string", minLength: 1, maxLength: 500 },
        },
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("KnowledgeSearchResponse"),
          "Ranked knowledge chunks and retrieval metadata.",
        ),
        400: errorResponse("The query is missing or too long."),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/knowledge/{itemId}": {
    delete: {
      tags: ["Knowledge"],
      operationId: "deleteKnowledge",
      summary: "Delete an indexed knowledge item",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("itemId", "Knowledge item identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("DeletedResponse"),
          "Knowledge item deleted.",
          { deleted: true },
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The knowledge item was not found."),
      },
    },
  },
  "/repository/tree": {
    get: {
      tags: ["Repository"],
      operationId: "listRepositoryTree",
      summary: "List readable workspace repository files",
      security: [readSecurity],
      parameters: [workspaceHeader],
      responses: {
        200: jsonResponse(
          schemaRef("RepositoryTreeResponse"),
          "Repository files and directories.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("The repository path is protected."),
        507: errorResponse("The repository exceeds its configured quota."),
      },
    },
  },
  "/repository/file": {
    get: {
      tags: ["Repository"],
      operationId: "readRepositoryFile",
      summary: "Read one contained text file",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        {
          name: "path",
          in: "query",
          required: true,
          schema: { type: "string", minLength: 1, maxLength: 1000 },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("RepositoryFileResponse"),
          "Contained text file.",
        ),
        400: errorResponse("The path or file type is invalid."),
        401: errorResponse("A valid session is required."),
        403: errorResponse(
          "The path is protected or escapes the repository.",
        ),
        404: errorResponse("The file was not found."),
        413: errorResponse("The file exceeds the readable size limit."),
      },
    },
  },
  "/repository/search": {
    get: {
      tags: ["Repository"],
      operationId: "searchRepository",
      summary: "Search readable repository files for a literal query",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        {
          name: "q",
          in: "query",
          required: true,
          schema: { type: "string", minLength: 1, maxLength: 500 },
        },
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("RepositorySearchResponse"),
          "Repository search matches.",
        ),
        400: errorResponse("The query is missing or too long."),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/repository/quota": {
    get: {
      tags: ["Repository"],
      operationId: "getRepositoryQuota",
      summary: "Read repository file and byte quota usage",
      security: [readSecurity],
      parameters: [workspaceHeader],
      responses: {
        200: jsonResponse(
          schemaRef("RepositoryQuota"),
          "Current repository quota usage.",
        ),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/repository/proposals": {
    get: {
      tags: ["Repository"],
      operationId: "listRepositoryProposals",
      summary: "List quarantined repository proposals",
      security: [readSecurity],
      parameters: [workspaceHeader],
      responses: {
        200: jsonResponse(
          schemaRef("RepositoryProposalListResponse"),
          "Proposal history.",
        ),
        401: errorResponse("A valid session is required."),
      },
    },
    post: {
      tags: ["Repository"],
      operationId: "createRepositoryProposal",
      summary: "Create a quarantined file-change proposal",
      description:
        "Proposal creation does not write repository files. A separate owner approval and apply step is required.",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("RepositoryProposalRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("RepositoryProposal"),
          "Proposal created without changing repository files.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        409: errorResponse("A proposal file conflicts with its baseline."),
        413: errorResponse("A proposed file or JSON body is too large."),
        507: errorResponse("The repository quota would be exceeded."),
      },
    },
  },
  "/repository/proposals/{id}": {
    get: {
      tags: ["Repository"],
      operationId: "getRepositoryProposal",
      summary: "Read a repository proposal",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Proposal identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("RepositoryProposal"),
          "Proposal details.",
        ),
        401: errorResponse("A valid session is required."),
        404: errorResponse("The proposal was not found."),
      },
    },
  },
  "/repository/proposals/{id}/apply": {
    post: {
      tags: ["Repository"],
      operationId: "applyRepositoryProposal",
      summary: "Approve and apply a current repository proposal",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Proposal identifier."),
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("ProposalApprovalRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("RepositoryApplyResponse"),
          "Files applied and proposal state updated.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The proposal was not found."),
        409: errorResponse(
          "The proposal is not pending, was not approved, or its baseline changed.",
        ),
      },
    },
  },
  "/repository/proposals/{id}/reject": {
    post: {
      tags: ["Repository"],
      operationId: "rejectRepositoryProposal",
      summary: "Reject a pending repository proposal",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Proposal identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("RepositoryProposal"),
          "Proposal rejected.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The proposal was not found."),
        409: errorResponse("The proposal is no longer pending."),
      },
    },
  },
  "/audit-events": {
    get: {
      tags: ["Operations"],
      operationId: "listAuditEvents",
      summary: "List workspace audit events",
      security: [readSecurity],
      parameters: [workspaceHeader, queryLimit],
      responses: {
        200: jsonResponse(
          schemaRef("AuditEventListResponse"),
          "Audit events ordered by most recent creation.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access is required."),
      },
    },
  },
  "/usage": {
    get: {
      tags: ["Operations"],
      operationId: "getUsage",
      summary: "Read aggregate model usage and recent events",
      security: [readSecurity],
      parameters: [workspaceHeader, queryLimit],
      responses: {
        200: jsonResponse(
          schemaRef("UsageResponse"),
          "Aggregate token usage and recent usage events.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access is required."),
      },
    },
  },
  "/metrics": {
    get: {
      tags: ["Operations"],
      operationId: "getPrometheusMetrics",
      summary: "Render authenticated Prometheus text metrics",
      description:
        "The authenticated account's email must appear in TANDEM_ADMIN_EMAILS or TANDEM_OPERATOR_EMAILS.",
      security: [{ sessionCookie: [] }],
      responses: {
        200: {
          description: "Prometheus text exposition format 0.0.4.",
          content: {
            "text/plain": {
              schema: { type: "string" },
              example:
                '# TYPE tandem_http_requests_total counter\ntandem_http_requests_total{method="GET",status="200"} 1\n',
            },
          },
        },
        401: errorResponse("A valid session is required."),
        403: errorResponse("Operator metrics access is required."),
      },
    },
  },
};
