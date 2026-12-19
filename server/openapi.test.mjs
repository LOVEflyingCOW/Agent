import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createTandemApi } from "./app.mjs";
import { openApiDocument } from "./openapi.mjs";

const httpMethods = new Set(["get", "post", "put", "delete", "patch"]);

test("OpenAPI local references resolve and operation identifiers are unique", () => {
  const references = [];
  walkDocument(openApiDocument, (value, location) => {
    if (typeof value.$ref === "string") {
      references.push({ ref: value.$ref, location });
    }
  });

  assert.ok(references.length > 100);
  for (const { ref, location } of references) {
    assert.match(ref, /^#\//, `${location} must use a local reference`);
    assert.notEqual(
      resolveJsonPointer(openApiDocument, ref),
      undefined,
      `${location} points to missing ${ref}`,
    );
  }

  const operationIds = [];
  for (const [pathname, item] of Object.entries(openApiDocument.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!httpMethods.has(method)) continue;
      assert.equal(
        typeof operation.operationId,
        "string",
        `${method.toUpperCase()} ${pathname} needs an operationId`,
      );
      operationIds.push(operation.operationId);
    }
  }
  assert.equal(
    new Set(operationIds).size,
    operationIds.length,
    "operationId values must be unique",
  );
});

test("OpenAPI paths exactly match the mounted Express route table", async (t) => {
  const fixture = await createFixture(t);
  const actualRoutes = collectExpressRoutes(fixture.api.app.router.stack);
  const documentedRoutes = collectOpenApiRoutes(openApiDocument);

  assert.deepEqual(
    [...documentedRoutes].sort(),
    [...actualRoutes].sort(),
    "OpenAPI routes and Express mounts diverged",
  );
});

test("core operations have structured success and error contracts", () => {
  const coreOperations = [
    ["/health/live", "get", "200"],
    ["/chat", "post", "200"],
    ["/agent-workflows/{id}", "get", "200"],
    ["/agent-workflows/{id}/resume", "post", "200"],
    ["/workers/register", "post", "201"],
    ["/worker/tasks/claim", "post", "201"],
    ["/worker/attempts/{attemptId}/complete", "post", "200"],
    ["/knowledge/search", "get", "200"],
    ["/repository/tree", "get", "200"],
    ["/metrics", "get", "200"],
  ];

  for (const [pathname, method, status] of coreOperations) {
    const operation = openApiDocument.paths[pathname]?.[method];
    assert.ok(operation, `missing ${method.toUpperCase()} ${pathname}`);
    const response = operation.responses?.[status];
    assert.ok(
      response,
      `missing ${status} for ${method.toUpperCase()} ${pathname}`,
    );
    const content = response.content || {};
    assert.ok(
      Object.keys(content).length > 0,
      `${method.toUpperCase()} ${pathname} ${status} needs a media type`,
    );
    for (const [mediaType, entry] of Object.entries(content)) {
      assert.ok(
        entry.schema && Object.keys(entry.schema).length > 0,
        `${method.toUpperCase()} ${pathname} ${status} ${mediaType} needs a schema`,
      );
    }
  }

  for (const [pathname, item] of Object.entries(openApiDocument.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!httpMethods.has(method)) continue;
      for (const [status, response] of Object.entries(
        operation.responses || {},
      )) {
        if (Number(status) < 400) continue;
        if (
          status === "503" &&
          (pathname === "/health" || pathname === "/health/ready")
        ) {
          continue;
        }
        assert.deepEqual(
          response.content?.["application/json"]?.schema,
          { $ref: "#/components/schemas/ErrorEnvelope" },
          `${method.toUpperCase()} ${pathname} ${status} must use ErrorEnvelope`,
        );
      }
    }
  }
});

test("every successful response declares a schema or explicit no-content body", () => {
  for (const [pathname, item] of Object.entries(openApiDocument.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!httpMethods.has(method)) continue;
      for (const [status, response] of Object.entries(
        operation.responses || {},
      )) {
        const statusCode = Number(status);
        if (statusCode < 200 || statusCode >= 300) continue;

        const content = response.content || {};
        if (status === "204") {
          assert.deepEqual(
            content,
            {},
            `${method.toUpperCase()} ${pathname} 204 must not declare a body`,
          );
          continue;
        }

        assert.ok(
          Object.keys(content).length > 0,
          `${method.toUpperCase()} ${pathname} ${status} needs a response body`,
        );
        for (const [mediaType, entry] of Object.entries(content)) {
          assert.ok(
            entry.schema && Object.keys(entry.schema).length > 0,
            `${method.toUpperCase()} ${pathname} ${status} ${mediaType} needs a schema`,
          );
        }
      }
    }
  }
});

test("important schemas publish nonempty request and response examples", () => {
  const schemaNames = [
    "ErrorEnvelope",
    "AuthResult",
    "SessionResponse",
    "Workspace",
    "ChatRequest",
    "ChatAttachmentInput",
    "ChatAttachment",
    "AttachmentParseMetadata",
    "ExecutionReceipt",
    "ExecutionReceiptProposal",
    "ExecutionArtifact",
    "AgentWorkflow",
    "WorkflowEvent",
    "TaskGraph",
    "Worker",
    "WorkerResponse",
    "TaskClaimResponse",
    "Attestation",
    "KnowledgeSearchResponse",
    "RepositoryTreeResponse",
  ];

  for (const name of schemaNames) {
    const schema = openApiDocument.components.schemas[name];
    assert.ok(schema, `missing schema ${name}`);
    assert.ok(
      Array.isArray(schema.examples) && schema.examples.length > 0,
      `${name} needs at least one concrete example`,
    );
  }
});

test("chat contract publishes attachment limits and authoritative execution receipts", () => {
  const schemas = openApiDocument.components.schemas;
  const chatOperation = openApiDocument.paths["/chat"].post;

  assert.equal(schemas.ChatRequest.properties.attachments.maxItems, 12);
  assert.equal(
    schemas.ChatAttachmentInput.properties.dataUrl.maxLength,
    6000000,
  );
  assert.equal(
    schemas.AttachmentParseMetadata.properties.decodedBytes.minimum,
    0,
  );
  assert.deepEqual(schemas.ExecutionReceipt.properties.status.enum, [
    "answer_only",
    "proposal_ready",
  ]);
  assert.equal(schemas.ExecutionReceipt.properties.filesChanged.const, 0);
  assert.ok(chatOperation.responses["413"]);
  assert.ok(chatOperation.responses["415"]);
  assert.match(chatOperation.description, /artifact.*completed/i);
  assert.match(chatOperation.description, /done\.executionReceipt/);
  assert.match(chatOperation.description, /12 records/);
  assert.match(chatOperation.description, /4 MiB/);
  assert.match(chatOperation.description, /8 MiB/);
  assert.match(chatOperation.description, /120,000/);
});

test("representative HTTP envelopes match their documented schemas", async (t) => {
  const fixture = await createFixture(t);
  const server = await listen(fixture.api.app);
  t.after(() => closeServer(server));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

  const liveResponse = await fetch(`${baseUrl}/health/live`);
  const liveBody = await liveResponse.json();
  assert.equal(liveResponse.status, 200);
  assertRequiredKeys(
    liveBody,
    openApiDocument.components.schemas.LivenessResponse.required,
  );
  assert.equal(liveBody.requestId, liveResponse.headers.get("x-request-id"));

  const invalidResponse = await fetch(`${baseUrl}/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const invalidBody = await invalidResponse.json();
  assert.equal(invalidResponse.status, 400);
  assertRequiredKeys(
    invalidBody,
    openApiDocument.components.schemas.ErrorEnvelope.required,
  );
  assertRequiredKeys(
    invalidBody.error,
    openApiDocument.components.schemas.ErrorEnvelope.properties.error.required,
  );
  assert.equal(
    invalidBody.requestId,
    invalidResponse.headers.get("x-request-id"),
  );
});

async function createFixture(t) {
  const rootDirectory = mkdtempSync(path.join(tmpdir(), "tandem-openapi-"));
  const api = createTandemApi({
    rootDirectory,
    dataDirectory: path.join(rootDirectory, "data"),
    databasePath: path.join(rootDirectory, "data", "tandem.sqlite"),
    rateLimitsEnabled: false,
    env: {
      ...process.env,
      TANDEM_RATE_LIMIT_DISABLED: "1",
      TANDEM_FAST_TIMING: "1",
    },
  });
  t.after(async () => {
    await api.close();
    rmSync(rootDirectory, { recursive: true, force: true });
  });
  return { api, rootDirectory };
}

function collectExpressRoutes(stack, prefix = "") {
  const routes = new Set();
  for (const layer of stack || []) {
    if (layer.route) {
      const routePaths = Array.isArray(layer.route.path)
        ? layer.route.path
        : String(layer.route.path || "").split(",");
      for (const routePath of routePaths) {
        const fullPath = normalizePath(`${prefix}${routePath}`);
        for (const method of Object.keys(layer.route.methods || {})) {
          if (method === "_all") continue;
          routes.add(`${method.toUpperCase()} ${fullPath}`);
        }
      }
      continue;
    }
    if (layer.handle?.stack) {
      const mountPath = layer.rawPath || layer.path || "";
      for (const route of collectExpressRoutes(
        layer.handle.stack,
        `${prefix}${mountPath}`,
      )) {
        routes.add(route);
      }
    }
  }
  return routes;
}

function collectOpenApiRoutes(document) {
  const routes = new Set();
  const serverUrls = document.servers.map((server) =>
    server.url.replace(/\/$/, ""),
  );
  for (const [pathname, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!httpMethods.has(method)) continue;
      void operation;
      for (const serverUrl of serverUrls) {
        routes.add(
          `${method.toUpperCase()} ${normalizePath(`${serverUrl}${pathname}`)}`,
        );
      }
    }
  }
  return routes;
}

function normalizePath(pathname) {
  const normalized = `/${pathname}`.replace(/\/+/g, "/");
  return (
    normalized.replace(/:([A-Za-z0-9_]+)/g, "{$1}").replace(/\/$/, "") || "/"
  );
}

function walkDocument(value, visit, location = "$") {
  if (!value || typeof value !== "object") return;
  visit(value, location);
  for (const [key, child] of Object.entries(value)) {
    walkDocument(child, visit, `${location}.${key}`);
  }
}

function resolveJsonPointer(document, reference) {
  const parts = reference
    .slice(2)
    .split("/")
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current = document;
  for (const part of parts) {
    if (
      !current ||
      typeof current !== "object" ||
      !Object.prototype.hasOwnProperty.call(current, part)
    ) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function assertRequiredKeys(value, required) {
  assert.ok(value && typeof value === "object");
  for (const key of required || []) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(value, key),
      `response is missing required property ${key}`,
    );
  }
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1");
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
