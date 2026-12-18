import { z } from "zod";
import { ApiError } from "./database.mjs";
import {
  TASK_GRAPH_KEY_PATTERN,
  TASK_GRAPH_LIMITS,
  TASK_NODE_KEY_PATTERN,
  TASK_ROLES,
} from "./task-graph.mjs";

const workspaceId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/);

export const workspaceSaveSchema = z
  .object({
    state: z.unknown(),
    revision: z.coerce.number().int().min(0),
  })
  .strict();

export const workflowRunSchema = z
  .object({
    trigger: z.string().trim().max(500).optional(),
    workflow: z
      .object({
        name: z.string().trim().min(1).max(180),
        trigger: z.string().trim().max(500).optional(),
        steps: z.array(z.string().trim().min(1).max(500)).min(1).max(12),
      })
      .strict(),
  })
  .strict();

export const knowledgeIngestSchema = z
  .object({
    itemId: z.string().trim().min(1).max(120),
    name: z.string().trim().min(1).max(240),
    content: z.string().min(1).max(250_000),
  })
  .strict();

export const repositoryProposalSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: z.string().min(1).max(1_000),
            content: z.string().max(512 * 1024),
            expectedHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();

export const proposalApprovalSchema = z
  .object({
    approved: z.boolean(),
  })
  .strict();

const chatAttachmentSchema = z
  .object({
    id: z.string().max(160).optional(),
    name: z.string().max(500).optional(),
    type: z.string().max(160).optional(),
    size: z.union([z.number(), z.string()]).optional(),
    source: z.string().max(500).optional(),
    content: z.string().max(250_000).optional(),
    dataUrl: z.string().max(6_000_000).optional(),
  })
  .strict();

const taskNodeKeySchema = z
  .string()
  .regex(
    TASK_NODE_KEY_PATTERN,
    "Node keys must use 1-64 lowercase letters, numbers, underscores, or hyphens and start with a letter.",
  );

const taskGraphKeySchema = z
  .string()
  .regex(
    TASK_GRAPH_KEY_PATTERN,
    "Graph keys must use 1-120 letters, numbers, dots, underscores, or hyphens.",
  );

const taskGraphEdgeSchema = z.union([
  z.tuple([taskNodeKeySchema, taskNodeKeySchema]),
  z
    .object({
      from: taskNodeKeySchema,
      to: taskNodeKeySchema,
    })
    .strict(),
]);

export const taskGraphNodeSchema = z
  .object({
    key: taskNodeKeySchema,
    role: z.enum(TASK_ROLES),
    title: z.string().trim().min(1).max(180),
    dependsOn: z
      .array(taskNodeKeySchema)
      .max(TASK_GRAPH_LIMITS.maxDependencies)
      .optional(),
    depth: z
      .number()
      .int()
      .min(1)
      .max(TASK_GRAPH_LIMITS.maxDepth)
      .optional(),
    sequence: z
      .number()
      .int()
      .min(1)
      .max(TASK_GRAPH_LIMITS.maxNodes)
      .optional(),
    timeoutMs: z
      .number()
      .int()
      .min(TASK_GRAPH_LIMITS.minTimeoutMs)
      .max(TASK_GRAPH_LIMITS.maxTimeoutMs)
      .optional(),
    maxAttempts: z
      .number()
      .int()
      .min(1)
      .max(TASK_GRAPH_LIMITS.maxAttempts)
      .optional(),
    retryDelayMs: z
      .number()
      .int()
      .min(0)
      .max(TASK_GRAPH_LIMITS.maxRetryDelayMs)
      .optional(),
    input: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const taskGraphSchema = z
  .object({
    key: taskGraphKeySchema.optional(),
    name: z.string().trim().min(1).max(180),
    version: z.number().int().min(1).max(100_000).optional(),
    maxConcurrency: z
      .number()
      .int()
      .min(1)
      .max(TASK_GRAPH_LIMITS.maxConcurrency)
      .optional(),
    depth: z
      .number()
      .int()
      .min(0)
      .max(TASK_GRAPH_LIMITS.maxDepth)
      .optional(),
    nodes: z
      .array(taskGraphNodeSchema)
      .min(1)
      .max(TASK_GRAPH_LIMITS.maxNodes),
    edges: z
      .array(taskGraphEdgeSchema)
      .max(TASK_GRAPH_LIMITS.maxNodes * TASK_GRAPH_LIMITS.maxDependencies)
      .optional(),
  })
  .strict()
  .superRefine((graph, context) => {
    const nodesByKey = new Map();
    for (const [index, node] of graph.nodes.entries()) {
      if (nodesByKey.has(node.key)) {
        context.addIssue({
          code: "custom",
          path: ["nodes", index, "key"],
          message: `Node identifier "${node.key}" must be unique.`,
        });
      } else {
        nodesByKey.set(node.key, node);
      }

      const serializedInput = JSON.stringify(node.input || {});
      if (serializedInput.length > TASK_GRAPH_LIMITS.maxNodeInputCharacters) {
        context.addIssue({
          code: "custom",
          path: ["nodes", index, "input"],
          message: `Node input must not exceed ${TASK_GRAPH_LIMITS.maxNodeInputCharacters} JSON characters.`,
        });
      }

      const dependencies = node.dependsOn || [];
      if (new Set(dependencies).size !== dependencies.length) {
        context.addIssue({
          code: "custom",
          path: ["nodes", index, "dependsOn"],
          message: "Node dependencies must be unique.",
        });
      }
    }

    /** @type {Map<string, Set<string>>} */
    const dependencySets = new Map(
      graph.nodes.map((node) => [node.key, new Set(node.dependsOn || [])]),
    );

    for (const [index, node] of graph.nodes.entries()) {
      const dependencies = dependencySets.get(node.key);
      if (!dependencies) continue;
      for (const [dependencyIndex, dependency] of (
        node.dependsOn || []
      ).entries()) {
        if (dependency === node.key) {
          context.addIssue({
            code: "custom",
            path: ["nodes", index, "dependsOn", dependencyIndex],
            message: `Node "${node.key}" cannot depend on itself.`,
          });
        } else if (!nodesByKey.has(dependency)) {
          context.addIssue({
            code: "custom",
            path: ["nodes", index, "dependsOn", dependencyIndex],
            message: `Node "${node.key}" depends on unknown node "${dependency}".`,
          });
        } else {
          dependencies.add(dependency);
        }
      }
    }

    for (const [index, edgeValue] of (graph.edges || []).entries()) {
      const edge = Array.isArray(edgeValue)
        ? { from: edgeValue[0], to: edgeValue[1] }
        : edgeValue;
      if (!nodesByKey.has(edge.from)) {
        context.addIssue({
          code: "custom",
          path: ["edges", index, "from"],
          message: `Edge references unknown node "${edge.from}".`,
        });
      }
      if (!nodesByKey.has(edge.to)) {
        context.addIssue({
          code: "custom",
          path: ["edges", index, "to"],
          message: `Edge references unknown node "${edge.to}".`,
        });
      }
      if (edge.from === edge.to) {
        context.addIssue({
          code: "custom",
          path: ["edges", index],
          message: `Node "${edge.to}" cannot depend on itself.`,
        });
      } else if (nodesByKey.has(edge.from) && nodesByKey.has(edge.to)) {
        dependencySets.get(edge.to)?.add(edge.from);
      }
    }

    for (const [index, node] of graph.nodes.entries()) {
      const dependencies = dependencySets.get(node.key);
      if (!dependencies) continue;
      if (dependencies.size > TASK_GRAPH_LIMITS.maxDependencies) {
        context.addIssue({
          code: "custom",
          path: ["nodes", index, "dependsOn"],
          message: `Node "${node.key}" can include at most ${TASK_GRAPH_LIMITS.maxDependencies} dependencies.`,
        });
      }
    }

    /** @type {Map<string, number>} */
    const indegree = new Map(
      graph.nodes.map((node) => [
        node.key,
        dependencySets.get(node.key)?.size || 0,
      ]),
    );
    /** @type {Map<string, string[]>} */
    const dependents = new Map(
      graph.nodes.map((node) => [node.key, []]),
    );
    for (const node of graph.nodes) {
      const dependencies = dependencySets.get(node.key);
      if (!dependencies) continue;
      for (const dependency of dependencies) {
        dependents.get(dependency)?.push(node.key);
      }
    }
    const queue = graph.nodes
      .filter((node) => indegree.get(node.key) === 0)
      .map((node) => node.key);
    /** @type {string[]} */
    const ordered = [];
    /** @type {Map<string, number>} */
    const depthByKey = new Map();
    while (queue.length) {
      const key = queue.shift();
      if (key === undefined) break;
      ordered.push(key);
      const depth =
        1 +
        Math.max(
          0,
          ...[...(dependencySets.get(key) || [])].map(
            (dependency) => depthByKey.get(dependency) || 0,
          ),
        );
      depthByKey.set(key, depth);
      for (const dependent of dependents.get(key) || []) {
        indegree.set(dependent, (indegree.get(dependent) || 0) - 1);
        if (indegree.get(dependent) === 0) queue.push(dependent);
      }
    }
    if (ordered.length !== graph.nodes.length) {
      context.addIssue({
        code: "custom",
        path: ["nodes"],
        message: "The task graph contains a dependency cycle.",
      });
      return;
    }

    const sequenceByKey = new Map(
      ordered.map((key, index) => [key, index + 1]),
    );
    for (const [index, node] of graph.nodes.entries()) {
      const expectedSequence = sequenceByKey.get(node.key);
      if (
        node.sequence !== undefined &&
        node.sequence !== expectedSequence
      ) {
        context.addIssue({
          code: "custom",
          path: ["nodes", index, "sequence"],
          message: `Node sequence must be ${expectedSequence} for this topology.`,
        });
      }
      const expectedDepth = depthByKey.get(node.key) ?? 0;
      if (node.depth !== undefined && node.depth !== expectedDepth) {
        context.addIssue({
          code: "custom",
          path: ["nodes", index, "depth"],
          message: `Node depth must be ${expectedDepth} for this topology.`,
        });
      }
      if (expectedDepth > TASK_GRAPH_LIMITS.maxDepth) {
        context.addIssue({
          code: "custom",
          path: ["nodes", index, "depth"],
          message: `The task graph exceeds the maximum depth of ${TASK_GRAPH_LIMITS.maxDepth}.`,
        });
      }
    }

    const graphDepth = Math.max(0, ...depthByKey.values());
    if (graph.depth !== undefined && graph.depth !== graphDepth) {
      context.addIssue({
        code: "custom",
        path: ["depth"],
        message: `Graph depth must be ${graphDepth} for this topology.`,
      });
    }
  });

export function hasChatAttachmentContent(attachments) {
  return (Array.isArray(attachments) ? attachments : []).some((attachment) =>
    ["content", "dataUrl", "source"].some(
      (field) =>
        typeof attachment?.[field] === "string" &&
        attachment[field].trim().length > 0,
    ),
  );
}

export const chatSchema = z
  .object({
    message: z.string().trim().max(120_000).optional().default(""),
    attachments: z.array(chatAttachmentSchema).max(12).optional(),
    conversationId: z.string().max(120).optional(),
    projectId: z.string().max(120).optional(),
    history: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: z.string().max(120_000),
          })
          .strict(),
      )
      .max(30)
      .optional(),
    knowledge: z
      .array(
        z
          .object({
            itemId: z.string().trim().min(1).max(120),
            name: z.string().trim().min(1).max(240),
            chunkIndex: z.number().int().min(0).max(1_000_000).optional(),
            score: z.number().finite().optional(),
            snippet: z.string().max(2_000),
            indexedAt: z.string().max(80).optional(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    options: z
      .object({
        agentMode: z.enum(["team", "solo", "dag"]).optional(),
        contextMode: z.enum(["workspace", "knowledge", "none"]).optional(),
        taskGraph: taskGraphSchema.optional(),
      })
      .strict()
      .optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const hasMessage = value.message.trim().length > 0;
    const hasAttachment = hasChatAttachmentContent(value.attachments);
    if (!hasMessage && !hasAttachment) {
      context.addIssue({
        code: "custom",
        path: ["message"],
        message: "A message or attachment with content is required.",
      });
    }
  });

export const workerRegistrationSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    leaseSeconds: z.coerce.number().int().min(5).max(900).optional(),
    capabilities: z
      .object({
        roles: z
          .array(z.enum(["researcher", "coder", "reviewer", "synthesizer"]))
          .min(1)
          .max(12)
          .refine((roles) => new Set(roles).size === roles.length, {
            message: "Worker roles must be unique.",
          }),
        labels: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
        maxConcurrency: z.coerce.number().int().min(1).max(32).optional(),
        sandbox: z.enum(["container", "process-only"]).optional(),
      })
      .strict(),
  })
  .strict();

export const workerHeartbeatSchema = z
  .object({
    leaseSeconds: z.coerce.number().int().min(5).max(900).optional(),
  })
  .strict();

export const workerSigningKeySchema = z
  .object({
    publicKeyPem: z.string().trim().min(80).max(4_096),
  })
  .strict();

export const workerAttestationChallengeSchema = z
  .object({
    keyId: z.string().trim().min(1).max(120),
  })
  .strict();

export const workerAttestationClaimsSchema = z
  .object({
    protocolVersion: z.string().trim().min(1).max(120),
    challengeId: z.string().trim().min(1).max(120),
    nonce: z.string().trim().min(32).max(256),
    keyId: z.string().trim().min(1).max(120),
    workerId: z.string().trim().min(1).max(120),
    workspaceId,
    runtime: z.string().trim().min(1).max(32),
    serverVersion: z.string().trim().min(1).max(120),
    sandbox: z.string().trim().min(1).max(32),
    image: z.string().trim().min(1).max(512),
    imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/i),
    issuedAt: z.string().trim().min(20).max(40),
    expiresAt: z.string().trim().min(20).max(40),
  })
  .strict();

export const workerAttestationSchema = z
  .object({
    challengeId: z.string().trim().min(1).max(120),
    keyId: z.string().trim().min(1).max(120),
    claims: workerAttestationClaimsSchema,
    signature: z.string().regex(/^[A-Za-z0-9_-]{80,128}$/),
  })
  .strict();

export const workerClaimSchema = z
  .object({
    workflowId: z.string().trim().min(1).max(120).optional(),
    roles: z
      .array(z.enum(["researcher", "coder", "reviewer", "synthesizer"]))
      .max(12)
      .refine((roles) => new Set(roles).size === roles.length, {
        message: "Worker roles must be unique.",
      })
      .optional(),
    leaseSeconds: z.coerce.number().int().min(5).max(900).optional(),
  })
  .strict();

export const workerLeaseSchema = z
  .object({
    workflowId: z.string().trim().min(1).max(120),
    leaseToken: z.string().regex(/^[a-f0-9]{64}$/i),
    leaseSeconds: z.coerce.number().int().min(5).max(900).optional(),
  })
  .strict();

export const workerCompletionSchema = workerLeaseSchema
  .extend({
    output: z.unknown().optional(),
  })
  .strict();

export const workerFailureSchema = workerLeaseSchema
  .extend({
    error: z.string().trim().min(1).max(8_000),
    cancelled: z.boolean().optional(),
  })
  .strict();

export const workflowEventQuerySchema = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(2_000).optional(),
});

export const agentWorkflowResumeSchema = z
  .object({
    after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    agentRunId: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export const agentWorkflowCancelSchema = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const distributedWorkflowCreateSchema = z.union([
  z
    .object({
      taskGraph: taskGraphSchema,
      agentRunId: z.string().trim().min(1).max(80).optional(),
    })
    .strict()
    .transform(({ taskGraph, agentRunId }) => ({
      ...taskGraph,
      ...(agentRunId ? { agentRunId } : {}),
    })),
  z
    .object({
      graph: taskGraphSchema,
      agentRunId: z.string().trim().min(1).max(80).optional(),
    })
    .strict()
    .transform(({ graph, agentRunId }) => ({
      ...graph,
      ...(agentRunId ? { agentRunId } : {}),
    })),
  taskGraphSchema,
]);

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  conversationId: z.string().trim().min(1).max(120).optional(),
});

export const conversationCreateSchema = z
  .object({
    conversationId: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
      .optional(),
    title: z.string().trim().min(1).max(240).optional(),
  })
  .strict();

export const conversationUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(240).optional(),
    summary: z.string().max(8_000).optional(),
    status: z.enum(["active", "archived"]).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one conversation field is required.",
  });

export const conversationListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: z.string().trim().min(20).max(40).optional(),
  includeArchived: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});

export const conversationMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  beforeSequence: z.coerce
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
});

export const plannerRunCreateSchema = z
  .object({
    prompt: z.string().trim().min(1).max(120_000),
    conversationId: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const plannerRunListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const deadLetterListQuerySchema = z.object({
  status: z.enum(["pending", "replayed", "ignored"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const providerDowngradeSchema = z
  .object({
    reason: z.string().trim().min(1).max(1_000),
  })
  .strict();

export const providerRollbackSchema = z
  .object({
    transitionId: z.string().trim().min(1).max(120).optional(),
    reason: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict();

export const externalMetricSnapshotSchema = z
  .object({
    observedProcess: z.string().trim().min(1).max(240),
    observedAt: z.string().trim().min(20).max(40).optional(),
    metrics: z.record(z.string(), z.unknown()),
  })
  .strict();

export const externalMetricListQuerySchema = z.object({
  since: z.string().trim().min(20).max(40).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const externalMetricAggregateQuerySchema = z.object({
  since: z.string().trim().min(20).max(40).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const workflowIdSchema = workspaceId
  .or(z.string().trim().min(1).max(120));

export function parseRequest(schema, value) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ApiError(400, "Request validation failed.", {
    fields: result.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    })),
  });
}
