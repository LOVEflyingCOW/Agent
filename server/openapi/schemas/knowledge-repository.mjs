import { schemaRef } from "../helpers.mjs";

export const knowledgeRepositorySchemas = {
  RetrievalMetadata: {
    type: "object",
    required: ["provider", "model", "dimensions", "fallback"],
    properties: {
      provider: { enum: ["local", "remote"] },
      model: { type: "string" },
      dimensions: { type: "integer", minimum: 1 },
      fallback: { type: "boolean" },
      reason: { type: "string" },
    },
    examples: [
      {
        provider: "local",
        model: "feature-hash-v1",
        dimensions: 384,
        fallback: false,
      },
    ],
  },
  KnowledgeIngestResponse: {
    type: "object",
    required: [
      "itemId",
      "name",
      "chunks",
      "characters",
      "indexedAt",
      "retrieval",
    ],
    properties: {
      itemId: { type: "string" },
      name: { type: "string" },
      chunks: { type: "integer", minimum: 1 },
      characters: { type: "integer", minimum: 1 },
      indexedAt: schemaRef("DateTime"),
      retrieval: schemaRef("RetrievalMetadata"),
    },
    examples: [
      {
        itemId: "release-notes",
        name: "Release notes",
        chunks: 3,
        characters: 2500,
        indexedAt: "2026-12-10T08:00:00.000Z",
        retrieval: {
          provider: "local",
          model: "feature-hash-v1",
          dimensions: 384,
          fallback: false,
        },
      },
    ],
  },
  KnowledgeSearchResult: {
    type: "object",
    required: [
      "itemId",
      "name",
      "chunkIndex",
      "snippet",
      "score",
      "lexicalScore",
      "semanticScore",
      "embeddingProvider",
      "embeddingModel",
    ],
    properties: {
      itemId: { type: "string" },
      name: { type: "string" },
      chunkIndex: { type: "integer", minimum: 0 },
      snippet: { type: "string" },
      score: { type: "number" },
      lexicalScore: { type: "number" },
      semanticScore: { type: "number" },
      embeddingProvider: { type: "string" },
      embeddingModel: { type: "string" },
      embeddingDimension: { type: "integer" },
    },
    examples: [
      {
        itemId: "release-notes",
        name: "Release notes",
        chunkIndex: 0,
        snippet: "The release improves retention analytics.",
        score: 0.82,
        lexicalScore: 0.5,
        semanticScore: 0.32,
        embeddingProvider: "local",
        embeddingModel: "feature-hash-v1",
        embeddingDimension: 384,
      },
    ],
  },
  KnowledgeSearchResponse: {
    type: "object",
    required: ["results", "retrieval"],
    properties: {
      results: {
        type: "array",
        items: schemaRef("KnowledgeSearchResult"),
      },
      retrieval: schemaRef("RetrievalMetadata"),
    },
    examples: [
      {
        results: [],
        retrieval: {
          provider: "local",
          model: "feature-hash-v1",
          dimensions: 384,
          fallback: false,
        },
      },
    ],
  },
  RepositoryTreeResponse: {
    type: "object",
    required: ["files", "directories", "truncated"],
    properties: {
      files: {
        type: "array",
        items: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                path: { type: "string" },
                size: { type: "integer" },
                updatedAt: schemaRef("DateTime"),
              },
              additionalProperties: true,
            },
          ],
        },
      },
      directories: {
        type: "array",
        items: { type: "string" },
      },
      truncated: { type: "boolean" },
    },
    examples: [
      {
        files: ["src/App.tsx", "README.md"],
        directories: ["src"],
        truncated: false,
      },
    ],
  },
  RepositoryFileResponse: {
    type: "object",
    required: ["path", "content", "size", "updatedAt"],
    properties: {
      path: { type: "string" },
      content: { type: "string" },
      size: { type: "integer", minimum: 0 },
      updatedAt: schemaRef("DateTime"),
    },
    examples: [
      {
        path: "src/App.tsx",
        content: "export function App() { return null; }\n",
        size: 42,
        updatedAt: "2026-12-10T08:00:00.000Z",
      },
    ],
  },
  RepositorySearchResponse: {
    type: "object",
    required: ["query", "results", "truncated"],
    properties: {
      query: { type: "string" },
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            line: { type: "integer" },
            text: { type: "string" },
          },
          additionalProperties: true,
        },
      },
      truncated: { type: "boolean" },
    },
    examples: [
      {
        query: "createTandemApi",
        results: [
          {
            path: "server/app.mjs",
            line: 80,
            text: "export function createTandemApi(options = {}) {",
          },
        ],
        truncated: false,
      },
    ],
  },
  RepositoryQuota: {
    type: "object",
    required: ["maxFiles", "maxBytes", "fileCount", "totalBytes"],
    properties: {
      maxFiles: { type: "integer" },
      maxBytes: { type: "integer" },
      fileCount: { type: "integer" },
      totalBytes: { type: "integer" },
    },
    examples: [
      {
        maxFiles: 2000,
        maxBytes: 52428800,
        fileCount: 128,
        totalBytes: 1450000,
      },
    ],
  },
  RepositoryProposal: {
    type: "object",
    required: ["id", "workspaceId", "status", "files", "createdAt"],
    properties: {
      id: { type: "string" },
      workspaceId: { type: "string" },
      status: {
        enum: ["pending", "approved", "rejected", "applied", "expired"],
      },
      files: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "content"],
          properties: {
            path: { type: "string" },
            content: { type: "string" },
            expectedHash: {
              type: ["string", "null"],
              pattern: "^[a-f0-9]{64}$",
            },
            previousHash: {
              type: ["string", "null"],
              pattern: "^[a-f0-9]{64}$",
            },
          },
          additionalProperties: true,
        },
      },
      approvedBy: { type: ["string", "null"] },
      approvedAt: schemaRef("NullableDateTime"),
      appliedAt: schemaRef("NullableDateTime"),
      rejectedAt: schemaRef("NullableDateTime"),
      createdAt: schemaRef("DateTime"),
      updatedAt: schemaRef("DateTime"),
    },
    additionalProperties: true,
    examples: [
      {
        id: "proposal-1",
        workspaceId: "workspace-a",
        status: "pending",
        files: [
          {
            path: "src/App.tsx",
            content: "export function App() { return null; }\n",
            expectedHash: null,
            previousHash: null,
          },
        ],
        approvedBy: null,
        approvedAt: null,
        appliedAt: null,
        rejectedAt: null,
        createdAt: "2026-12-10T08:00:00.000Z",
        updatedAt: "2026-12-10T08:00:00.000Z",
      },
    ],
  },
  RepositoryProposalListResponse: {
    type: "object",
    required: ["proposals"],
    properties: {
      proposals: {
        type: "array",
        items: schemaRef("RepositoryProposal"),
      },
    },
    examples: [{ proposals: [] }],
  },
  RepositoryApplyResponse: {
    type: "object",
    required: ["proposal", "appliedFiles"],
    properties: {
      proposal: schemaRef("RepositoryProposal"),
      appliedFiles: {
        type: "array",
        items: { type: "string" },
      },
    },
    additionalProperties: true,
    examples: [
      {
        proposal: {
          id: "proposal-1",
          workspaceId: "workspace-a",
          status: "applied",
          files: [
            {
              path: "src/App.tsx",
              content: "export function App() { return null; }\n",
              expectedHash: null,
              previousHash: null,
            },
          ],
          approvedBy: "user-owner-a",
          approvedAt: "2026-12-10T08:01:00.000Z",
          appliedAt: "2026-12-10T08:01:01.000Z",
          rejectedAt: null,
          createdAt: "2026-12-10T08:00:00.000Z",
          updatedAt: "2026-12-10T08:01:01.000Z",
        },
        appliedFiles: ["src/App.tsx"],
      },
    ],
  },
  AuditEvent: {
    type: "object",
    required: [
      "id",
      "workspaceId",
      "actorUserId",
      "action",
      "resourceType",
      "resourceId",
      "metadata",
      "requestId",
      "createdAt",
    ],
    properties: {
      id: { type: "string" },
      workspaceId: { type: ["string", "null"] },
      actorUserId: { type: ["string", "null"] },
      action: { type: "string" },
      resourceType: { type: "string" },
      resourceId: { type: ["string", "null"] },
      metadata: { type: "object", additionalProperties: true },
      requestId: { type: ["string", "null"] },
      createdAt: schemaRef("DateTime"),
    },
    examples: [
      {
        id: "audit-1",
        workspaceId: "workspace-a",
        actorUserId: "user-owner-a",
        action: "workspace.saved",
        resourceType: "workspace",
        resourceId: "workspace-a",
        metadata: { revision: 2 },
        requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
        createdAt: "2026-12-10T08:00:00.000Z",
      },
    ],
  },
  AuditEventListResponse: {
    type: "object",
    required: ["events"],
    properties: {
      events: { type: "array", items: schemaRef("AuditEvent") },
    },
    examples: [{ events: [] }],
  },
  UsageEvent: {
    type: "object",
    required: [
      "id",
      "provider",
      "model",
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "estimatedCostMicros",
      "createdAt",
    ],
    properties: {
      id: { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      inputTokens: { type: "integer", minimum: 0 },
      outputTokens: { type: "integer", minimum: 0 },
      totalTokens: { type: "integer", minimum: 0 },
      estimatedCostMicros: { type: "integer", minimum: 0 },
      createdAt: schemaRef("DateTime"),
    },
    examples: [
      {
        id: "usage-1",
        provider: "openai-compatible",
        model: "model-name",
        inputTokens: 1200,
        outputTokens: 450,
        totalTokens: 1650,
        estimatedCostMicros: 3000,
        createdAt: "2026-12-10T08:00:00.000Z",
      },
    ],
  },
  UsageSummary: {
    type: "object",
    required: [
      "eventCount",
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "estimatedCostMicros",
    ],
    properties: {
      eventCount: { type: "integer", minimum: 0 },
      inputTokens: { type: "integer", minimum: 0 },
      outputTokens: { type: "integer", minimum: 0 },
      totalTokens: { type: "integer", minimum: 0 },
      estimatedCostMicros: { type: "integer", minimum: 0 },
    },
    examples: [
      {
        eventCount: 1,
        inputTokens: 1200,
        outputTokens: 450,
        totalTokens: 1650,
        estimatedCostMicros: 3000,
      },
    ],
  },
  UsageResponse: {
    type: "object",
    required: ["summary", "events"],
    properties: {
      summary: schemaRef("UsageSummary"),
      events: { type: "array", items: schemaRef("UsageEvent") },
    },
    examples: [
      {
        summary: {
          eventCount: 1,
          inputTokens: 1200,
          outputTokens: 450,
          totalTokens: 1650,
          estimatedCostMicros: 3000,
        },
        events: [],
      },
    ],
  },
};
