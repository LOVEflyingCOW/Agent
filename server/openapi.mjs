const schemaRef = (name) => ({ $ref: `#/components/schemas/${name}` });

const jsonResponse = (schema, description, example) => ({
  description,
  content: {
    "application/json": {
      schema,
      ...(example === undefined ? {} : { example }),
    },
  },
});

const errorResponse = (description) =>
  jsonResponse(schemaRef("ErrorEnvelope"), description, {
    error: {
      code: "invalid_request",
      message: "Request validation failed.",
      details: {
        fields: [{ path: "message", message: "A message is required." }],
      },
    },
    requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
  });

const noContentResponse = (description) => ({ description });

const sseResponse = (description, example) => ({
  description,
  content: {
    "text/event-stream": {
      schema: { type: "string" },
      example,
    },
  },
});

const pathParameter = (name, description) => ({
  name,
  in: "path",
  required: true,
  description,
  schema: { type: "string", minLength: 1, maxLength: 160 },
});

const queryLimit = {
  name: "limit",
  in: "query",
  description: "Maximum number of records to return.",
  schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
};

const workspaceHeader = {
  $ref: "#/components/parameters/WorkspaceHeaderParameter",
};
const requestIdHeader = {
  name: "X-Request-Id",
  in: "header",
  required: false,
  description:
    "Optional caller correlation identifier. Invalid values are replaced.",
  schema: {
    type: "string",
    minLength: 8,
    maxLength: 120,
    pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,119}$",
  },
};

const readSecurity = { sessionCookie: [], workspaceId: [] };
const writeSecurity = {
  sessionCookie: [],
  csrfToken: [],
  workspaceId: [],
};
const accountWriteSecurity = { sessionCookie: [], csrfToken: [] };
const workerSecurity = { workerBearer: [] };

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
  paths: {
    "/health/live": {
      get: {
        tags: ["System"],
        operationId: "getLiveness",
        summary: "Check process liveness",
        responses: {
          200: jsonResponse(
            schemaRef("LivenessResponse"),
            "The process can serve HTTP requests.",
            {
              ok: true,
              status: "live",
              requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
              timestamp: "2026-12-10T08:00:00.000Z",
            },
          ),
        },
      },
    },
    "/health": {
      get: {
        tags: ["System"],
        operationId: "getReadiness",
        summary: "Check dependency and schema readiness",
        responses: {
          200: jsonResponse(
            schemaRef("ReadinessResponse"),
            "All required dependencies and migrations are ready.",
            {
              ok: true,
              status: "ready",
              persistence: "sqlite",
              repository: "path-contained",
              isolation: "workspace-directories",
              authentication: "cookie-session",
              mode: "demo",
              provider: {
                mode: "demo",
                provider: "demo",
                model: "demo",
                configured: false,
              },
              checks: { database: "up", schema: "current" },
              schema: { current: true, version: 11 },
              requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
              timestamp: "2026-12-10T08:00:00.000Z",
            },
          ),
          503: jsonResponse(
            schemaRef("ReadinessResponse"),
            "A dependency or migration is not ready.",
            {
              ok: false,
              status: "not_ready",
              persistence: "sqlite",
              repository: "path-contained",
              isolation: "workspace-directories",
              authentication: "cookie-session",
              mode: "demo",
              provider: {
                mode: "demo",
                provider: "demo",
                model: "demo",
                configured: false,
              },
              checks: { database: "down", schema: "stale" },
              schema: { current: false, version: 10, expected: 11 },
              requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
              timestamp: "2026-12-10T08:00:00.000Z",
            },
          ),
        },
      },
    },
    "/health/ready": {
      get: {
        tags: ["System"],
        operationId: "getReadinessAlias",
        summary: "Check dependency and schema readiness",
        responses: {
          200: jsonResponse(
            schemaRef("ReadinessResponse"),
            "All required dependencies and migrations are ready.",
          ),
          503: jsonResponse(
            schemaRef("ReadinessResponse"),
            "A dependency or migration is not ready.",
          ),
        },
      },
    },
    "/openapi.json": {
      get: {
        tags: ["System"],
        operationId: "getOpenApiDocument",
        summary: "Download this OpenAPI document",
        responses: {
          200: jsonResponse(
            schemaRef("OpenApiDocument"),
            "OpenAPI 3.1 document.",
            { openapi: "3.1.0", info: { title: "Tandem API" }, paths: {} },
          ),
        },
      },
    },
    "/auth/register": {
      post: {
        tags: ["Authentication"],
        operationId: "registerAccount",
        summary: "Create the first account and establish a session",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: schemaRef("RegisterRequest") },
          },
        },
        responses: {
          201: jsonResponse(
            schemaRef("AuthResult"),
            "Account and session created.",
          ),
          400: errorResponse("Request validation failed."),
          409: errorResponse("The email address is already registered."),
          413: errorResponse("The JSON body exceeds the server limit."),
        },
      },
    },
    "/auth/login": {
      post: {
        tags: ["Authentication"],
        operationId: "login",
        summary: "Authenticate with email and password",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: schemaRef("LoginRequest") },
          },
        },
        responses: {
          200: jsonResponse(
            schemaRef("AuthResult"),
            "A session was established without a second factor.",
          ),
          202: jsonResponse(
            schemaRef("MfaChallengeResponse"),
            "A password was accepted and a short-lived MFA challenge was issued.",
            {
              mfaRequired: true,
              challengeToken: "a-secret-challenge-token-returned-once",
              expiresAt: "2026-12-10T08:05:00.000Z",
            },
          ),
          400: errorResponse("Request validation failed."),
          401: errorResponse("The credentials are invalid."),
        },
      },
    },
    "/auth/login/mfa": {
      post: {
        tags: ["Authentication"],
        operationId: "completeMfaLogin",
        summary: "Complete a challenged login with TOTP or a recovery code",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: schemaRef("LoginMfaRequest") },
          },
        },
        responses: {
          200: jsonResponse(
            schemaRef("AuthResult"),
            "The MFA challenge was consumed and a session was established.",
          ),
          400: errorResponse("Request validation failed."),
          401: errorResponse("The challenge or second factor is invalid."),
        },
      },
    },
    "/auth/logout": {
      post: {
        tags: ["Authentication"],
        operationId: "logout",
        summary: "Revoke the current session",
        security: [accountWriteSecurity],
        parameters: [requestIdHeader],
        responses: {
          200: jsonResponse(
            schemaRef("LogoutResponse"),
            "The current session was revoked.",
            { loggedOut: true },
          ),
          401: errorResponse("A valid session is required."),
          403: errorResponse("The CSRF token is missing or invalid."),
        },
      },
    },
    "/auth/session": {
      get: {
        tags: ["Authentication"],
        operationId: "getSession",
        summary: "Read the current account, session, MFA, and workspace state",
        security: [{ sessionCookie: [] }],
        parameters: [requestIdHeader],
        responses: {
          200: jsonResponse(
            schemaRef("SessionResponse"),
            "Current authenticated session state.",
          ),
          401: errorResponse("A valid session is required."),
        },
      },
    },
    "/auth/reauthenticate": {
      post: {
        tags: ["Authentication"],
        operationId: "reauthenticate",
        summary: "Refresh recent-authentication status",
        security: [accountWriteSecurity],
        parameters: [requestIdHeader],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: schemaRef("ReauthenticationRequest"),
            },
          },
        },
        responses: {
          200: jsonResponse(
            schemaRef("ReauthenticationResponse"),
            "The password and second factor, when configured, were verified.",
            {
              reauthenticatedAt: "2026-12-10T08:00:00.000Z",
              method: "password",
            },
          ),
          400: errorResponse("Request validation failed."),
          401: errorResponse("Reauthentication failed."),
          403: errorResponse("The CSRF token is missing or invalid."),
        },
      },
    },
    "/auth/mfa": {
      get: {
        tags: ["Authentication"],
        operationId: "getMfaStatus",
        summary: "Read TOTP enrollment state",
        security: [{ sessionCookie: [] }],
        responses: {
          200: jsonResponse(schemaRef("MfaStatus"), "Current TOTP status.", {
            enabled: false,
            enabledAt: null,
            pending: false,
            pendingExpiresAt: null,
          }),
          401: errorResponse("A valid session is required."),
        },
      },
    },
    "/auth/mfa/totp/enroll": {
      post: {
        tags: ["Authentication"],
        operationId: "enrollTotp",
        summary: "Start TOTP enrollment",
        description:
          "Requires recent reauthentication. The returned secret is shown once and is encrypted before persistence.",
        security: [accountWriteSecurity],
        responses: {
          201: jsonResponse(
            schemaRef("TotpEnrollmentResponse"),
            "A pending TOTP secret and provisioning URI.",
            {
              secret: "JBSWY3DPEHPK3PXP",
              otpauthUri:
                "otpauth://totp/Tandem:owner%40example.test?secret=JBSWY3DPEHPK3PXP",
              expiresAt: "2026-12-10T08:10:00.000Z",
            },
          ),
          401: errorResponse("A valid session is required."),
          403: errorResponse("Recent reauthentication or CSRF is required."),
        },
      },
    },
    "/auth/mfa/totp/activate": {
      post: {
        tags: ["Authentication"],
        operationId: "activateTotp",
        summary: "Activate pending TOTP and issue recovery codes",
        security: [accountWriteSecurity],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: schemaRef("MfaCodeRequest") },
          },
        },
        responses: {
          200: jsonResponse(
            schemaRef("MfaActivationResponse"),
            "TOTP is active and recovery codes are returned once.",
            {
              enabled: true,
              recoveryCodes: ["ABCDE-12345", "FGHIJ-67890"],
            },
          ),
          400: errorResponse("Request validation failed."),
          401: errorResponse("The TOTP code is invalid."),
          403: errorResponse("Recent reauthentication or CSRF is required."),
          409: errorResponse("No unexpired enrollment is pending."),
        },
      },
    },
    "/auth/mfa/recovery-codes/regenerate": {
      post: {
        tags: ["Authentication"],
        operationId: "regenerateRecoveryCodes",
        summary: "Replace all TOTP recovery codes",
        security: [accountWriteSecurity],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: schemaRef("MfaCodeRequest") },
          },
        },
        responses: {
          200: jsonResponse(
            schemaRef("RecoveryCodesResponse"),
            "The previous recovery codes were invalidated.",
            { recoveryCodes: ["ABCDE-12345", "FGHIJ-67890"] },
          ),
          400: errorResponse("Request validation failed."),
          401: errorResponse("The TOTP code is invalid or already used."),
          403: errorResponse("Recent reauthentication or CSRF is required."),
          409: errorResponse("TOTP is not enabled."),
        },
      },
    },
    "/auth/mfa/totp/disable": {
      post: {
        tags: ["Authentication"],
        operationId: "disableTotp",
        summary: "Disable TOTP and revoke other sessions",
        security: [accountWriteSecurity],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: schemaRef("MfaCodeRequest") },
          },
        },
        responses: {
          200: jsonResponse(
            schemaRef("MfaDisableResponse"),
            "TOTP was disabled and other sessions were revoked.",
            { enabled: false, revokedSessions: 2 },
          ),
          400: errorResponse("Request validation failed."),
          401: errorResponse("The MFA code is invalid."),
          403: errorResponse("Recent reauthentication or CSRF is required."),
        },
      },
    },
    "/auth/sessions/revoke-others": {
      post: {
        tags: ["Authentication"],
        operationId: "revokeOtherSessions",
        summary: "Revoke every session except the current session",
        security: [accountWriteSecurity],
        responses: {
          200: jsonResponse(
            schemaRef("RevokedSessionsResponse"),
            "Other sessions were revoked.",
            { revokedSessions: 2 },
          ),
          401: errorResponse("A valid session is required."),
          403: errorResponse("Recent reauthentication or CSRF is required."),
        },
      },
    },
    "/auth/sessions/revoke-all": {
      post: {
        tags: ["Authentication"],
        operationId: "revokeAllSessions",
        summary: "Revoke every session for the account",
        security: [accountWriteSecurity],
        responses: {
          200: jsonResponse(
            schemaRef("RevokedSessionsResponse"),
            "All sessions were revoked, including the current session.",
            { revokedSessions: 3 },
          ),
          401: errorResponse("A valid session is required."),
          403: errorResponse("Recent reauthentication or CSRF is required."),
        },
      },
    },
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
    "/chat": {
      post: {
        tags: ["Agents"],
        operationId: "streamChat",
        summary: "Run or stream an agent response",
        description:
          "Returns server-sent events. Event names are `meta`, `planner`, `plan`, `agent`, `task`, `workflow_event`, `token`, `artifact`, `tool_start`, `tool_end`, `error`, and `done`. A `taskGraph` selects the durable DAG path; live DAG mode without one invokes the autonomous planner.",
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
            "SSE stream. The first event identifies the run and execution mode.",
            'event: meta\ndata: {"runId":"run-123","mode":"dag"}\n\nevent: planner\ndata: {"plannerRunId":"plan-123","status":"completed","source":"model"}\n\nevent: workflow_event\ndata: {"sequence":1,"type":"workflow.started"}\n\nevent: done\ndata: {"status":"completed"}\n\n',
          ),
          400: errorResponse("Request validation failed."),
          401: errorResponse("A valid session is required."),
          403: errorResponse("Owner access and CSRF are required."),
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
  },
  components: {
    securitySchemes: {
      sessionCookie: {
        type: "apiKey",
        in: "cookie",
        name: "tandem_session",
        description:
          "HttpOnly session cookie. The companion tandem_csrf cookie supplies the CSRF header value for mutations.",
      },
      csrfToken: {
        type: "apiKey",
        in: "header",
        name: "X-CSRF-Token",
        description:
          "Must match the non-HttpOnly tandem_csrf cookie on mutating session routes.",
      },
      workspaceId: {
        type: "apiKey",
        in: "header",
        name: "X-Workspace-Id",
        description:
          "Workspace resource selector. Authenticated membership is verified separately; this header is not a credential.",
      },
      workerBearer: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "opaque-token",
        description:
          "One-time worker token returned at registration. The server stores only its SHA-256 hash.",
      },
    },
    parameters: {
      WorkspaceHeaderParameter: {
        name: "X-Workspace-Id",
        in: "header",
        required: true,
        description:
          "Identifier of a workspace available to the authenticated account.",
        schema: { type: "string", minLength: 8, maxLength: 64 },
      },
    },
    schemas: {
      DateTime: {
        type: "string",
        format: "date-time",
        examples: ["2026-12-10T08:00:00.000Z"],
      },
      NullableDateTime: {
        type: ["string", "null"],
        format: "date-time",
        examples: [null, "2026-12-10T08:00:00.000Z"],
      },
      RequestId: {
        type: "string",
        minLength: 8,
        maxLength: 120,
        examples: ["8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1"],
      },
      LivenessResponse: {
        type: "object",
        required: ["ok", "status", "requestId", "timestamp"],
        properties: {
          ok: { const: true },
          status: { const: "live" },
          requestId: schemaRef("RequestId"),
          timestamp: schemaRef("DateTime"),
        },
        examples: [
          {
            ok: true,
            status: "live",
            requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
            timestamp: "2026-12-10T08:00:00.000Z",
          },
        ],
      },
      RuntimeProviderMetadata: {
        type: "object",
        required: ["mode", "provider", "model", "configured"],
        properties: {
          mode: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
          configured: { type: "boolean" },
        },
        additionalProperties: true,
        examples: [
          {
            mode: "demo",
            provider: "demo",
            model: "demo",
            configured: false,
          },
        ],
      },
      ReadinessResponse: {
        type: "object",
        required: [
          "ok",
          "status",
          "persistence",
          "repository",
          "isolation",
          "authentication",
          "mode",
          "provider",
          "checks",
          "schema",
          "requestId",
          "timestamp",
        ],
        properties: {
          ok: { type: "boolean" },
          status: { enum: ["ready", "not_ready"] },
          persistence: { const: "sqlite" },
          repository: { const: "path-contained" },
          isolation: { const: "workspace-directories" },
          authentication: { const: "cookie-session" },
          mode: { type: "string" },
          provider: schemaRef("RuntimeProviderMetadata"),
          checks: {
            type: "object",
            required: ["database", "schema"],
            properties: {
              database: { enum: ["up", "down"] },
              schema: { enum: ["current", "stale"] },
            },
          },
          schema: {
            type: "object",
            required: ["current"],
            properties: {
              current: { type: "boolean" },
              version: { type: "integer" },
              expected: { type: "integer" },
              reason: { type: "string" },
            },
          },
          requestId: schemaRef("RequestId"),
          timestamp: schemaRef("DateTime"),
        },
        examples: [
          {
            ok: true,
            status: "ready",
            persistence: "sqlite",
            repository: "path-contained",
            isolation: "workspace-directories",
            authentication: "cookie-session",
            mode: "demo",
            provider: {
              mode: "demo",
              provider: "demo",
              model: "demo",
              configured: false,
            },
            checks: { database: "up", schema: "current" },
            schema: { current: true, version: 11 },
            requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
            timestamp: "2026-12-10T08:00:00.000Z",
          },
        ],
      },
      OpenApiDocument: {
        type: "object",
        required: ["openapi", "info", "paths"],
        properties: {
          openapi: { type: "string", pattern: "^3\\." },
          info: { type: "object", additionalProperties: true },
          servers: { type: "array", items: { type: "object" } },
          paths: { type: "object", additionalProperties: true },
          components: { type: "object", additionalProperties: true },
        },
        additionalProperties: true,
        examples: [
          { openapi: "3.1.0", info: { title: "Tandem API" }, paths: {} },
        ],
      },
      User: {
        type: "object",
        required: ["id", "email", "displayName"],
        properties: {
          id: { type: "string" },
          email: { type: "string", format: "email" },
          displayName: { type: "string" },
          createdAt: schemaRef("DateTime"),
        },
        examples: [
          {
            id: "user-owner-a",
            email: "owner@example.test",
            displayName: "Owner",
            createdAt: "2026-12-10T08:00:00.000Z",
          },
        ],
      },
      Session: {
        type: "object",
        required: [
          "expiresAt",
          "createdAt",
          "mfaVerifiedAt",
          "reauthenticatedAt",
        ],
        properties: {
          expiresAt: schemaRef("DateTime"),
          createdAt: schemaRef("NullableDateTime"),
          mfaVerifiedAt: schemaRef("NullableDateTime"),
          reauthenticatedAt: schemaRef("NullableDateTime"),
        },
        examples: [
          {
            expiresAt: "2026-12-17T08:00:00.000Z",
            createdAt: "2026-12-10T08:00:00.000Z",
            mfaVerifiedAt: null,
            reauthenticatedAt: null,
          },
        ],
      },
      WorkspaceSummary: {
        type: "object",
        required: ["id", "name", "revision", "role", "createdAt", "updatedAt"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          revision: { type: "integer", minimum: 1 },
          role: { enum: ["owner", "viewer"] },
          createdAt: schemaRef("DateTime"),
          updatedAt: schemaRef("DateTime"),
        },
        examples: [
          {
            id: "workspace-a",
            name: "Release workspace",
            revision: 1,
            role: "owner",
            createdAt: "2026-12-10T08:00:00.000Z",
            updatedAt: "2026-12-10T08:00:00.000Z",
          },
        ],
      },
      Workspace: {
        type: "object",
        required: [
          "id",
          "name",
          "state",
          "revision",
          "createdAt",
          "updatedAt",
          "repositoryKey",
        ],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          state: {},
          revision: { type: "integer", minimum: 1 },
          createdAt: schemaRef("DateTime"),
          updatedAt: schemaRef("DateTime"),
          repositoryKey: { type: "string" },
        },
        examples: [
          {
            id: "workspace-a",
            name: "Release workspace",
            state: { activeView: "agents", conversation: [] },
            revision: 1,
            createdAt: "2026-12-10T08:00:00.000Z",
            updatedAt: "2026-12-10T08:00:00.000Z",
            repositoryKey: "ws-a1b2c3d4",
          },
        ],
      },
      Conversation: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "title",
          "status",
          "summary",
          "messageCount",
          "lastMessageAt",
          "createdAt",
          "updatedAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          title: { type: "string" },
          status: { enum: ["active", "archived"] },
          summary: { type: ["string", "null"] },
          messageCount: { type: "integer", minimum: 0 },
          lastMessageAt: schemaRef("NullableDateTime"),
          createdAt: schemaRef("DateTime"),
          updatedAt: schemaRef("DateTime"),
        },
        additionalProperties: false,
        examples: [
          {
            id: "conversation-123",
            workspaceId: "workspace-a",
            title: "Release review",
            status: "active",
            summary: null,
            messageCount: 2,
            lastMessageAt: "2026-12-10T08:01:00.000Z",
            createdAt: "2026-12-10T08:00:00.000Z",
            updatedAt: "2026-12-10T08:01:00.000Z",
          },
        ],
      },
      ConversationMessage: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "conversationId",
          "sequence",
          "role",
          "content",
          "attachments",
          "agentRunId",
          "inputTokens",
          "outputTokens",
          "status",
          "error",
          "createdAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          conversationId: { type: "string" },
          sequence: { type: "integer", minimum: 1 },
          role: { enum: ["user", "assistant", "system"] },
          content: { type: "string" },
          attachments: { type: "array", items: { type: "object" } },
          agentRunId: { type: ["string", "null"] },
          inputTokens: { type: "integer", minimum: 0 },
          outputTokens: { type: "integer", minimum: 0 },
          status: { enum: ["pending", "complete", "failed", "cancelled"] },
          error: { type: ["string", "null"] },
          createdAt: schemaRef("DateTime"),
        },
        additionalProperties: false,
      },
      ConversationListResponse: {
        type: "object",
        required: ["conversations"],
        properties: {
          conversations: {
            type: "array",
            items: schemaRef("Conversation"),
          },
        },
        additionalProperties: false,
      },
      ConversationResponse: {
        type: "object",
        required: ["conversation"],
        properties: {
          conversation: schemaRef("Conversation"),
        },
        additionalProperties: false,
      },
      ConversationMessagesResponse: {
        type: "object",
        required: ["messages", "hasMore", "nextBeforeSequence"],
        properties: {
          messages: {
            type: "array",
            items: schemaRef("ConversationMessage"),
          },
          hasMore: { type: "boolean" },
          nextBeforeSequence: { type: ["integer", "null"] },
        },
        additionalProperties: false,
      },
      PlannerRun: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "conversationId",
          "prompt",
          "graph",
          "source",
          "status",
          "provider",
          "model",
          "error",
          "createdAt",
          "completedAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          conversationId: { type: ["string", "null"] },
          prompt: { type: "string" },
          graph: {
            oneOf: [schemaRef("TaskGraph"), { type: "null" }],
          },
          source: { enum: ["model", "fallback"] },
          status: { enum: ["running", "completed", "failed"] },
          provider: { type: ["string", "null"] },
          model: { type: ["string", "null"] },
          error: { type: ["string", "null"] },
          createdAt: schemaRef("DateTime"),
          completedAt: schemaRef("NullableDateTime"),
        },
        additionalProperties: false,
        examples: [
          {
            id: "planner-run-123",
            workspaceId: "workspace-a",
            conversationId: "conversation-123",
            prompt: "Plan a release review.",
            graph: {
              key: "autonomous-fallback",
              name: "Plan: Plan a release review.",
              version: 1,
              maxConcurrency: 2,
              nodes: [
                {
                  key: "research",
                  role: "researcher",
                  title: "Inspect the request and available context",
                },
                {
                  key: "synthesize",
                  role: "synthesizer",
                  title: "Synthesize the final response",
                  dependsOn: ["research"],
                },
              ],
              edges: [{ from: "research", to: "synthesize" }],
            },
            source: "fallback",
            status: "completed",
            provider: "demo",
            model: "Tandem orchestrator",
            error: "A live provider is not configured.",
            createdAt: "2026-12-10T08:00:00.000Z",
            completedAt: "2026-12-10T08:00:01.000Z",
          },
        ],
      },
      PlannerRunListResponse: {
        type: "object",
        required: ["plannerRuns"],
        properties: {
          plannerRuns: {
            type: "array",
            items: schemaRef("PlannerRun"),
          },
        },
        additionalProperties: false,
        examples: [{ plannerRuns: [] }],
      },
      PlannerRunResponse: {
        type: "object",
        required: ["plannerRun"],
        properties: {
          plannerRun: schemaRef("PlannerRun"),
        },
        additionalProperties: false,
      },
      PlannerRunResult: {
        type: "object",
        required: ["plannerRun", "graph"],
        properties: {
          plannerRun: schemaRef("PlannerRun"),
          graph: schemaRef("TaskGraph"),
        },
        additionalProperties: false,
        examples: [
          {
            plannerRun: {
              id: "planner-run-123",
              workspaceId: "workspace-a",
              conversationId: null,
              prompt: "Plan a release review.",
              graph: {
                name: "Plan: Plan a release review.",
                nodes: [
                  {
                    key: "research",
                    role: "researcher",
                    title: "Inspect the request",
                  },
                  {
                    key: "synthesize",
                    role: "synthesizer",
                    title: "Synthesize the response",
                    dependsOn: ["research"],
                  },
                ],
              },
              source: "fallback",
              status: "completed",
              provider: "demo",
              model: "Tandem orchestrator",
              error: null,
              createdAt: "2026-12-10T08:00:00.000Z",
              completedAt: "2026-12-10T08:00:01.000Z",
            },
            graph: {
              name: "Plan: Plan a release review.",
              nodes: [
                {
                  key: "research",
                  role: "researcher",
                  title: "Inspect the request",
                },
                {
                  key: "synthesize",
                  role: "synthesizer",
                  title: "Synthesize the response",
                  dependsOn: ["research"],
                },
              ],
            },
          },
        ],
      },
      PlannerRunCreateRequest: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 120000 },
          conversationId: { type: "string", minLength: 1, maxLength: 120 },
        },
        additionalProperties: false,
        examples: [
          {
            prompt: "Inspect this release and plan the verification work.",
            conversationId: "conversation-123",
          },
        ],
      },
      DeadLetter: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "workflowId",
          "taskId",
          "attemptId",
          "failureReason",
          "payload",
          "replayStatus",
          "retryCount",
          "createdAt",
          "replayedAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          workflowId: { type: "string" },
          taskId: { type: "string" },
          attemptId: { type: "string" },
          failureReason: { type: "string" },
          payload: { type: "object", additionalProperties: true },
          replayStatus: { enum: ["pending", "replayed", "ignored"] },
          retryCount: { type: "integer", minimum: 0 },
          createdAt: schemaRef("DateTime"),
          replayedAt: schemaRef("NullableDateTime"),
        },
        additionalProperties: false,
        examples: [
          {
            id: "dead-letter-123",
            workspaceId: "workspace-a",
            workflowId: "workflow-1",
            taskId: "task-1",
            attemptId: "attempt-1",
            failureReason: "Provider timeout.",
            payload: { error: "Provider timeout." },
            replayStatus: "pending",
            retryCount: 0,
            createdAt: "2026-12-10T08:00:00.000Z",
            replayedAt: null,
          },
        ],
      },
      DeadLetterListResponse: {
        type: "object",
        required: ["deadLetters"],
        properties: {
          deadLetters: {
            type: "array",
            items: schemaRef("DeadLetter"),
          },
        },
        additionalProperties: false,
        examples: [{ deadLetters: [] }],
      },
      DeadLetterResponse: {
        type: "object",
        required: ["deadLetter"],
        properties: {
          deadLetter: schemaRef("DeadLetter"),
        },
        additionalProperties: false,
      },
      ProviderTransition: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "fromProvider",
          "fromModel",
          "toProvider",
          "toModel",
          "reason",
          "rollbackTarget",
          "actorUserId",
          "result",
          "rollbackOfTransitionId",
          "createdAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          fromProvider: { type: ["string", "null"] },
          fromModel: { type: ["string", "null"] },
          toProvider: { type: "string" },
          toModel: { type: "string" },
          reason: { type: "string" },
          rollbackTarget: { type: "object", additionalProperties: true },
          actorUserId: { type: ["string", "null"] },
          result: { enum: ["applied", "rejected", "rolled_back"] },
          rollbackOfTransitionId: { type: ["string", "null"] },
          createdAt: schemaRef("DateTime"),
        },
        additionalProperties: false,
        examples: [
          {
            id: "transition-123",
            workspaceId: "workspace-a",
            fromProvider: "openai",
            fromModel: "gpt-5",
            toProvider: "demo",
            toModel: "Tandem orchestrator",
            reason: "Provider outage.",
            rollbackTarget: { inherited: true },
            actorUserId: "user-owner-a",
            result: "applied",
            rollbackOfTransitionId: null,
            createdAt: "2026-12-10T08:00:00.000Z",
          },
        ],
      },
      ProviderTransitionListResponse: {
        type: "object",
        required: ["transitions"],
        properties: {
          transitions: {
            type: "array",
            items: schemaRef("ProviderTransition"),
          },
        },
        additionalProperties: false,
        examples: [{ transitions: [] }],
      },
      ProviderStatusResponse: {
        type: "object",
        required: [
          "provider",
          "base",
          "override",
          "canDowngrade",
          "rollbackTransition",
        ],
        properties: {
          provider: schemaRef("RuntimeProviderMetadata"),
          base: schemaRef("RuntimeProviderMetadata"),
          override: {
            oneOf: [{ type: "object" }, { type: "null" }],
          },
          canDowngrade: { type: "boolean" },
          rollbackTransition: {
            oneOf: [schemaRef("ProviderTransition"), { type: "null" }],
          },
        },
        additionalProperties: false,
        examples: [
          {
            provider: {
              mode: "demo",
              provider: "demo",
              model: "Tandem orchestrator",
              configured: false,
            },
            base: {
              mode: "demo",
              provider: "demo",
              model: "demo",
              configured: false,
            },
            override: null,
            canDowngrade: false,
            rollbackTransition: null,
          },
        ],
      },
      ProviderDowngradeRequest: {
        type: "object",
        required: ["reason"],
        properties: {
          reason: { type: "string", minLength: 1, maxLength: 1000 },
        },
        additionalProperties: false,
        examples: [{ reason: "The upstream provider is unavailable." }],
      },
      ProviderRollbackRequest: {
        type: "object",
        properties: {
          transitionId: { type: "string", minLength: 1, maxLength: 120 },
          reason: { type: "string", minLength: 1, maxLength: 1000 },
        },
        additionalProperties: false,
        examples: [
          {
            transitionId: "transition-123",
            reason: "The upstream provider recovered.",
          },
        ],
      },
      ProviderTransitionResult: {
        type: "object",
        required: ["provider", "override", "transition"],
        properties: {
          provider: schemaRef("RuntimeProviderMetadata"),
          override: {
            oneOf: [{ type: "object" }, { type: "null" }],
          },
          transition: schemaRef("ProviderTransition"),
          rolledBackTransition: schemaRef("ProviderTransition"),
        },
        additionalProperties: false,
        examples: [
          {
            provider: {
              mode: "demo",
              provider: "demo",
              model: "Tandem orchestrator",
              configured: false,
            },
            override: {
              workspaceId: "workspace-a",
              mode: "demo",
              provider: "demo",
              model: "Tandem orchestrator",
              reason: "The upstream provider is unavailable.",
              revision: 1,
            },
            transition: {
              id: "transition-123",
              workspaceId: "workspace-a",
              fromProvider: "openai",
              fromModel: "gpt-5",
              toProvider: "demo",
              toModel: "Tandem orchestrator",
              reason: "The upstream provider is unavailable.",
              rollbackTarget: { inherited: true },
              actorUserId: "user-owner-a",
              result: "applied",
              rollbackOfTransitionId: null,
              createdAt: "2026-12-10T08:00:00.000Z",
            },
          },
        ],
      },
      ExternalMetricSnapshot: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "collectorId",
          "observedProcess",
          "metrics",
          "observedAt",
          "receivedAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          collectorId: { type: "string" },
          observedProcess: { type: "string" },
          metrics: { type: "object", additionalProperties: true },
          observedAt: schemaRef("DateTime"),
          receivedAt: schemaRef("DateTime"),
        },
        additionalProperties: false,
        examples: [
          {
            id: "metric-snapshot-123",
            workspaceId: "workspace-a",
            collectorId: "external-user:abc123",
            observedProcess: "api-1",
            metrics: { eventLoop: { p99Ms: 12.5 }, activeSse: 42 },
            observedAt: "2026-12-10T08:00:00.000Z",
            receivedAt: "2026-12-10T08:00:01.000Z",
          },
        ],
      },
      ExternalMetricSnapshotRequest: {
        type: "object",
        required: ["observedProcess", "metrics"],
        properties: {
          observedProcess: { type: "string", minLength: 1, maxLength: 240 },
          observedAt: { type: "string", format: "date-time" },
          metrics: { type: "object", additionalProperties: true },
        },
        additionalProperties: false,
        examples: [
          {
            observedProcess: "api-1",
            observedAt: "2026-12-10T08:00:00.000Z",
            metrics: { eventLoop: { p99Ms: 12.5 }, activeSse: 42 },
          },
        ],
      },
      ExternalMetricSnapshotResponse: {
        type: "object",
        required: ["collectorId", "snapshot"],
        properties: {
          collectorId: { type: "string" },
          snapshot: schemaRef("ExternalMetricSnapshot"),
        },
        additionalProperties: false,
      },
      ExternalMetricSnapshotListResponse: {
        type: "object",
        required: ["snapshots"],
        properties: {
          snapshots: {
            type: "array",
            items: schemaRef("ExternalMetricSnapshot"),
          },
        },
        additionalProperties: false,
        examples: [{ snapshots: [] }],
      },
      ExternalMetricBucket: {
        type: "object",
        required: [
          "key",
          "samples",
          "sum",
          "first",
          "min",
          "max",
          "last",
        ],
        properties: {
          key: { type: "string" },
          samples: { type: "integer", minimum: 1 },
          sum: { type: "number" },
          first: { type: "number" },
          min: { type: "number" },
          max: { type: "number" },
          last: { type: "number" },
        },
        additionalProperties: false,
        examples: [
          {
            key: "eventLoop.p99Ms",
            samples: 2,
            sum: 25,
            first: 12,
            min: 12,
            max: 13,
            last: 13,
          },
        ],
      },
      ExternalMetricAggregateResponse: {
        type: "object",
        required: ["snapshotCount", "collectors", "metrics"],
        properties: {
          snapshotCount: { type: "integer", minimum: 0 },
          collectors: {
            type: "array",
            items: { type: "string" },
          },
          metrics: {
            type: "array",
            items: schemaRef("ExternalMetricBucket"),
          },
        },
        additionalProperties: false,
        examples: [
          {
            snapshotCount: 2,
            collectors: ["external-user:abc123"],
            metrics: [],
          },
        ],
      },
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
      ChatRequest: {
        type: "object",
        properties: {
          message: { type: "string", maxLength: 120000 },
          attachments: {
            type: "array",
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                id: { type: "string", maxLength: 160 },
                name: { type: "string", maxLength: 500 },
                type: { type: "string", maxLength: 160 },
                size: { type: ["number", "string"] },
                source: { type: "string", maxLength: 500 },
                content: { type: "string", maxLength: 250000 },
              },
              additionalProperties: true,
            },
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
      WorkerCapabilities: {
        type: "object",
        required: ["roles", "labels", "maxConcurrency", "sandbox"],
        properties: {
          roles: {
            type: "array",
            items: { enum: ["researcher", "coder", "reviewer", "synthesizer"] },
          },
          labels: { type: "array", items: { type: "string" } },
          maxConcurrency: { type: "integer", minimum: 1, maximum: 32 },
          sandbox: { enum: ["container", "process-only"] },
        },
        examples: [
          {
            roles: ["coder", "reviewer"],
            labels: ["windows", "local"],
            maxConcurrency: 2,
            sandbox: "process-only",
          },
        ],
      },
      Worker: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "name",
          "capabilities",
          "status",
          "leaseSeconds",
          "lastHeartbeatAt",
          "createdAt",
          "disabledAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          name: { type: "string" },
          capabilities: schemaRef("WorkerCapabilities"),
          status: { enum: ["online", "stale", "disabled"] },
          leaseSeconds: { type: "integer" },
          lastHeartbeatAt: schemaRef("DateTime"),
          createdAt: schemaRef("DateTime"),
          disabledAt: schemaRef("NullableDateTime"),
        },
        examples: [
          {
            id: "worker-1",
            workspaceId: "workspace-a",
            name: "windows-worker",
            capabilities: {
              roles: ["coder"],
              labels: ["windows"],
              maxConcurrency: 1,
              sandbox: "process-only",
            },
            status: "online",
            leaseSeconds: 30,
            lastHeartbeatAt: "2026-12-10T08:00:00.000Z",
            createdAt: "2026-12-10T08:00:00.000Z",
            disabledAt: null,
          },
        ],
      },
      WorkerResponse: {
        type: "object",
        required: ["worker"],
        properties: { worker: schemaRef("Worker") },
        examples: [
          {
            worker: {
              id: "worker-1",
              workspaceId: "workspace-a",
              name: "windows-worker",
              capabilities: {
                roles: ["coder"],
                labels: ["windows"],
                maxConcurrency: 1,
                sandbox: "process-only",
              },
              status: "online",
              leaseSeconds: 30,
              lastHeartbeatAt: "2026-12-10T08:00:00.000Z",
              createdAt: "2026-12-10T08:00:00.000Z",
              disabledAt: null,
            },
          },
        ],
      },
      WorkerListResponse: {
        type: "object",
        required: ["workers"],
        properties: {
          workers: { type: "array", items: schemaRef("Worker") },
        },
        examples: [{ workers: [] }],
      },
      WorkerRegistrationResponse: {
        type: "object",
        required: ["worker", "token"],
        properties: {
          worker: schemaRef("Worker"),
          token: {
            type: "string",
            minLength: 64,
            description: "Raw bearer token returned exactly once.",
          },
        },
        examples: [
          {
            worker: {
              id: "worker-1",
              workspaceId: "workspace-a",
              name: "windows-worker",
              capabilities: {
                roles: ["coder"],
                labels: ["windows"],
                maxConcurrency: 1,
                sandbox: "process-only",
              },
              status: "online",
              leaseSeconds: 30,
              lastHeartbeatAt: "2026-12-10T08:00:00.000Z",
              createdAt: "2026-12-10T08:00:00.000Z",
              disabledAt: null,
            },
            token: "64-hex-character-token-returned-once",
          },
        ],
      },
      WorkerSigningKey: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "workerId",
          "publicKeyPem",
          "fingerprint",
          "createdAt",
          "revokedAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          workerId: { type: "string" },
          publicKeyPem: { type: "string" },
          fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
          createdAt: schemaRef("DateTime"),
          revokedAt: schemaRef("NullableDateTime"),
        },
        examples: [
          {
            id: "key-1",
            workspaceId: "workspace-a",
            workerId: "worker-1",
            publicKeyPem:
              "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
            fingerprint:
              "7d4a5e9efbc7b0b0b96e54a3cf1d6bd9a4ee17b4a56c1a5e2f30c1a123456789",
            createdAt: "2026-12-10T08:00:00.000Z",
            revokedAt: null,
          },
        ],
      },
      WorkerSigningKeyResponse: {
        type: "object",
        required: ["signingKey"],
        properties: { signingKey: schemaRef("WorkerSigningKey") },
        examples: [
          {
            signingKey: {
              id: "key-1",
              workspaceId: "workspace-a",
              workerId: "worker-1",
              publicKeyPem:
                "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
              fingerprint:
                "7d4a5e9efbc7b0b0b96e54a3cf1d6bd9a4ee17b4a56c1a5e2f30c1a123456789",
              createdAt: "2026-12-10T08:00:00.000Z",
              revokedAt: null,
            },
          },
        ],
      },
      WorkerSigningKeyListResponse: {
        type: "object",
        required: ["signingKeys"],
        properties: {
          signingKeys: {
            type: "array",
            items: schemaRef("WorkerSigningKey"),
          },
        },
        examples: [{ signingKeys: [] }],
      },
      AttestationClaims: {
        type: "object",
        required: [
          "protocolVersion",
          "challengeId",
          "nonce",
          "keyId",
          "workerId",
          "workspaceId",
          "runtime",
          "serverVersion",
          "sandbox",
          "image",
          "imageId",
          "issuedAt",
          "expiresAt",
        ],
        properties: {
          protocolVersion: { type: "string" },
          challengeId: { type: "string" },
          nonce: { type: "string" },
          keyId: { type: "string" },
          workerId: { type: "string" },
          workspaceId: { type: "string" },
          runtime: { type: "string" },
          serverVersion: { type: "string" },
          sandbox: { type: "string" },
          image: { type: "string" },
          imageId: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
          issuedAt: schemaRef("DateTime"),
          expiresAt: schemaRef("DateTime"),
        },
        additionalProperties: false,
        examples: [
          {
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
        ],
      },
      Attestation: {
        type: "object",
        required: [
          "id",
          "workspaceId",
          "workerId",
          "keyId",
          "protocolVersion",
          "claims",
          "signature",
          "runtime",
          "serverVersion",
          "sandbox",
          "imageReference",
          "imageId",
          "issuedAt",
          "expiresAt",
          "verifiedAt",
          "revokedAt",
        ],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          workerId: { type: "string" },
          keyId: { type: "string" },
          protocolVersion: { type: "string" },
          claims: schemaRef("AttestationClaims"),
          signature: { type: "string" },
          runtime: { type: "string" },
          serverVersion: { type: "string" },
          sandbox: { type: "string" },
          imageReference: { type: "string" },
          imageId: { type: "string" },
          issuedAt: schemaRef("DateTime"),
          expiresAt: schemaRef("DateTime"),
          verifiedAt: schemaRef("DateTime"),
          revokedAt: schemaRef("NullableDateTime"),
        },
        examples: [
          {
            id: "attestation-1",
            workspaceId: "workspace-a",
            workerId: "worker-1",
            keyId: "key-1",
            protocolVersion: "tandem-attestation-v1",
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
            signature: "base64url-encoded-ed25519-signature",
            runtime: "docker",
            serverVersion: "24.0.0",
            sandbox: "container",
            imageReference: "tandem-worker:latest",
            imageId:
              "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            issuedAt: "2026-12-10T08:00:00.000Z",
            expiresAt: "2026-12-10T08:02:00.000Z",
            verifiedAt: "2026-12-10T08:00:01.000Z",
            revokedAt: null,
          },
        ],
      },
      AttestationResponse: {
        type: "object",
        required: ["attestation"],
        properties: {
          attestation: {
            oneOf: [schemaRef("Attestation"), { type: "null" }],
          },
        },
        examples: [{ attestation: null }],
      },
      AttestationChallenge: {
        type: "object",
        required: [
          "id",
          "nonce",
          "keyId",
          "protocolVersion",
          "createdAt",
          "expiresAt",
        ],
        properties: {
          id: { type: "string" },
          nonce: { type: "string" },
          keyId: { type: "string" },
          protocolVersion: { type: "string" },
          createdAt: schemaRef("DateTime"),
          expiresAt: schemaRef("DateTime"),
        },
        examples: [
          {
            id: "challenge-1",
            nonce: "random-challenge-nonce",
            keyId: "key-1",
            protocolVersion: "tandem-attestation-v1",
            createdAt: "2026-12-10T08:00:00.000Z",
            expiresAt: "2026-12-10T08:02:00.000Z",
          },
        ],
      },
      AttestationChallengeResponse: {
        type: "object",
        required: ["challenge"],
        properties: { challenge: schemaRef("AttestationChallenge") },
        examples: [
          {
            challenge: {
              id: "challenge-1",
              nonce: "random-challenge-nonce",
              keyId: "key-1",
              protocolVersion: "tandem-attestation-v1",
              createdAt: "2026-12-10T08:00:00.000Z",
              expiresAt: "2026-12-10T08:02:00.000Z",
            },
          },
        ],
      },
      TaskAttempt: {
        type: "object",
        required: [
          "id",
          "workflowId",
          "taskId",
          "attemptNumber",
          "workerId",
          "status",
          "leaseExpiresAt",
          "heartbeatAt",
        ],
        properties: {
          id: { type: "string" },
          workflowId: { type: "string" },
          taskId: { type: "string" },
          attemptNumber: { type: "integer" },
          workerId: { type: "string" },
          status: {
            enum: ["running", "completed", "failed", "cancelled", "expired"],
          },
          leaseExpiresAt: schemaRef("DateTime"),
          heartbeatAt: schemaRef("DateTime"),
          result: {},
          error: { type: ["string", "null"] },
          startedAt: schemaRef("DateTime"),
          completedAt: schemaRef("NullableDateTime"),
        },
        examples: [
          {
            id: "attempt-1",
            workflowId: "workflow-1",
            taskId: "task-1",
            attemptNumber: 1,
            workerId: "worker-1",
            status: "running",
            leaseExpiresAt: "2026-12-10T08:00:30.000Z",
            heartbeatAt: "2026-12-10T08:00:00.000Z",
          },
        ],
      },
      TaskClaimResponse: {
        type: "object",
        required: ["workflowId", "workspaceId", "task", "attempt", "event"],
        properties: {
          workflowId: { type: "string" },
          workspaceId: { type: "string" },
          task: {
            type: "object",
            required: [
              "id",
              "key",
              "role",
              "title",
              "sequence",
              "input",
              "dependencies",
              "attemptCount",
              "maxAttempts",
              "retryDelayMs",
              "timeoutMs",
            ],
            properties: {
              id: { type: "string" },
              key: { type: "string" },
              role: {
                enum: ["researcher", "coder", "reviewer", "synthesizer"],
              },
              title: { type: "string" },
              sequence: { type: "integer" },
              input: { type: "object", additionalProperties: true },
              dependencies: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    key: { type: "string" },
                    role: { type: "string" },
                    output: {},
                    error: { type: ["string", "null"] },
                  },
                },
              },
              attemptCount: { type: "integer" },
              maxAttempts: { type: "integer" },
              retryDelayMs: { type: "integer" },
              timeoutMs: { type: "integer" },
            },
          },
          attempt: {
            type: "object",
            required: [
              "id",
              "number",
              "workerId",
              "leaseToken",
              "leaseExpiresAt",
            ],
            properties: {
              id: { type: "string" },
              number: { type: "integer" },
              workerId: { type: "string" },
              leaseToken: {
                type: "string",
                pattern: "^[a-f0-9]{64}$",
                description: "Raw fencing token returned exactly once.",
              },
              leaseExpiresAt: schemaRef("DateTime"),
            },
          },
          event: schemaRef("WorkflowEvent"),
        },
        examples: [
          {
            workflowId: "workflow-1",
            workspaceId: "workspace-a",
            task: {
              id: "task-1",
              key: "research",
              role: "researcher",
              title: "Inspect the repository",
              sequence: 1,
              input: {},
              dependencies: [],
              attemptCount: 1,
              maxAttempts: 2,
              retryDelayMs: 500,
              timeoutMs: 120000,
            },
            attempt: {
              id: "attempt-1",
              number: 1,
              workerId: "worker-1",
              leaseToken:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              leaseExpiresAt: "2026-12-10T08:00:30.000Z",
            },
            event: {
              sequence: 2,
              type: "task.started",
              payload: { taskId: "task-1" },
              createdAt: "2026-12-10T08:00:00.000Z",
            },
          },
        ],
      },
      AttemptResponse: {
        type: "object",
        required: ["attempt"],
        properties: { attempt: schemaRef("TaskAttempt") },
        examples: [
          {
            attempt: {
              id: "attempt-1",
              workflowId: "workflow-1",
              taskId: "task-1",
              attemptNumber: 1,
              workerId: "worker-1",
              status: "running",
              leaseExpiresAt: "2026-12-10T08:00:30.000Z",
              heartbeatAt: "2026-12-10T08:00:00.000Z",
            },
          },
        ],
      },
      WorkerTerminalResponse: {
        type: "object",
        required: ["attempt", "task", "event", "workflow"],
        properties: {
          attempt: schemaRef("TaskAttempt"),
          task: schemaRef("AgentTask"),
          event: schemaRef("WorkflowEvent"),
          workflow: {
            type: "object",
            required: ["id", "status", "progress"],
            properties: {
              id: { type: "string" },
              status: {
                enum: [
                  "running",
                  "interrupted",
                  "completed",
                  "failed",
                  "cancelled",
                ],
              },
              progress: schemaRef("WorkflowProgress"),
            },
          },
        },
        examples: [
          {
            attempt: {
              id: "attempt-1",
              workflowId: "workflow-1",
              taskId: "task-1",
              attemptNumber: 1,
              workerId: "worker-1",
              status: "completed",
              leaseExpiresAt: "2026-12-10T08:00:30.000Z",
              heartbeatAt: "2026-12-10T08:00:20.000Z",
              result: { summary: "Inspection completed." },
              error: null,
              startedAt: "2026-12-10T08:00:00.000Z",
              completedAt: "2026-12-10T08:00:21.000Z",
            },
            task: {
              id: "task-1",
              workflowId: "workflow-1",
              workspaceId: "workspace-a",
              key: "research",
              role: "researcher",
              title: "Inspect the repository",
              sequence: 1,
              status: "completed",
              dependsOn: [],
              attemptCount: 1,
              maxAttempts: 2,
            },
            event: {
              sequence: 3,
              type: "task.completed",
              payload: { taskId: "task-1", attemptId: "attempt-1" },
              createdAt: "2026-12-10T08:00:21.000Z",
            },
            workflow: {
              id: "workflow-1",
              status: "running",
              progress: {
                queued: 1,
                running: 0,
                completed: 1,
                failed: 0,
                cancelled: 0,
                total: 2,
              },
            },
          },
        ],
      },
      WorkflowRun: {
        type: "object",
        required: [
          "id",
          "workflowId",
          "workflowName",
          "trigger",
          "status",
          "steps",
          "startedAt",
        ],
        properties: {
          id: { type: "string" },
          agentRunId: { type: ["string", "null"] },
          workflowId: { type: "string" },
          workflowName: { type: "string" },
          trigger: { type: "string" },
          status: { type: "string" },
          steps: { type: "array", items: { type: "string" } },
          result: { type: ["string", "null"] },
          startedAt: schemaRef("DateTime"),
          completedAt: schemaRef("NullableDateTime"),
        },
        examples: [
          {
            id: "workflow-run-1",
            agentRunId: "run-1",
            workflowId: "release-review",
            workflowName: "Release readiness",
            trigger: "manual run",
            status: "completed",
            steps: ["Inspect diff", "Run checks"],
            result: "All checks passed.",
            startedAt: "2026-12-10T08:00:00.000Z",
            completedAt: "2026-12-10T08:01:00.000Z",
          },
        ],
      },
      WorkflowRunListResponse: {
        type: "object",
        required: ["runs"],
        properties: {
          runs: { type: "array", items: schemaRef("WorkflowRun") },
        },
        examples: [{ runs: [] }],
      },
      AgentRun: {
        type: "object",
        required: [
          "id",
          "conversationId",
          "mode",
          "provider",
          "model",
          "status",
          "input",
          "toolCallCount",
          "startedAt",
        ],
        properties: {
          id: { type: "string" },
          conversationId: { type: ["string", "null"] },
          mode: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
          status: { type: "string" },
          input: { type: ["string", "null"] },
          result: { type: ["string", "null"] },
          error: { type: ["string", "null"] },
          toolCallCount: { type: "integer" },
          startedAt: schemaRef("DateTime"),
          completedAt: schemaRef("NullableDateTime"),
        },
        examples: [
          {
            id: "run-1",
            conversationId: "conversation-1",
            mode: "live",
            provider: "openai-compatible",
            model: "model-name",
            status: "completed",
            input: "Review this change.",
            result: "The change is ready.",
            error: null,
            toolCallCount: 3,
            startedAt: "2026-12-10T08:00:00.000Z",
            completedAt: "2026-12-10T08:01:00.000Z",
          },
        ],
      },
      AgentRunListResponse: {
        type: "object",
        required: ["runs"],
        properties: {
          runs: { type: "array", items: schemaRef("AgentRun") },
        },
        examples: [{ runs: [] }],
      },
      CancellationResponse: {
        type: "object",
        required: ["cancellationRequested", "runId"],
        properties: {
          cancellationRequested: { const: true },
          runId: { type: "string" },
        },
        examples: [{ cancellationRequested: true, runId: "run-1" }],
      },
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
    },
  },
};
