import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ATTESTATION_PROTOCOL_VERSION,
  generateWorkerSigningKeyPair,
  signAttestationClaims,
} from "./attestation.mjs";
import { createTandemApi } from "./app.mjs";
import { generateTotpCode } from "./mfa.mjs";
import { requestChatCompletion, resolveProviderConfig } from "./provider.mjs";
import { buildLiveMessages, repositoryToolDefinitions } from "./runtime.mjs";
import { MetricsRegistry } from "./security.mjs";
import { writeSseEvent } from "./sse.mjs";

import {
  createFixture,
  workspaceHeaders,
  workspaceHeadersForClient,
  sessionHeaders,
  workspaceState,
  jsonRequest,
  workerRequest,
  registerTestUser,
  loginTestUser,
  createTestWorkspace,
  authenticationHeaders,
  readSetCookie,
  waitFor,
  closeServer,
  parseSse,
  readSseTimeline,
  sseData,
  fragmentedEventStreamResponse,
  delayedSseResponse,
  completionResponse,
  liveProviderEnvironment,
  teamChatPayload,
  dagTaskGraph,
  dagChat,
  teamChat,
  modelRequestRole,
  hasToolResult,
  processIsRunning,
} from "./api-test-support.mjs";
const workspaceA = "test-workspace-a";
const workspaceB = "test-workspace-b";


test("JSON body and attachment limits fail at the HTTP boundary", async (t) => {
  const bodyLimitFixture = await createFixture(t, {
    env: { TANDEM_JSON_BODY_LIMIT: "1mb" },
  });
  const oversizedBody = await fetch(
    `${bodyLimitFixture.baseUrl}/api/auth/login`,
    {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "large-body@example.test",
      password: "not-used",
      padding: "x".repeat(1_100_000),
    }),
    },
  );
  assert.equal(oversizedBody.status, 413);
  const oversizedPayload = await oversizedBody.json();
  assert.equal(oversizedPayload.error.code, "payload_too_large");

  const fixture = await createFixture(t);
  const chat = (body) =>
    fetch(`${fixture.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        ...workspaceHeaders(fixture, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  const tooMany = await chat({
    ...teamChatPayload(),
    attachments: Array.from({ length: 13 }, (_, index) => ({
      id: `too-many-${index}`,
      name: `file-${index}.txt`,
      type: "text/plain",
      content: "x",
    })),
  });
  assert.equal(tooMany.status, 400);
  const tooManyPayload = await tooMany.json();
  assert.ok(
    tooManyPayload.error.details.fields.some(
      (field) => field.path === "attachments",
    ),
  );

  const oneTooLarge = await chat({
    ...teamChatPayload(),
    message: "",
    attachments: [
      {
        id: "one-too-large",
        name: "too-large.txt",
        type: "text/plain",
        dataUrl: `data:text/plain;base64,${randomBytes(
          4 * 1024 * 1024 + 1,
        ).toString("base64")}`,
      },
    ],
  });
  assert.equal(oneTooLarge.status, 413);
  const oneTooLargePayload = await oneTooLarge.json();
  assert.equal(oneTooLargePayload.error.code, "payload_too_large");
  assert.match(oneTooLargePayload.error.message, /per-file limit/);

  const aggregateTooLarge = await chat({
    ...teamChatPayload(),
    message: "",
    attachments: [
      {
        id: "aggregate-1",
        name: "aggregate-1.txt",
        type: "text/plain",
        dataUrl: `data:text/plain;base64,${randomBytes(
          4 * 1024 * 1024,
        ).toString("base64")}`,
      },
      {
        id: "aggregate-2",
        name: "aggregate-2.txt",
        type: "text/plain",
        dataUrl: `data:text/plain;base64,${randomBytes(
          4 * 1024 * 1024,
        ).toString("base64")}`,
      },
      {
        id: "aggregate-overflow",
        name: "aggregate-overflow.txt",
        type: "text/plain",
        content: "x",
      },
    ],
  });
  assert.equal(aggregateTooLarge.status, 413);
  const aggregatePayload = await aggregateTooLarge.json();
  assert.equal(aggregatePayload.error.code, "payload_too_large");
  assert.match(aggregatePayload.error.message, /aggregate limit/);
});
