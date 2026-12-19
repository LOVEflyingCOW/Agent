import { schemaRef } from "../helpers.mjs";

export const requestErrorSchemas = {
  RegisterRequest: {
    type: "object",
    required: ["displayName", "email", "password"],
    properties: {
      displayName: { type: "string", minLength: 2, maxLength: 80 },
      email: { type: "string", format: "email", maxLength: 254 },
      password: { type: "string", minLength: 12, maxLength: 128 },
    },
    additionalProperties: false,
    examples: [
      {
        displayName: "Workspace Owner",
        email: "owner@example.test",
        password: "correct horse battery staple",
      },
    ],
  },
  LoginRequest: {
    type: "object",
    required: ["email", "password"],
    properties: {
      email: { type: "string", format: "email", maxLength: 254 },
      password: { type: "string", minLength: 1, maxLength: 128 },
    },
    additionalProperties: false,
    examples: [
      {
        email: "owner@example.test",
        password: "correct horse battery staple",
      },
    ],
  },
  LoginMfaRequest: {
    type: "object",
    required: ["challengeToken", "code"],
    properties: {
      challengeToken: { type: "string", minLength: 32, maxLength: 512 },
      code: { type: "string", minLength: 6, maxLength: 32 },
    },
    additionalProperties: false,
    examples: [
      {
        challengeToken: "a-secret-challenge-token-returned-once",
        code: "123456",
      },
    ],
  },
  ReauthenticationRequest: {
    type: "object",
    required: ["password"],
    properties: {
      password: { type: "string", minLength: 1, maxLength: 128 },
      code: { type: "string", minLength: 6, maxLength: 32 },
    },
    additionalProperties: false,
    examples: [
      { password: "correct horse battery staple", code: "123456" },
    ],
  },
  MfaCodeRequest: {
    type: "object",
    required: ["code"],
    properties: {
      code: { type: "string", minLength: 6, maxLength: 32 },
    },
    additionalProperties: false,
    examples: [{ code: "123456" }],
  },
  WorkspaceCreateRequest: {
    type: "object",
    required: ["name", "state"],
    properties: {
      id: {
        type: "string",
        pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$",
      },
      name: { type: "string", minLength: 1, maxLength: 120 },
      state: {},
    },
    examples: [
      {
        name: "Release workspace",
        state: { activeView: "agents", conversation: [] },
      },
    ],
  },
  WorkspaceSaveRequest: {
    type: "object",
    required: ["state", "revision"],
    properties: {
      state: {},
      revision: { type: "integer", minimum: 0 },
    },
    additionalProperties: false,
    examples: [
      {
        state: { activeView: "library", conversation: [] },
        revision: 1,
      },
    ],
  },
  MemberCreateRequest: {
    type: "object",
    required: ["email", "role"],
    properties: {
      email: { type: "string", format: "email", maxLength: 254 },
      role: { enum: ["owner", "viewer"], default: "viewer" },
    },
    additionalProperties: false,
    examples: [{ email: "viewer@example.test", role: "viewer" }],
  },
  AgentWorkflowResumeRequest: {
    type: "object",
    properties: {
      after: { type: "integer", minimum: 0 },
      agentRunId: { type: "string", minLength: 1, maxLength: 80 },
    },
    additionalProperties: false,
    examples: [{ after: 0, agentRunId: "run-1" }],
  },
  AgentWorkflowCancelRequest: {
    type: "object",
    properties: {
      reason: { type: "string", minLength: 1, maxLength: 500 },
    },
    additionalProperties: false,
    examples: [{ reason: "Cancelled by the workspace owner." }],
  },
  WorkerRegistrationRequest: {
    type: "object",
    required: ["name", "capabilities"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      leaseSeconds: { type: "integer", minimum: 5, maximum: 900 },
      capabilities: {
        type: "object",
        required: ["roles"],
        properties: {
          roles: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            uniqueItems: true,
            items: {
              enum: ["researcher", "coder", "reviewer", "synthesizer"],
            },
          },
          labels: {
            type: "array",
            maxItems: 24,
            items: { type: "string", minLength: 1, maxLength: 80 },
          },
          maxConcurrency: { type: "integer", minimum: 1, maximum: 32 },
          sandbox: { enum: ["container", "process-only"] },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
    examples: [
      {
        name: "windows-worker",
        leaseSeconds: 30,
        capabilities: {
          roles: ["coder", "reviewer"],
          labels: ["windows"],
          maxConcurrency: 2,
          sandbox: "process-only",
        },
      },
    ],
  },
  WorkerHeartbeatRequest: {
    type: "object",
    properties: {
      leaseSeconds: { type: "integer", minimum: 5, maximum: 900 },
    },
    additionalProperties: false,
    examples: [{ leaseSeconds: 30 }],
  },
  WorkerSigningKeyRequest: {
    type: "object",
    required: ["publicKeyPem"],
    properties: {
      publicKeyPem: { type: "string", minLength: 80, maxLength: 4096 },
    },
    additionalProperties: false,
    examples: [
      {
        publicKeyPem:
          "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA...\n-----END PUBLIC KEY-----",
      },
    ],
  },
  WorkerAttestationChallengeRequest: {
    type: "object",
    required: ["keyId"],
    properties: {
      keyId: { type: "string", minLength: 1, maxLength: 120 },
    },
    additionalProperties: false,
    examples: [{ keyId: "key-1" }],
  },
  WorkerAttestationRequest: {
    type: "object",
    required: ["challengeId", "keyId", "claims", "signature"],
    properties: {
      challengeId: { type: "string", minLength: 1, maxLength: 120 },
      keyId: { type: "string", minLength: 1, maxLength: 120 },
      claims: schemaRef("AttestationClaims"),
      signature: {
        type: "string",
        pattern: "^[A-Za-z0-9_-]{80,128}$",
      },
    },
    additionalProperties: false,
    examples: [
      {
        challengeId: "challenge-1",
        keyId: "key-1",
        claims: {
          protocolVersion: "tandem-attestation-v1",
          challengeId: "challenge-1",
          nonce: "random-challenge-nonce",
          keyId: "key-1",
          workerId: "worker-1",
          workspaceId: "workspace-a",
          runtime: "docker",
          serverVersion: "24.0.0",
          sandbox: "container",
          image: "tandem-worker:latest",
          imageId:
            "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          issuedAt: "2026-12-10T08:00:00.000Z",
          expiresAt: "2026-12-10T08:02:00.000Z",
        },
        signature:
          "c2lnbmF0dXJlLWNvbnRlbnQtdGhhdC1pcy1sb25nLWVub3VnaC1mb3ItdGhlLXNjaGVtYS12YWxpZGF0b3I",
      },
    ],
  },
  WorkerClaimRequest: {
    type: "object",
    properties: {
      workflowId: { type: "string", minLength: 1, maxLength: 120 },
      roles: {
        type: "array",
        maxItems: 12,
        uniqueItems: true,
        items: {
          enum: ["researcher", "coder", "reviewer", "synthesizer"],
        },
      },
      leaseSeconds: { type: "integer", minimum: 5, maximum: 900 },
    },
    additionalProperties: false,
    examples: [
      {
        workflowId: "workflow-1",
        roles: ["coder"],
        leaseSeconds: 30,
      },
    ],
  },
  WorkerLeaseRequest: {
    type: "object",
    required: ["workflowId", "leaseToken"],
    properties: {
      workflowId: { type: "string", minLength: 1, maxLength: 120 },
      leaseToken: { type: "string", pattern: "^[a-f0-9]{64}$" },
      leaseSeconds: { type: "integer", minimum: 5, maximum: 900 },
    },
    additionalProperties: false,
    examples: [
      {
        workflowId: "workflow-1",
        leaseToken:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        leaseSeconds: 30,
      },
    ],
  },
  WorkerCompletionRequest: {
    allOf: [
      schemaRef("WorkerLeaseRequest"),
      {
        type: "object",
        properties: { output: {} },
      },
    ],
    examples: [
      {
        workflowId: "workflow-1",
        leaseToken:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        output: { summary: "Inspection completed." },
      },
    ],
  },
  WorkerFailureRequest: {
    type: "object",
    required: ["workflowId", "leaseToken", "error"],
    properties: {
      workflowId: { type: "string", minLength: 1, maxLength: 120 },
      leaseToken: { type: "string", pattern: "^[a-f0-9]{64}$" },
      leaseSeconds: { type: "integer", minimum: 5, maximum: 900 },
      error: { type: "string", minLength: 1, maxLength: 8000 },
      cancelled: { type: "boolean" },
    },
    additionalProperties: false,
    examples: [
      {
        workflowId: "workflow-1",
        leaseToken:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        error: "The command exited with status 1.",
        cancelled: false,
      },
    ],
  },
  WorkflowRunRequest: {
    type: "object",
    required: ["workflow"],
    properties: {
      trigger: { type: "string", maxLength: 500 },
      workflow: {
        type: "object",
        required: ["name", "steps"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 180 },
          trigger: { type: "string", maxLength: 500 },
          steps: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: { type: "string", minLength: 1, maxLength: 500 },
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
    examples: [
      {
        trigger: "manual run",
        workflow: {
          name: "Release readiness",
          steps: ["Inspect the diff", "Run focused checks"],
        },
      },
    ],
  },
  KnowledgeIngestRequest: {
    type: "object",
    required: ["itemId", "name", "content"],
    properties: {
      itemId: { type: "string", minLength: 1, maxLength: 120 },
      name: { type: "string", minLength: 1, maxLength: 240 },
      content: { type: "string", minLength: 1, maxLength: 250000 },
    },
    additionalProperties: false,
    examples: [
      {
        itemId: "release-notes",
        name: "Release notes",
        content:
          "The release improves retention analytics and shortens the review workflow.",
      },
    ],
  },
  RepositoryProposalRequest: {
    type: "object",
    required: ["files"],
    properties: {
      files: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: {
          type: "object",
          required: ["path", "content"],
          properties: {
            path: { type: "string", minLength: 1, maxLength: 1000 },
            content: { type: "string", maxLength: 524288 },
            expectedHash: {
              type: "string",
              pattern: "^[a-f0-9]{64}$",
            },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
    examples: [
      {
        files: [
          {
            path: "src/App.tsx",
            content: "export function App() { return null; }\n",
          },
        ],
      },
    ],
  },
  ProposalApprovalRequest: {
    type: "object",
    required: ["approved"],
    properties: {
      approved: { type: "boolean" },
    },
    additionalProperties: false,
    examples: [{ approved: true }],
  },
  RemovedResponse: {
    type: "object",
    required: ["removed"],
    properties: { removed: { const: true } },
    examples: [{ removed: true }],
  },
  LogoutResponse: {
    type: "object",
    required: ["loggedOut"],
    properties: { loggedOut: { const: true } },
    examples: [{ loggedOut: true }],
  },
  DisabledResponse: {
    type: "object",
    required: ["disabled"],
    properties: { disabled: { const: true } },
    examples: [{ disabled: true }],
  },
  DeletedResponse: {
    type: "object",
    required: ["deleted"],
    properties: { deleted: { const: true } },
    examples: [{ deleted: true }],
  },
  RevokedResponse: {
    type: "object",
    required: ["revoked"],
    properties: { revoked: { const: true } },
    examples: [{ revoked: true }],
  },
  ErrorEnvelope: {
    type: "object",
    required: ["error", "requestId"],
    properties: {
      error: {
        type: "object",
        required: ["code", "message"],
        properties: {
          code: {
            type: "string",
            examples: [
              "invalid_request",
              "unauthorized",
              "forbidden",
              "not_found",
              "conflict",
              "rate_limited",
              "internal_error",
            ],
          },
          message: { type: "string" },
          details: {
            type: ["object", "null"],
            additionalProperties: true,
          },
        },
      },
      requestId: schemaRef("RequestId"),
    },
    examples: [
      {
        error: {
          code: "invalid_request",
          message: "Request validation failed.",
          details: {
            fields: [
              { path: "message", message: "A message is required." },
            ],
          },
        },
        requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
      },
    ],
  },
};
