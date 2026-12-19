import { schemaRef } from "../helpers.mjs";

export const authWorkspaceWorkflowSchemas = {
  ConversationCreateRequest: {
    type: "object",
    properties: {
      conversationId: { type: "string", minLength: 1, maxLength: 120 },
      title: { type: "string", minLength: 1, maxLength: 240 },
    },
    additionalProperties: false,
  },
  ConversationUpdateRequest: {
    type: "object",
    minProperties: 1,
    properties: {
      title: { type: "string", minLength: 1, maxLength: 240 },
      summary: { type: "string", maxLength: 8000 },
      status: { enum: ["active", "archived"] },
    },
    additionalProperties: false,
  },
  MfaStatus: {
    type: "object",
    required: ["enabled", "enabledAt", "pending", "pendingExpiresAt"],
    properties: {
      enabled: { type: "boolean" },
      enabledAt: schemaRef("NullableDateTime"),
      pending: { type: "boolean" },
      pendingExpiresAt: schemaRef("NullableDateTime"),
    },
    examples: [
      {
        enabled: false,
        enabledAt: null,
        pending: false,
        pendingExpiresAt: null,
      },
    ],
  },
  AuthResult: {
    type: "object",
    required: ["user", "workspaces", "session"],
    properties: {
      user: schemaRef("User"),
      workspaces: {
        type: "array",
        items: schemaRef("WorkspaceSummary"),
      },
      session: schemaRef("Session"),
    },
    examples: [
      {
        user: {
          id: "user-owner-a",
          email: "owner@example.test",
          displayName: "Owner",
          createdAt: "2026-12-10T08:00:00.000Z",
        },
        workspaces: [
          {
            id: "workspace-a",
            name: "Release workspace",
            revision: 1,
            role: "owner",
            createdAt: "2026-12-10T08:00:00.000Z",
            updatedAt: "2026-12-10T08:00:00.000Z",
          },
        ],
        session: {
          expiresAt: "2026-12-17T08:00:00.000Z",
          createdAt: "2026-12-10T08:00:00.000Z",
          mfaVerifiedAt: null,
          reauthenticatedAt: null,
        },
      },
    ],
  },
  SessionResponse: {
    type: "object",
    required: ["user", "session", "mfa", "workspaces"],
    properties: {
      user: schemaRef("User"),
      session: schemaRef("Session"),
      mfa: schemaRef("MfaStatus"),
      workspaces: {
        type: "array",
        items: schemaRef("WorkspaceSummary"),
      },
    },
    examples: [
      {
        user: {
          id: "user-owner-a",
          email: "owner@example.test",
          displayName: "Owner",
        },
        session: {
          expiresAt: "2026-12-17T08:00:00.000Z",
          createdAt: null,
          mfaVerifiedAt: null,
          reauthenticatedAt: null,
        },
        mfa: {
          enabled: false,
          enabledAt: null,
          pending: false,
          pendingExpiresAt: null,
        },
        workspaces: [],
      },
    ],
  },
  MfaChallengeResponse: {
    type: "object",
    required: ["mfaRequired", "challengeToken", "expiresAt"],
    properties: {
      mfaRequired: { const: true },
      challengeToken: { type: "string" },
      expiresAt: schemaRef("DateTime"),
    },
    examples: [
      {
        mfaRequired: true,
        challengeToken: "a-secret-challenge-token-returned-once",
        expiresAt: "2026-12-10T08:05:00.000Z",
      },
    ],
  },
  ReauthenticationResponse: {
    type: "object",
    required: ["reauthenticatedAt", "method"],
    properties: {
      reauthenticatedAt: schemaRef("DateTime"),
      method: { enum: ["password", "totp", "recovery"] },
    },
    examples: [
      {
        reauthenticatedAt: "2026-12-10T08:00:00.000Z",
        method: "password",
      },
    ],
  },
  TotpEnrollmentResponse: {
    type: "object",
    required: ["secret", "otpauthUri", "expiresAt"],
    properties: {
      secret: { type: "string" },
      otpauthUri: { type: "string" },
      expiresAt: schemaRef("DateTime"),
    },
    examples: [
      {
        secret: "JBSWY3DPEHPK3PXP",
        otpauthUri:
          "otpauth://totp/Tandem:owner%40example.test?secret=JBSWY3DPEHPK3PXP",
        expiresAt: "2026-12-10T08:10:00.000Z",
      },
    ],
  },
  MfaActivationResponse: {
    type: "object",
    required: ["enabled", "recoveryCodes"],
    properties: {
      enabled: { const: true },
      recoveryCodes: {
        type: "array",
        items: { type: "string" },
      },
    },
    examples: [
      {
        enabled: true,
        recoveryCodes: ["ABCDE-12345", "FGHIJ-67890"],
      },
    ],
  },
  RecoveryCodesResponse: {
    type: "object",
    required: ["recoveryCodes"],
    properties: {
      recoveryCodes: {
        type: "array",
        items: { type: "string" },
      },
    },
    examples: [{ recoveryCodes: ["ABCDE-12345", "FGHIJ-67890"] }],
  },
  MfaDisableResponse: {
    type: "object",
    required: ["enabled", "revokedSessions"],
    properties: {
      enabled: { const: false },
      revokedSessions: { type: "integer", minimum: 0 },
    },
    examples: [{ enabled: false, revokedSessions: 2 }],
  },
  RevokedSessionsResponse: {
    type: "object",
    required: ["revokedSessions"],
    properties: {
      revokedSessions: { type: "integer", minimum: 0 },
    },
    examples: [{ revokedSessions: 2 }],
  },
  WorkspaceListResponse: {
    type: "object",
    required: ["workspaces"],
    properties: {
      workspaces: {
        type: "array",
        items: schemaRef("WorkspaceSummary"),
      },
    },
    examples: [{ workspaces: [] }],
  },
  Member: {
    type: "object",
    required: ["workspaceId", "userId", "role", "createdAt"],
    properties: {
      workspaceId: { type: "string" },
      userId: { type: "string" },
      email: { type: "string", format: "email" },
      displayName: { type: "string" },
      role: { enum: ["owner", "viewer"] },
      createdAt: schemaRef("DateTime"),
    },
    examples: [
      {
        workspaceId: "workspace-a",
        userId: "user-owner-a",
        email: "owner@example.test",
        displayName: "Owner",
        role: "owner",
        createdAt: "2026-12-10T08:00:00.000Z",
      },
    ],
  },
  MemberListResponse: {
    type: "object",
    required: ["members"],
    properties: {
      members: { type: "array", items: schemaRef("Member") },
    },
    examples: [{ members: [] }],
  },
  MemberResponse: {
    type: "object",
    required: ["member"],
    properties: { member: schemaRef("Member") },
    examples: [
      {
        member: {
          workspaceId: "workspace-a",
          userId: "user-viewer-a",
          email: "viewer@example.test",
          displayName: "Viewer",
          role: "viewer",
          createdAt: "2026-12-10T08:00:00.000Z",
        },
      },
    ],
  },
  TaskGraphNode: {
    type: "object",
    required: ["key", "role", "title"],
    properties: {
      key: {
        type: "string",
        pattern: "^[a-z][a-z0-9_-]{0,63}$",
      },
      role: { enum: ["researcher", "coder", "reviewer", "synthesizer"] },
      title: { type: "string", minLength: 1, maxLength: 180 },
      dependsOn: {
        type: "array",
        maxItems: 24,
        items: {
          type: "string",
          pattern: "^[a-z][a-z0-9_-]{0,63}$",
        },
      },
      depth: { type: "integer", minimum: 1, maximum: 24 },
      sequence: { type: "integer", minimum: 1, maximum: 128 },
      timeoutMs: { type: "integer", minimum: 1000, maximum: 600000 },
      maxAttempts: { type: "integer", minimum: 1, maximum: 10 },
      retryDelayMs: { type: "integer", minimum: 0, maximum: 600000 },
      input: { type: "object", additionalProperties: true },
    },
    additionalProperties: false,
    examples: [
      {
        key: "research",
        role: "researcher",
        title: "Inspect the repository and gather evidence",
        timeoutMs: 120000,
        maxAttempts: 2,
        retryDelayMs: 500,
      },
    ],
  },
  TaskGraph: {
    type: "object",
    required: ["name", "nodes"],
    properties: {
      key: { type: "string", minLength: 1, maxLength: 120 },
      name: { type: "string", minLength: 1, maxLength: 180 },
      version: { type: "integer", minimum: 1 },
      maxConcurrency: { type: "integer", minimum: 1, maximum: 8 },
      depth: { type: "integer", minimum: 0, maximum: 24 },
      nodes: {
        type: "array",
        minItems: 1,
        maxItems: 128,
        items: schemaRef("TaskGraphNode"),
      },
      edges: {
        type: "array",
        items: {
          oneOf: [
            {
              type: "array",
              prefixItems: [{ type: "string" }, { type: "string" }],
              minItems: 2,
              maxItems: 2,
            },
            {
              type: "object",
              required: ["from", "to"],
              properties: {
                from: { type: "string" },
                to: { type: "string" },
              },
              additionalProperties: false,
            },
          ],
        },
      },
    },
    additionalProperties: false,
    examples: [
      {
        key: "release-review",
        name: "Release review",
        maxConcurrency: 2,
        nodes: [
          {
            key: "research",
            role: "researcher",
            title: "Inspect the change",
          },
          {
            key: "review",
            role: "reviewer",
            title: "Review risks",
            dependsOn: ["research"],
          },
        ],
      },
    ],
  },
  ChatAttachmentInput: {
    type: "object",
    properties: {
      id: { type: "string", maxLength: 160 },
      name: { type: "string", maxLength: 500 },
      type: { type: "string", maxLength: 160 },
      size: { type: ["number", "string"] },
      source: { type: "string", maxLength: 500 },
      content: {
        type: "string",
        maxLength: 250000,
        description:
          "Inline UTF-8 content. Use either content or dataUrl for a readable attachment.",
      },
      dataUrl: {
        type: "string",
        maxLength: 6000000,
        description:
          "Base64 data URL. Decoded bytes must not exceed 4 MiB per attachment.",
      },
    },
    additionalProperties: false,
    examples: [
      {
        id: "attachment-1",
        name: "architecture.png",
        type: "image/png",
        size: 18240,
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      },
    ],
  },
  AttachmentParseMetadata: {
    type: "object",
    required: [
      "kind",
      "detectedType",
      "status",
      "decodedBytes",
      "omitted",
      "truncated",
    ],
    properties: {
      kind: { enum: ["image", "document", "text", "archive", "file"] },
      detectedType: { type: "string" },
      status: {
        enum: [
          "parsed",
          "ready-for-vision",
          "unavailable",
          "rejected",
          "unreadable",
          "unsupported",
        ],
      },
      declaredTypeMismatch: {
        type: "string",
        description:
          "The client-declared MIME type when it disagreed with byte inspection.",
      },
      decodedBytes: { type: "integer", minimum: 0 },
      omitted: { type: "boolean" },
      truncated: { type: "boolean" },
      truncationReason: { type: "string" },
      reason: {
        type: "string",
        description:
          "Why an unavailable, rejected, unreadable, or unsupported attachment was not parsed.",
      },
      parseWarning: { type: "string" },
    },
    additionalProperties: true,
    examples: [
      {
        kind: "document",
        detectedType: "application/pdf",
        status: "parsed",
        decodedBytes: 248100,
        omitted: false,
        truncated: false,
        pageCount: 6,
      },
    ],
  },
  ChatAttachment: {
    type: "object",
    description:
      "Server-normalized attachment passed to an agent. Type detection and parse metadata are derived from bytes, not client claims.",
    properties: {
      id: { type: "string", maxLength: 160 },
      name: { type: "string", maxLength: 500 },
      type: { type: "string", maxLength: 160 },
      size: { type: ["number", "string"] },
      source: { type: "string", maxLength: 500 },
      content: { type: "string", maxLength: 250000 },
      dataUrl: {
        type: ["string", "null"],
        description:
          "A normalized raster data URL when the attachment is vision-readable; otherwise null.",
      },
      parsedText: {
        type: "string",
        maxLength: 120000,
        description:
          "Text extracted by the server and bounded per attachment.",
      },
      parse: schemaRef("AttachmentParseMetadata"),
    },
    additionalProperties: false,
    examples: [
      {
        id: "attachment-1",
        name: "architecture.png",
        type: "image/png",
        size: 18240,
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        parsedText: "",
        parse: {
          kind: "image",
          detectedType: "image/png",
          status: "ready-for-vision",
          decodedBytes: 18240,
          omitted: false,
          truncated: false,
        },
      },
    ],
  },
  ChatRequest: {
    type: "object",
    properties: {
      message: { type: "string", maxLength: 120000 },
      attachments: {
        type: "array",
        maxItems: 12,
        items: schemaRef("ChatAttachmentInput"),
      },
      conversationId: { type: "string", maxLength: 120 },
      projectId: { type: "string", maxLength: 120 },
      history: {
        type: "array",
        maxItems: 30,
        items: {
          type: "object",
          required: ["role", "content"],
          properties: {
            role: { enum: ["user", "assistant"] },
            content: { type: "string", maxLength: 120000 },
          },
          additionalProperties: true,
        },
      },
      knowledge: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          required: ["itemId", "name", "snippet"],
          properties: {
            itemId: { type: "string", maxLength: 120 },
            name: { type: "string", maxLength: 240 },
            snippet: { type: "string", maxLength: 2000 },
          },
          additionalProperties: true,
        },
      },
      options: {
        type: "object",
        properties: {
          agentMode: { enum: ["team", "solo", "dag"] },
          contextMode: { enum: ["workspace", "knowledge", "none"] },
          taskGraph: schemaRef("TaskGraph"),
        },
        additionalProperties: true,
      },
      settings: { type: "object", additionalProperties: true },
    },
    additionalProperties: true,
    examples: [
      {
        message: "Review this release and list the highest risks.",
        options: {
          agentMode: "dag",
          contextMode: "workspace",
          taskGraph: {
            name: "Release review",
            nodes: [
              {
                key: "research",
                role: "researcher",
                title: "Inspect the repository",
              },
              {
                key: "review",
                role: "reviewer",
                title: "Review findings",
                dependsOn: ["research"],
              },
            ],
          },
        },
      },
    ],
  },
  ExecutionReceiptProposal: {
    type: "object",
    required: ["proposalId", "path", "additions", "deletions"],
    properties: {
      proposalId: { type: "string", minLength: 1 },
      path: { type: "string", minLength: 1 },
      additions: { type: "integer", minimum: 0 },
      deletions: { type: "integer", minimum: 0 },
    },
    additionalProperties: false,
    examples: [
      {
        proposalId: "proposal-1",
        path: "snake/index.html",
        additions: 186,
        deletions: 0,
      },
    ],
  },
  ExecutionReceipt: {
    type: "object",
    required: [
      "version",
      "status",
      "filesChanged",
      "proposalCount",
      "proposals",
      "summary",
    ],
    properties: {
      version: { const: 1 },
      status: {
        enum: ["answer_only", "proposal_ready"],
        description:
          "answer_only means no durable repository action occurred. proposal_ready means at least one completed repository_propose trace created a review proposal; it does not mean a file was changed.",
      },
      filesChanged: {
        const: 0,
        description:
          "Chat and workflow runs propose changes for explicit approval; they never apply repository writes.",
      },
      proposalCount: { type: "integer", minimum: 0 },
      proposals: {
        type: "array",
        items: schemaRef("ExecutionReceiptProposal"),
      },
      summary: { type: "string" },
    },
    additionalProperties: false,
    examples: [
      {
        version: 1,
        status: "proposal_ready",
        filesChanged: 0,
        proposalCount: 1,
        proposals: [
          {
            proposalId: "proposal-1",
            path: "snake/index.html",
            additions: 186,
            deletions: 0,
          },
        ],
        summary:
          "No repository files were changed. 1 durable proposal is awaiting human approval.",
      },
    ],
  },
  ExecutionArtifact: {
    type: "object",
    required: [
      "proposalId",
      "title",
      "path",
      "additions",
      "deletions",
    ],
    properties: {
      proposalId: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1 },
      path: { type: "string", minLength: 1 },
      additions: { type: "integer", minimum: 0 },
      deletions: { type: "integer", minimum: 0 },
    },
    additionalProperties: false,
    examples: [
      {
        proposalId: "proposal-1",
        title: "Create the Snake game",
        path: "snake/index.html",
        additions: 186,
        deletions: 0,
      },
    ],
  },
  AgentTask: {
    type: "object",
    required: [
      "id",
      "workflowId",
      "workspaceId",
      "key",
      "role",
      "title",
      "sequence",
      "status",
      "dependsOn",
      "attemptCount",
      "maxAttempts",
    ],
    properties: {
      id: { type: "string" },
      workflowId: { type: "string" },
      workspaceId: { type: "string" },
      key: { type: "string" },
      role: { enum: ["researcher", "coder", "reviewer", "synthesizer"] },
      title: { type: "string" },
      sequence: { type: "integer" },
      status: {
        enum: [
          "queued",
          "running",
          "completed",
          "failed",
          "cancelled",
          "skipped",
        ],
      },
      input: { type: "object", additionalProperties: true },
      output: {},
      error: { type: ["string", "null"] },
      dependsOn: {
        type: "array",
        items: { type: "string" },
      },
      maxAttempts: { type: "integer" },
      retryDelayMs: { type: "integer" },
      timeoutMs: { type: "integer" },
      availableAt: schemaRef("DateTime"),
      attemptCount: { type: "integer" },
      createdAt: schemaRef("DateTime"),
      startedAt: schemaRef("NullableDateTime"),
      completedAt: schemaRef("NullableDateTime"),
    },
    examples: [
      {
        id: "task-1",
        workflowId: "workflow-1",
        workspaceId: "workspace-a",
        key: "research",
        role: "researcher",
        title: "Inspect the repository",
        sequence: 1,
        status: "queued",
        dependsOn: [],
        attemptCount: 0,
        maxAttempts: 2,
      },
    ],
  },
  WorkflowProgress: {
    type: "object",
    required: [
      "queued",
      "running",
      "completed",
      "failed",
      "cancelled",
      "total",
    ],
    properties: {
      queued: { type: "integer" },
      running: { type: "integer" },
      completed: { type: "integer" },
      failed: { type: "integer" },
      cancelled: { type: "integer" },
      total: { type: "integer" },
    },
    examples: [
      {
        queued: 1,
        running: 0,
        completed: 1,
        failed: 0,
        cancelled: 0,
        total: 2,
      },
    ],
  },
  AgentWorkflow: {
    type: "object",
    required: [
      "id",
      "workspaceId",
      "key",
      "name",
      "version",
      "status",
      "graph",
      "maxConcurrency",
      "tasks",
      "progress",
    ],
    properties: {
      id: { type: "string" },
      workspaceId: { type: "string" },
      agentRunId: { type: ["string", "null"] },
      key: { type: "string" },
      name: { type: "string" },
      version: { type: "integer" },
      status: {
        enum: [
          "running",
          "interrupted",
          "completed",
          "failed",
          "cancelled",
        ],
      },
      graph: schemaRef("TaskGraph"),
      checkpoint: { type: ["object", "null"], additionalProperties: true },
      maxConcurrency: { type: "integer" },
      error: { type: ["string", "null"] },
      createdAt: schemaRef("DateTime"),
      startedAt: schemaRef("DateTime"),
      completedAt: schemaRef("NullableDateTime"),
      tasks: {
        type: "array",
        items: schemaRef("AgentTask"),
      },
      progress: schemaRef("WorkflowProgress"),
    },
    examples: [
      {
        id: "workflow-1",
        workspaceId: "workspace-a",
        agentRunId: "run-1",
        key: "release-review",
        name: "Release review",
        version: 1,
        status: "running",
        graph: { name: "Release review", nodes: [] },
        checkpoint: null,
        maxConcurrency: 2,
        error: null,
        createdAt: "2026-12-10T08:00:00.000Z",
        startedAt: "2026-12-10T08:00:00.000Z",
        completedAt: null,
        tasks: [],
        progress: {
          queued: 0,
          running: 0,
          completed: 0,
          failed: 0,
          cancelled: 0,
          total: 0,
        },
      },
    ],
  },
  AgentWorkflowListResponse: {
    type: "object",
    required: ["workflows"],
    properties: {
      workflows: {
        type: "array",
        items: schemaRef("AgentWorkflow"),
      },
    },
    examples: [{ workflows: [] }],
  },
  AgentWorkflowCancelResponse: {
    type: "object",
    required: ["workflow"],
    properties: { workflow: schemaRef("AgentWorkflow") },
    examples: [
      {
        workflow: {
          id: "workflow-1",
          workspaceId: "workspace-a",
          agentRunId: "run-1",
          key: "release-review",
          name: "Release review",
          version: 1,
          status: "cancelled",
          graph: {
            name: "Release review",
            nodes: [
              {
                key: "research",
                role: "researcher",
                title: "Inspect the repository",
              },
            ],
          },
          checkpoint: null,
          maxConcurrency: 2,
          error: null,
          createdAt: "2026-12-10T08:00:00.000Z",
          startedAt: "2026-12-10T08:00:00.000Z",
          completedAt: "2026-12-10T08:00:30.000Z",
          tasks: [],
          progress: {
            queued: 0,
            running: 0,
            completed: 0,
            failed: 0,
            cancelled: 1,
            total: 1,
          },
        },
      },
    ],
  },
  WorkflowEvent: {
    type: "object",
    required: ["sequence", "type", "payload", "createdAt"],
    properties: {
      sequence: { type: "integer", minimum: 1 },
      type: { type: "string" },
      payload: { type: "object", additionalProperties: true },
      createdAt: schemaRef("DateTime"),
    },
    examples: [
      {
        sequence: 1,
        type: "workflow.started",
        payload: { taskCount: 2, maxConcurrency: 2 },
        createdAt: "2026-12-10T08:00:00.000Z",
      },
    ],
  },
  WorkflowEventListResponse: {
    type: "object",
    required: ["workflowId", "after", "events"],
    properties: {
      workflowId: { type: "string" },
      after: { type: "integer", minimum: 0 },
      events: {
        type: "array",
        items: schemaRef("WorkflowEvent"),
      },
    },
    examples: [
      {
        workflowId: "workflow-1",
        after: 0,
        events: [],
      },
    ],
  },
  WorkerEventListResponse: {
    type: "object",
    required: ["workflowId", "events"],
    properties: {
      workflowId: { type: "string" },
      events: {
        type: "array",
        items: schemaRef("WorkflowEvent"),
      },
    },
    examples: [{ workflowId: "workflow-1", events: [] }],
  },
};
