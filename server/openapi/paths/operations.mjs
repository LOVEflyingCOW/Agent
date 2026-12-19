import { schemaRef, jsonResponse, errorResponse, pathParameter, queryLimit, workspaceHeader, readSecurity, writeSecurity } from "../helpers.mjs";

export const operationPaths = {
  "/planner/runs": {
    get: {
      tags: ["Agents"],
      operationId: "listPlannerRuns",
      summary: "List durable autonomous planner runs",
      security: [readSecurity],
      parameters: [workspaceHeader, queryLimit],
      responses: {
        200: jsonResponse(
          schemaRef("PlannerRunListResponse"),
          "Planner runs ordered by newest creation time.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
      },
    },
    post: {
      tags: ["Agents"],
      operationId: "createPlannerRun",
      summary: "Create and execute an autonomous task-graph plan",
      description:
        "Uses a configured live model when available and falls back to a bounded deterministic DAG. The returned graph can be supplied to POST /chat as options.taskGraph.",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("PlannerRunCreateRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("PlannerRunResult"),
          "The persisted planner run and validated task graph.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The conversation was not found."),
      },
    },
  },
  "/planner/runs/{id}": {
    get: {
      tags: ["Agents"],
      operationId: "getPlannerRun",
      summary: "Read one autonomous planner run",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Planner run identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("PlannerRunResponse"),
          "Planner run details.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
        404: errorResponse("The planner run was not found in this workspace."),
      },
    },
  },
  "/dead-letters": {
    get: {
      tags: ["Operations"],
      operationId: "listDeadLetters",
      summary: "List failed workflow deliveries available for operator recovery",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        queryLimit,
        {
          name: "status",
          in: "query",
          description: "Filter by dead-letter replay status.",
          schema: { enum: ["pending", "replayed", "ignored"] },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("DeadLetterListResponse"),
          "Dead letters ordered by newest creation time.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
      },
    },
  },
  "/dead-letters/{id}/replay": {
    post: {
      tags: ["Operations"],
      operationId: "replayDeadLetter",
      summary: "Requeue the failed workflow task represented by a dead letter",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Dead-letter identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("DeadLetterResponse"),
          "The dead letter was marked replayed and its task was requeued.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The dead letter or workflow was not found."),
        409: errorResponse(
          "The dead letter was already resolved or the workflow cannot replay.",
        ),
      },
    },
  },
  "/dead-letters/{id}/ignore": {
    post: {
      tags: ["Operations"],
      operationId: "ignoreDeadLetter",
      summary: "Mark a dead letter as accepted for no replay",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("id", "Dead-letter identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("DeadLetterResponse"),
          "The dead letter was marked ignored.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The dead letter was not found in this workspace."),
        409: errorResponse("The dead letter was already resolved."),
      },
    },
  },
  "/providers/status": {
    get: {
      tags: ["Operations"],
      operationId: "getProviderStatus",
      summary: "Read the effective workspace model provider and rollback state",
      security: [readSecurity],
      parameters: [workspaceHeader],
      responses: {
        200: jsonResponse(
          schemaRef("ProviderStatusResponse"),
          "Effective provider, server baseline, workspace override, and rollback candidate.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
      },
    },
  },
  "/providers/transitions": {
    get: {
      tags: ["Operations"],
      operationId: "listProviderTransitions",
      summary: "List provider downgrade and rollback transitions",
      security: [readSecurity],
      parameters: [workspaceHeader, queryLimit],
      responses: {
        200: jsonResponse(
          schemaRef("ProviderTransitionListResponse"),
          "Provider transitions ordered by newest creation time.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
      },
    },
  },
  "/providers/downgrade": {
    post: {
      tags: ["Operations"],
      operationId: "downgradeProvider",
      summary: "Downgrade a workspace from its live provider to deterministic demo mode",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("ProviderDowngradeRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("ProviderTransitionResult"),
          "The downgrade was applied and a rollback transition recorded.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        409: errorResponse("The workspace is already in demo mode."),
      },
    },
  },
  "/providers/rollback": {
    post: {
      tags: ["Operations"],
      operationId: "rollbackProvider",
      summary: "Restore the provider state captured before a downgrade",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("ProviderRollbackRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("ProviderTransitionResult"),
          "The prior provider state was restored.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("No rollback transition was found."),
        409: errorResponse(
          "The transition cannot be rolled back or was already rolled back.",
        ),
      },
    },
  },
  "/metrics/external": {
    get: {
      tags: ["Operations"],
      operationId: "listExternalMetricSnapshots",
      summary: "List externally collected metric snapshots",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        queryLimit,
        {
          name: "since",
          in: "query",
          description: "Only return snapshots observed at or after this time.",
          schema: { type: "string", format: "date-time" },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("ExternalMetricSnapshotListResponse"),
          "External metric snapshots ordered by newest observation.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
      },
    },
    post: {
      tags: ["Operations"],
      operationId: "ingestExternalMetricSnapshot",
      summary: "Ingest one authenticated external metric snapshot",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("ExternalMetricSnapshotRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("ExternalMetricSnapshotResponse"),
          "The snapshot was persisted with its opaque collector identity.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        413: errorResponse("The metric snapshot is too large."),
      },
    },
  },
  "/metrics/external/collect": {
    post: {
      tags: ["Operations"],
      operationId: "collectExternalMetricSnapshot",
      summary: "Alias for authenticated external metric ingestion",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("ExternalMetricSnapshotRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("ExternalMetricSnapshotResponse"),
          "The snapshot was persisted with its opaque collector identity.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        413: errorResponse("The metric snapshot is too large."),
      },
    },
  },
  "/metrics/external/aggregate": {
    get: {
      tags: ["Operations"],
      operationId: "aggregateExternalMetrics",
      summary: "Aggregate numeric values across external metric snapshots",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        queryLimit,
        {
          name: "since",
          in: "query",
          description: "Only aggregate snapshots observed at or after this time.",
          schema: { type: "string", format: "date-time" },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("ExternalMetricAggregateResponse"),
          "Chronological first, last, minimum, maximum, sum, and sample count per numeric metric path.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
      },
    },
  },
};
