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


test("worker API enforces attestation, key ownership, scope, and roles", async (t) => {
  const fixture = await createFixture(t);
  const registration = await jsonRequest(
    fixture,
    "/api/workers/register",
    workspaceA,
    {
      method: "POST",
      body: {
        name: "Coder sandbox",
        leaseSeconds: 30,
        capabilities: {
          roles: ["coder"],
          maxConcurrency: 1,
          sandbox: "container",
        },
      },
    },
  );
  assert.equal(
    registration.response.status,
    201,
    JSON.stringify(registration.body),
  );
  assert.match(registration.body.token, /^[a-f0-9]{64}$/);
  assert.equal(registration.body.worker.tokenHash, undefined);

  const savedToken = fixture.api.workspaceStore.db
    .prepare("SELECT token_hash FROM workers WHERE id = ?")
    .get(registration.body.worker.id);
  assert.notEqual(savedToken.token_hash, registration.body.token);
  assert.equal(savedToken.token_hash.length, 64);
  const workerId = registration.body.worker.id;

  const workflowA = fixture.api.workspaceStore.createAgentWorkflow(workspaceA, {
    key: "scoped-workflow-a",
    name: "Scoped workflow A",
    maxConcurrency: 1,
    nodes: [
      {
        key: "scoped-coder",
        role: "coder",
        title: "Scoped coder",
        sequence: 1,
        input: {},
      },
    ],
    edges: [],
  });
  fixture.api.workspaceStore.createAgentWorkflow(workspaceB, {
    key: "scoped-workflow-b",
    name: "Scoped workflow B",
    maxConcurrency: 1,
    nodes: [
      {
        key: "foreign-coder",
        role: "coder",
        title: "Foreign coder",
        sequence: 1,
        input: {},
      },
    ],
    edges: [],
  });

  const beforeAttestation = await workerRequest(
    fixture,
    registration.body.token,
    {
      route: "/tasks/claim",
      body: { workflowId: workflowA.id, roles: ["coder"] },
    },
  );
  assert.equal(beforeAttestation.response.status, 403);
  assert.equal(
    beforeAttestation.body.error.details.code,
    "worker_attestation_required",
  );

  const unauthenticated = await fetch(
    `${fixture.baseUrl}/api/worker/tasks/claim`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roles: ["coder"] }),
    },
  );
  assert.equal(unauthenticated.status, 401);

  const escalation = await workerRequest(fixture, registration.body.token, {
    route: "/tasks/claim",
    body: { roles: ["researcher"] },
  });
  assert.equal(escalation.response.status, 403);

  const signingKeyPair = generateWorkerSigningKeyPair();
  const signingKeyRegistration = await workerRequest(
    fixture,
    registration.body.token,
    {
      route: "/signing-key",
      body: { publicKeyPem: signingKeyPair.publicKeyPem },
    },
  );
  assert.equal(signingKeyRegistration.response.status, 201);
  assert.match(
    signingKeyRegistration.body.signingKey.fingerprint,
    /^[a-f0-9]{64}$/,
  );
  const keyId = signingKeyRegistration.body.signingKey.id;

  const challengeResponse = await workerRequest(
    fixture,
    registration.body.token,
    {
      route: "/attestation/challenges",
      body: { keyId },
    },
  );
  assert.equal(challengeResponse.response.status, 201);
  const challenge = challengeResponse.body.challenge;
  const issuedAt = new Date();
  const claims = {
    protocolVersion: ATTESTATION_PROTOCOL_VERSION,
    challengeId: challenge.id,
    nonce: challenge.nonce,
    keyId,
    workerId,
    workspaceId: workspaceA,
    runtime: "docker",
    serverVersion: "27.0.0",
    sandbox: "container",
    image: "node:22-bookworm-slim",
    imageId: `sha256:${"a".repeat(64)}`,
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + 60_000).toISOString(),
  };
  const attestationResponse = await workerRequest(
    fixture,
    registration.body.token,
    {
      route: "/attestation",
      body: {
        challengeId: challenge.id,
        keyId,
        claims,
        signature: signAttestationClaims(signingKeyPair.privateKeyPem, claims),
      },
    },
  );
  assert.equal(attestationResponse.response.status, 201);
  assert.equal(attestationResponse.body.attestation.imageId, claims.imageId);

  const replay = await workerRequest(fixture, registration.body.token, {
    route: "/attestation",
    body: {
      challengeId: challenge.id,
      keyId,
      claims,
      signature: signAttestationClaims(signingKeyPair.privateKeyPem, claims),
    },
  });
  assert.equal(replay.response.status, 409);
  assert.equal(
    replay.body.error.details.code,
    "attestation_challenge_rejected",
  );

  const ownerKeys = await jsonRequest(
    fixture,
    `/api/workers/${workerId}/signing-keys`,
    workspaceA,
  );
  assert.equal(ownerKeys.response.status, 200);
  assert.equal(ownerKeys.body.signingKeys.length, 1);
  assert.equal(ownerKeys.body.signingKeys[0].id, keyId);

  const ownerAttestation = await jsonRequest(
    fixture,
    `/api/workers/${workerId}/attestation`,
    workspaceA,
  );
  assert.equal(ownerAttestation.response.status, 200);
  assert.equal(
    ownerAttestation.body.attestation.id,
    attestationResponse.body.attestation.id,
  );

  const foreignOwner = await jsonRequest(
    fixture,
    `/api/workers/${workerId}/signing-keys`,
    workspaceB,
  );
  assert.equal(foreignOwner.response.status, 404);

  const wrongScope = await workerRequest(fixture, registration.body.token, {
    route: "/tasks/claim",
    body: {
      workflowId: "not-the-registered-workspace-workflow",
      roles: ["coder"],
    },
  });
  assert.equal(wrongScope.response.status, 204);

  const claim = await workerRequest(fixture, registration.body.token, {
    route: "/tasks/claim",
    body: { workflowId: workflowA.id, roles: ["coder"] },
  });
  assert.equal(claim.response.status, 201);
  assert.equal(claim.body.workflowId, workflowA.id);
  assert.equal(claim.body.task.key, "scoped-coder");
  assert.match(claim.body.attempt.leaseToken, /^[a-f0-9]{64}$/);

  const revoked = await jsonRequest(
    fixture,
    `/api/workers/${workerId}/signing-keys/${keyId}`,
    workspaceA,
    { method: "DELETE" },
  );
  assert.equal(revoked.response.status, 200);
  assert.equal(revoked.body.revoked, true);

  const revokedChallenge = await workerRequest(
    fixture,
    registration.body.token,
    {
      route: "/attestation/challenges",
      body: { keyId },
    },
  );
  assert.equal(revokedChallenge.response.status, 403);
  assert.match(revokedChallenge.body.error.message, /signing key is inactive/i);

  const currentAfterRevocation = await jsonRequest(
    fixture,
    `/api/workers/${workerId}/attestation`,
    workspaceA,
  );
  assert.equal(currentAfterRevocation.body.attestation, null);
  const auditEvents = fixture.api.workspaceStore.listAuditEvents(
    workspaceA,
    100,
  );
  assert.ok(
    auditEvents.some((event) => event.action === "worker.signing_key_revoked"),
  );
});

test("attestation rejects challenge abuse and substituted runtime claims", async (t) => {
  const fixture = await createFixture(t);
  const registration = await jsonRequest(
    fixture,
    "/api/workers/register",
    workspaceA,
    {
      method: "POST",
      body: {
        name: "Attestation negative paths",
        leaseSeconds: 30,
        capabilities: {
          roles: ["coder"],
          maxConcurrency: 1,
          sandbox: "container",
        },
      },
    },
  );
  assert.equal(registration.response.status, 201);
  const workerId = registration.body.worker.id;
  const workerToken = registration.body.token;

  const firstKeyPair = generateWorkerSigningKeyPair();
  const firstKey = await workerRequest(fixture, workerToken, {
    route: "/signing-key",
    body: { publicKeyPem: firstKeyPair.publicKeyPem },
  });
  assert.equal(firstKey.response.status, 201);
  const keyId = firstKey.body.signingKey.id;

  const secondKeyPair = generateWorkerSigningKeyPair();

  const issueChallenge = async () => {
    const response = await workerRequest(fixture, workerToken, {
      route: "/attestation/challenges",
      body: { keyId },
    });
    assert.equal(response.response.status, 201);
    return response.body.challenge;
  };
  const claimsFor = (challenge, overrides = {}) => {
    const issuedAt = new Date();
    return {
      protocolVersion: ATTESTATION_PROTOCOL_VERSION,
      challengeId: challenge.id,
      nonce: challenge.nonce,
      keyId,
      workerId,
      workspaceId: workspaceA,
      runtime: "docker",
      serverVersion: "27.0.0",
      sandbox: "container",
      image: "node:22-bookworm-slim",
      imageId: `sha256:${"b".repeat(64)}`,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + 60_000).toISOString(),
      ...overrides,
    };
  };
  const submit = async (challenge, claims, signature = null) =>
    workerRequest(fixture, workerToken, {
      route: "/attestation",
      body: {
        challengeId: challenge.id,
        keyId: claims.keyId,
        claims,
        signature:
          signature ??
          signAttestationClaims(firstKeyPair.privateKeyPem, claims),
      },
    });

  const wrongNonceChallenge = await issueChallenge();
  const wrongNonceClaims = claimsFor(wrongNonceChallenge, {
    nonce: randomBytes(32).toString("base64url"),
  });
  const wrongNonce = await submit(wrongNonceChallenge, wrongNonceClaims);
  assert.equal(wrongNonce.response.status, 409);
  assert.equal(
    wrongNonce.body.error.details.code,
    "attestation_nonce_mismatch",
  );

  const wrongWorkerChallenge = await issueChallenge();
  const wrongWorker = await submit(
    wrongWorkerChallenge,
    claimsFor(wrongWorkerChallenge, { workerId: "another-worker" }),
  );
  assert.equal(wrongWorker.response.status, 400);
  assert.equal(
    wrongWorker.body.error.details.code,
    "attestation_claim_invalid",
  );

  const wrongWorkspaceChallenge = await issueChallenge();
  const wrongWorkspace = await submit(
    wrongWorkspaceChallenge,
    claimsFor(wrongWorkspaceChallenge, { workspaceId: workspaceB }),
  );
  assert.equal(wrongWorkspace.response.status, 400);
  assert.equal(
    wrongWorkspace.body.error.details.code,
    "attestation_claim_invalid",
  );

  const wrongKeyChallenge = await issueChallenge();
  const unrelatedKeyId = "unrelated-signing-key";
  const wrongKeyClaims = claimsFor(wrongKeyChallenge, {
    keyId: unrelatedKeyId,
  });
  const wrongKey = await workerRequest(fixture, workerToken, {
    route: "/attestation",
    body: {
      challengeId: wrongKeyChallenge.id,
      keyId: unrelatedKeyId,
      claims: wrongKeyClaims,
      signature: signAttestationClaims(
        secondKeyPair.privateKeyPem,
        wrongKeyClaims,
      ),
    },
  });
  assert.equal(wrongKey.response.status, 409);
  assert.equal(
    wrongKey.body.error.details.code,
    "attestation_challenge_rejected",
  );

  const wrongImageChallenge = await issueChallenge();
  const wrongImage = await submit(
    wrongImageChallenge,
    claimsFor(wrongImageChallenge, { imageId: "sha256:not-a-digest" }),
  );
  assert.equal(wrongImage.response.status, 400);

  const wrongSignatureChallenge = await issueChallenge();
  const wrongSignatureClaims = claimsFor(wrongSignatureChallenge);
  const wrongSignature = await submit(
    wrongSignatureChallenge,
    wrongSignatureClaims,
    signAttestationClaims(secondKeyPair.privateKeyPem, wrongSignatureClaims),
  );
  assert.equal(wrongSignature.response.status, 400);
  assert.equal(
    wrongSignature.body.error.details.code,
    "attestation_signature_invalid",
  );

  const expiredChallenge = await issueChallenge();
  fixture.api.workspaceStore.db
    .prepare(
      "UPDATE worker_attestation_challenges SET expires_at = ? WHERE id = ?",
    )
    .run(new Date(Date.now() - 1_000).toISOString(), expiredChallenge.id);
  const expired = await submit(expiredChallenge, claimsFor(expiredChallenge));
  assert.equal(expired.response.status, 409);
  assert.equal(
    expired.body.error.details.code,
    "attestation_challenge_rejected",
  );

  const expiredClaimsChallenge = await issueChallenge();
  const expiredIssueTime = new Date(Date.now() - 120_000);
  const expiredClaims = claimsFor(expiredClaimsChallenge, {
    issuedAt: expiredIssueTime.toISOString(),
    expiresAt: new Date(expiredIssueTime.getTime() + 60_000).toISOString(),
  });
  const expiredClaim = await submit(expiredClaimsChallenge, expiredClaims);
  assert.equal(expiredClaim.response.status, 400);
  assert.equal(
    expiredClaim.body.error.details.code,
    "attestation_claim_invalid",
  );
});

test("streaming admission returns retry guidance and releases request leases", async (t) => {
  const fixture = await createFixture(t, {
    env: {
      TANDEM_ADMISSION_CHAT_CAPACITY: "1",
      TANDEM_ADMISSION_LEASE_MS: "5000",
    },
  });
  const existing = fixture.api.workspaceStore.acquireAdmissionLease({
    scope: "chat",
    ownerId: "preexisting-chat",
    capacity: 1,
    ttlMs: 5_000,
  });
  assert.equal(existing.acquired, true);

  const overloaded = await jsonRequest(fixture, "/api/chat", workspaceA, {
    method: "POST",
    body: {
      message: "This request should be rejected by admission control.",
      attachments: [],
      history: [],
      knowledge: [],
      options: { agentMode: "solo", contextMode: "none" },
      settings: {
        memory: false,
        citations: false,
        requireApproval: true,
        allowNetwork: false,
      },
    },
  });
  assert.equal(overloaded.response.status, 429);
  assert.equal(
    overloaded.body.error.details.code,
    "admission_capacity_exhausted",
  );
  assert.equal(overloaded.body.error.details.scope, "chat");
  assert.equal(overloaded.body.error.details.active, 1);
  assert.equal(overloaded.body.error.details.capacity, 1);
  assert.equal(overloaded.response.headers.get("retry-after"), "5");

  assert.equal(
    fixture.api.workspaceStore.releaseAdmissionLease(
      existing.lease.id,
      "preexisting-chat",
    ),
    true,
  );
  const accepted = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: "A normal request should release its admission lease.",
      attachments: [],
      history: [],
      knowledge: [],
      options: { agentMode: "solo", contextMode: "none" },
      settings: {
        memory: false,
        citations: false,
        requireApproval: true,
        allowNetwork: false,
      },
    }),
  });
  assert.equal(accepted.status, 200);
  await accepted.text();
  assert.deepEqual(
    fixture.api.workspaceStore
      .getAdmissionSnapshot()
      .filter((entry) => entry.scope === "chat"),
    [],
  );

  const admission = fixture.api.metrics.snapshot().admission;
  assert.equal(
    admission.attempts.find((entry) => entry.key === "chat")?.count,
    2,
  );
  assert.equal(
    admission.decisions.find((entry) => entry.key === "chat|accepted")?.count,
    1,
  );
  assert.equal(
    admission.decisions.find((entry) => entry.key === "chat|rejected")?.count,
    1,
  );
  assert.equal(admission.durationMs.count, 2);
});

test("worker claim metrics distinguish claimed and empty outcomes", async (t) => {
  const fixture = await createFixture(t);
  const registration = await jsonRequest(
    fixture,
    "/api/workers/register",
    workspaceA,
    {
      method: "POST",
      body: {
        name: "Metric claim worker",
        leaseSeconds: 30,
        capabilities: {
          roles: ["coder"],
          maxConcurrency: 1,
          sandbox: "process-only",
        },
      },
    },
  );
  assert.equal(registration.response.status, 201);

  const workflow = fixture.api.workspaceStore.createAgentWorkflow(workspaceA, {
    key: "metric-claim-workflow",
    name: "Metric claim workflow",
    maxConcurrency: 1,
    nodes: [
      {
        key: "metric-coder",
        role: "coder",
        title: "Claim metric task",
        sequence: 1,
        maxAttempts: 1,
      },
    ],
    edges: [],
  });

  const claimed = await workerRequest(fixture, registration.body.token, {
    route: "/tasks/claim",
    body: { workflowId: workflow.id, roles: ["coder"] },
  });
  assert.equal(claimed.response.status, 201);
  assert.equal(claimed.body.task.key, "metric-coder");

  const empty = await workerRequest(fixture, registration.body.token, {
    route: "/tasks/claim",
    body: { workflowId: workflow.id, roles: ["coder"] },
  });
  assert.equal(empty.response.status, 204);
  assert.equal(empty.body, null);

  const workerMetrics = fixture.api.metrics.snapshot().workerClaims;
  assert.deepEqual(workerMetrics.outcomes, [
    { key: "claimed", count: 1 },
    { key: "empty", count: 1 },
  ]);
  assert.equal(workerMetrics.durationMs.count, 2);
});
