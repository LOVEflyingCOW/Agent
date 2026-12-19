export const securitySchemes = {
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
    };

export const parameters = {
  WorkspaceHeaderParameter: {
    name: "X-Workspace-Id",
    in: "header",
    required: true,
    description:
      "Identifier of a workspace available to the authenticated account.",
    schema: { type: "string", minLength: 8, maxLength: 64 },
  },
    };
