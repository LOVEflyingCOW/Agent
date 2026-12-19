import { schemaRef, jsonResponse, errorResponse, pathParameter, queryLimit, workspaceHeader, requestIdHeader, readSecurity, writeSecurity, accountWriteSecurity } from "../helpers.mjs";

export const workspaceConversationPaths = {
  "/workspaces": {
    get: {
      tags: ["Workspaces"],
      operationId: "listWorkspaces",
      summary: "List workspaces accessible to the account",
      security: [{ sessionCookie: [] }],
      responses: {
        200: jsonResponse(
          schemaRef("WorkspaceListResponse"),
          "Workspace summaries ordered by recent update.",
        ),
        401: errorResponse("A valid session is required."),
      },
    },
    post: {
      tags: ["Workspaces"],
      operationId: "createWorkspace",
      summary: "Create an owned workspace",
      security: [accountWriteSecurity],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkspaceCreateRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(schemaRef("Workspace"), "Workspace created."),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("The CSRF token is missing or invalid."),
        409: errorResponse("The workspace identifier is already in use."),
      },
    },
  },
  "/workspace": {
    get: {
      tags: ["Workspaces"],
      operationId: "getWorkspace",
      summary: "Read a workspace snapshot",
      security: [readSecurity],
      parameters: [workspaceHeader, requestIdHeader],
      responses: {
        200: jsonResponse(schemaRef("Workspace"), "Workspace snapshot."),
        400: errorResponse("The workspace header is missing or invalid."),
        401: errorResponse("A valid session is required."),
        404: errorResponse("The workspace is not accessible."),
      },
    },
    put: {
      tags: ["Workspaces"],
      operationId: "saveWorkspace",
      summary: "Save a workspace snapshot using optimistic revision checking",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("WorkspaceSaveRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("Workspace"),
          "Workspace saved with an incremented revision.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The workspace is not accessible."),
        409: errorResponse("The supplied revision is stale."),
      },
    },
    delete: {
      tags: ["Workspaces"],
      operationId: "deleteWorkspace",
      summary: "Soft-delete an owned workspace",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      responses: {
        200: jsonResponse(
          {
            type: "object",
            required: ["deleted"],
            properties: { deleted: { const: true } },
          },
          "Workspace deleted.",
          { deleted: true },
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The workspace is not accessible."),
      },
    },
  },
  "/workspace/members": {
    get: {
      tags: ["Workspaces"],
      operationId: "listWorkspaceMembers",
      summary: "List workspace members",
      security: [readSecurity],
      parameters: [workspaceHeader],
      responses: {
        200: jsonResponse(
          schemaRef("MemberListResponse"),
          "Workspace members.",
        ),
        401: errorResponse("A valid session is required."),
        404: errorResponse("The workspace is not accessible."),
      },
    },
    post: {
      tags: ["Workspaces"],
      operationId: "addWorkspaceMember",
      summary: "Add an existing account to the workspace",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("MemberCreateRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(schemaRef("MemberResponse"), "Member added."),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("No account exists for that email."),
        409: errorResponse("The account is already a member."),
      },
    },
  },
  "/workspace/members/{userId}": {
    delete: {
      tags: ["Workspaces"],
      operationId: "removeWorkspaceMember",
      summary: "Remove a workspace member",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("userId", "Account identifier."),
      ],
      responses: {
        200: jsonResponse(schemaRef("RemovedResponse"), "Member removed.", {
          removed: true,
        }),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The member was not found."),
        409: errorResponse("The final owner cannot be removed."),
      },
    },
  },
  "/conversations": {
    get: {
      tags: ["Agents"],
      operationId: "listConversations",
      summary: "List durable workspace conversations",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        queryLimit,
        {
          name: "before",
          in: "query",
          description: "Return conversations updated before this ISO timestamp.",
          schema: { type: "string", format: "date-time" },
        },
        {
          name: "includeArchived",
          in: "query",
          description: "Include archived conversations.",
          schema: { type: "boolean", default: false },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("ConversationListResponse"),
          "Conversation summaries ordered by most recent activity.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
      },
    },
    post: {
      tags: ["Agents"],
      operationId: "createConversation",
      summary: "Create or resume a durable conversation",
      security: [writeSecurity],
      parameters: [workspaceHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("ConversationCreateRequest"),
          },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("ConversationResponse"),
          "The conversation is active.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        409: errorResponse("The supplied conversation identifier is unavailable."),
      },
    },
  },
  "/conversations/{conversationId}": {
    get: {
      tags: ["Agents"],
      operationId: "getConversation",
      summary: "Read a durable conversation",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("conversationId", "Conversation identifier."),
      ],
      responses: {
        200: jsonResponse(
          schemaRef("ConversationResponse"),
          "Conversation metadata.",
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
        404: errorResponse("The conversation was not found in this workspace."),
      },
    },
    patch: {
      tags: ["Agents"],
      operationId: "updateConversation",
      summary: "Update or archive a durable conversation",
      security: [writeSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("conversationId", "Conversation identifier."),
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("ConversationUpdateRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("ConversationResponse"),
          "Updated conversation metadata.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Owner access and CSRF are required."),
        404: errorResponse("The conversation was not found in this workspace."),
      },
    },
  },
  "/conversations/{conversationId}/messages": {
    get: {
      tags: ["Agents"],
      operationId: "listConversationMessages",
      summary: "Read a page of durable conversation history",
      security: [readSecurity],
      parameters: [
        workspaceHeader,
        pathParameter("conversationId", "Conversation identifier."),
        {
          name: "limit",
          in: "query",
          description: "Maximum number of messages to return.",
          schema: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            default: 50,
          },
        },
        {
          name: "beforeSequence",
          in: "query",
          description: "Return messages with a lower sequence number.",
          schema: { type: "integer", minimum: 1 },
        },
      ],
      responses: {
        200: jsonResponse(
          schemaRef("ConversationMessagesResponse"),
          "Messages in ascending sequence order plus backward pagination metadata.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Workspace membership is required."),
        404: errorResponse("The conversation was not found in this workspace."),
      },
    },
  },
};
