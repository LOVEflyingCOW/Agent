import { schemaRef, jsonResponse, errorResponse, noContentResponse, pathParameter, workspaceHeader, readSecurity, writeSecurity, workerSecurity } from "../helpers.mjs";

export const workerPaths = {
  "/workers": {
    get: {
      tags: ["Workers"],
      operationId: "listWorkers",
      summary: "List active workers in the workspace",
      security: [readSecurity],
      parameters: [workspaceHeader],
      responses: {
        200: jsonResponse(
          schemaRef("WorkerListResponse"),
          "Worker summaries without token hashes.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access is required."),
      },
    },
  },
  "/workers/register": {
    post: {
      tags: ["Workers"],
      operationId: "registerWorker",
      summary: "Register a remote worker and return its one-time token",
      description:
        "The raw bearer token is returned once. The server persists only its SHA-256 hash.",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkerRegistrationRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("WorkerRegistrationResponse"),
          "Worker registered and raw bearer token returned once.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
      },
    },
  },
  "/workers/{workerId}": {
    delete: {
      tags: ["Workers"],
      operationId: "disableWorker",
      summary: "Disable a remote worker",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("workerId", "Worker identifier."),
      ],
      responses: {
        200: jsonResponse(schemaRef("DisabledResponse"), "Worker disabled.", {
          disabled: true,
        }),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The worker was not found."),
      },
    },
  },
  "/workers/{workerId}/signing-keys": {
    get: {
      tags: ["Workers"],
      operationId: "listWorkerSigningKeys",
      summary: "List signing-key history for a worker",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("workerId", "Worker identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("WorkerSigningKeyListResponse"),
          "Signing keys ordered by most recent creation.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access is required."),
        404: errorResponse("The worker was not found."),
      },
    },
  },
  "/workers/{workerId}/signing-keys/{keyId}": {
    delete: {
      tags: ["Workers"],
      operationId: "revokeWorkerSigningKey",
      summary: "Revoke an active worker signing key",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("workerId", "Worker identifier."),
        pathParameter("keyId", "Signing-key identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("RevokedResponse"),
          "Signing key and its current attestation were revoked.",
          { revoked: true },
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The worker or active signing key was not found."),
      },
    },
  },
  "/workers/{workerId}/attestation": {
    get: {
      tags: ["Workers"],
      operationId: "getWorkerAttestation",
      summary: "Read the current verified worker attestation",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("workerId", "Worker identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("AttestationResponse"),
          "Current unexpired and unrevoked attestation, or null.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access is required."),
        404: errorResponse("The worker was not found."),
      },
    },
  },
  "/worker/me": {
    get: {
      tags: ["Worker Protocol"],
      operationId: "getWorkerIdentity",
      summary: "Read the authenticated worker identity",
      security: [workerSecurity],
      responses: {
        200: jsonResponse(
          schemaRef("WorkerResponse"),
          "Authenticated worker and capabilities.",
        ),
        401: errorResponse("A valid worker bearer token is required."),
      },
    },
  },
  "/worker/heartbeat": {
    post: {
      tags: ["Worker Protocol"],
      operationId: "heartbeatWorker",
      summary: "Heartbeat the remote worker registration",
      security: [workerSecurity],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: schemaRef("WorkerHeartbeatRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("WorkerResponse"),
          "Worker heartbeat accepted.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid worker bearer token is required."),
        404: errorResponse("The worker was not found."),
      },
    },
  },
  "/worker/signing-key": {
    post: {
      tags: ["Worker Protocol"],
      operationId: "registerWorkerSigningKey",
      summary: "Register an Ed25519 public signing key",
      security: [workerSecurity],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkerSigningKeyRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("WorkerSigningKeyResponse"),
          "Signing key registered or the identical active key returned.",
        ),
        400: errorResponse("The public key is invalid."),
        401: errorResponse("A valid worker bearer token is required."),
        404: errorResponse("The worker was not found."),
        409: errorResponse("A different active signing key already exists."),
      },
    },
  },
  "/worker/attestation": {
    get: {
      tags: ["Worker Protocol"],
      operationId: "getCurrentWorkerAttestation",
      summary: "Read the worker's current verified attestation",
      security: [workerSecurity],
      responses: {
        200: jsonResponse(
          schemaRef("AttestationResponse"),
          "Current unexpired and unrevoked attestation, or null.",
        ),
        401: errorResponse("A valid worker bearer token is required."),
      },
    },
    post: {
      tags: ["Worker Protocol"],
      operationId: "submitWorkerAttestation",
      summary: "Submit a signed attestation challenge response",
      security: [workerSecurity],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkerAttestationRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("AttestationResponse"),
          "Attestation verified and persisted.",
        ),
        400: errorResponse(
          "Attestation claims or signature verification failed.",
        ),
        401: errorResponse("A valid worker bearer token is required."),
        403: errorResponse("The signing key is inactive."),
        409: errorResponse(
          "The challenge is expired, consumed, or has a nonce mismatch.",
        ),
      },
    },
  },
  "/worker/attestation/challenges": {
    post: {
      tags: ["Worker Protocol"],
      operationId: "createWorkerAttestationChallenge",
      summary: "Issue a nonce-bound attestation challenge",
      security: [workerSecurity],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkerAttestationChallengeRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("AttestationChallengeResponse"),
          "Challenge issued. The nonce is returned once.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid worker bearer token is required."),
        403: errorResponse("The signing key is inactive."),
      },
    },
  },
  "/worker/tasks/claim": {
    post: {
      tags: ["Worker Protocol"],
      operationId: "claimTask",
      summary: "Atomically claim one dependency-ready task",
      security: [workerSecurity],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: schemaRef("WorkerClaimRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("TaskClaimResponse"),
          "Task claimed with a raw fencing token returned once.",
        ),
        204: noContentResponse("No dependency-ready task is available."),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid worker bearer token is required."),
        403: errorResponse(
          "The worker role or required container attestation is insufficient.",
        ),
      },
    },
  },
  "/worker/workflows/{workflowId}/events": {
    get: {
      tags: ["Worker Protocol"],
      operationId: "listWorkerWorkflowEvents",
      summary: "Read ordered workflow events as an authenticated worker",
      security: [workerSecurity],
      parameters: [
        {
          name: "workflowId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
        {
          name: "after",
          in: "query",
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
          schemaRef("WorkerEventListResponse"),
          "Ordered workflow events.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid worker bearer token is required."),
        404: errorResponse("The workflow was not found."),
      },
    },
  },
  "/worker/attempts/{attemptId}/heartbeat": {
    post: {
      tags: ["Worker Protocol"],
      operationId: "heartbeatTaskAttempt",
      summary: "Renew a fenced task-attempt lease",
      security: [workerSecurity],
      parameters: [
        {
          name: "attemptId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkerLeaseRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(schemaRef("AttemptResponse"), "Lease renewed."),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid worker bearer token is required."),
        404: errorResponse("The task attempt was not found for this worker."),
        409: errorResponse(
          "The lease is stale, expired, or fenced to another worker.",
        ),
      },
    },
  },
  "/worker/attempts/{attemptId}/complete": {
    post: {
      tags: ["Worker Protocol"],
      operationId: "completeTaskAttempt",
      summary: "Complete a fenced task attempt",
      security: [workerSecurity],
      parameters: [
        {
          name: "attemptId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkerCompletionRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("WorkerTerminalResponse"),
          "Attempt completed, workflow reconciled, and exact terminal replay is idempotent.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid worker bearer token is required."),
        404: errorResponse("The task attempt was not found for this worker."),
        409: errorResponse(
          "The lease is stale or the attempt has a conflicting terminal outcome.",
        ),
      },
    },
  },
  "/worker/attempts/{attemptId}/fail": {
    post: {
      tags: ["Worker Protocol"],
      operationId: "failTaskAttempt",
      summary: "Report a fenced task failure or cancellation",
      security: [workerSecurity],
      parameters: [
        {
          name: "attemptId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkerFailureRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("WorkerTerminalResponse"),
          "Failure recorded and retry policy applied; exact terminal replay is idempotent.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid worker bearer token is required."),
        404: errorResponse("The task attempt was not found for this worker."),
        409: errorResponse(
          "The lease is stale or the attempt has a conflicting terminal outcome.",
        ),
      },
    },
  },
};
