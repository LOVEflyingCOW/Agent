import { securitySchemes, parameters } from "./components.mjs";
import { systemAuthPaths } from "./paths/system-auth.mjs";
import { workspaceConversationPaths } from "./paths/workspace-conversations.mjs";
import { operationPaths } from "./paths/operations.mjs";
import { agentWorkflowPaths } from "./paths/agent-workflows.mjs";
import { workerPaths } from "./paths/workers.mjs";
import { runKnowledgePaths } from "./paths/runs-knowledge.mjs";
import { systemConversationSchemas } from "./schemas/system-conversations.mjs";
import { authWorkspaceWorkflowSchemas } from "./schemas/auth-workspace-workflows.mjs";
import { workerRunSchemas } from "./schemas/workers-runs.mjs";
import { knowledgeRepositorySchemas } from "./schemas/knowledge-repository.mjs";
import { requestErrorSchemas } from "./schemas/requests-errors.mjs";

const paths = {
  ...systemAuthPaths,
  ...workspaceConversationPaths,
  ...operationPaths,
  ...agentWorkflowPaths,
  ...workerPaths,
  ...runKnowledgePaths,
};

const schemas = {
  ...systemConversationSchemas,
  ...authWorkspaceWorkflowSchemas,
  ...workerRunSchemas,
  ...knowledgeRepositorySchemas,
  ...requestErrorSchemas,
};

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Tandem Agent Workspace API",
    version: "0.5.0",
    description:
      "Cookie-session API for tenant-isolated workspaces, durable conversations, autonomous planning, provider rollback, dead-letter recovery, multimodal attachment parsing, external metrics, repository proposals, durable agent workflows, and server-sent agent streams. The worker protocol uses a separate one-time bearer token and fenced task leases.",
  },
  servers: [
    {
      url: "/api/v1",
      description: "Versioned application and worker protocol API",
    },
    {
      url: "/api",
      description: "Compatibility application and worker protocol API",
    },
  ],
  tags: [
    { name: "System" },
    { name: "Authentication" },
    { name: "Workspaces" },
    { name: "Agents" },
    { name: "Workflows" },
    { name: "Workers" },
    { name: "Worker Protocol" },
    { name: "Knowledge" },
    { name: "Repository" },
    { name: "Operations" },
  ],
  paths,
  components: {
    securitySchemes,
    parameters,
    schemas,
  },
};
