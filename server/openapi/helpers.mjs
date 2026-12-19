export const schemaRef = (name) => ({ $ref: `#/components/schemas/${name}` });

export const jsonResponse = (schema, description, example) => ({
  description,
  content: {
    "application/json": {
      schema,
      ...(example === undefined ? {} : { example }),
    },
  },
});

export const errorResponse = (description) =>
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

export const noContentResponse = (description) => ({ description });

export const sseResponse = (description, example) => ({
  description,
  content: {
    "text/event-stream": {
      schema: { type: "string" },
      example,
    },
  },
});

export const pathParameter = (name, description) => ({
  name,
  in: "path",
  required: true,
  description,
  schema: { type: "string", minLength: 1, maxLength: 160 },
});

export const queryLimit = {
  name: "limit",
  in: "query",
  description: "Maximum number of records to return.",
  schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
};

export const workspaceHeader = {
  $ref: "#/components/parameters/WorkspaceHeaderParameter",
};
export const requestIdHeader = {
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

export const readSecurity = { sessionCookie: [], workspaceId: [] };
export const writeSecurity = {
  sessionCookie: [],
  csrfToken: [],
  workspaceId: [],
};
export const accountWriteSecurity = { sessionCookie: [], csrfToken: [] };
export const workerSecurity = { workerBearer: [] };
