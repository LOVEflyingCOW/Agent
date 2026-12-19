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


test("health reports readiness, liveness, and request correlation", async (t) => {
  const fixture = await createFixture(t);
  const response = await fetch(`${fixture.baseUrl}/api/health`);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.match(response.headers.get("x-request-id") || "", /^[0-9a-f-]{36}$/);
  assert.equal(body.status, "ready");
  assert.equal(body.persistence, "sqlite");
  assert.equal(body.repository, "path-contained");
  assert.equal(body.mode, "demo");
  assert.equal(body.checks.database, "up");
  assert.equal(body.requestId, response.headers.get("x-request-id"));

  const correlatedRequestId = "test-request-1234";
  const correlated = await fetch(`${fixture.baseUrl}/api/health/live`, {
    headers: { "x-request-id": correlatedRequestId },
  });
  const correlatedBody = await correlated.json();
  assert.equal(correlated.status, 200);
  assert.equal(correlatedBody.status, "live");
  assert.equal(correlated.headers.get("x-request-id"), correlatedRequestId);

  fixture.api.workspaceStore.close();
  const notReady = await fetch(`${fixture.baseUrl}/api/health`);
  const notReadyBody = await notReady.json();
  assert.equal(notReady.status, 503);
  assert.equal(notReadyBody.ok, false);
  assert.equal(notReadyBody.status, "not_ready");
  assert.equal(notReadyBody.checks.database, "down");

  const stillLive = await fetch(`${fixture.baseUrl}/api/health/live`);
  assert.equal(stillLive.status, 200);
});

test("production shell assets are public while workspace APIs stay authenticated", async (t) => {
  const fixture = await createFixture(t, {
    staticFiles: {
      "dist/index.html":
        '<!doctype html><html><body><div id="root">Tandem shell</div></body></html>',
      "dist/assets/app.js": "console.log('tandem shell');\n",
    },
  });
  assert.match(
    readFileSync(
      path.join(fixture.rootDirectory, "dist", "index.html"),
      "utf8",
    ),
    /Tandem shell/,
  );

  const root = await fetch(`${fixture.baseUrl}/`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(root.status, 200);
  assert.match(await root.text(), /Tandem shell/);

  const asset = await fetch(`${fixture.baseUrl}/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.match(await asset.text(), /tandem shell/);

  const nested = await fetch(`${fixture.baseUrl}/workspace/example`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(nested.status, 200);
  assert.match(await nested.text(), /Tandem shell/);

  const api = await fetch(`${fixture.baseUrl}/api/workspace`);
  assert.equal(api.status, 401);
  assert.equal((await api.json()).error.code, "unauthorized");
});

test("sessions require CSRF for logout and revoked cookies cannot be reused", async (t) => {
  const fixture = await createFixture(t);

  const sessionResponse = await fetch(`${fixture.baseUrl}/api/auth/session`, {
    headers: sessionHeaders(fixture),
  });
  const sessionPayload = await sessionResponse.json();
  assert.equal(sessionResponse.status, 200);
  assert.equal(sessionPayload.user.email, fixture.ownerA.user.email);
  assert.ok(
    sessionPayload.workspaces.some((workspace) => workspace.id === workspaceA),
  );

  const badLogin = await fetch(`${fixture.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: fixture.ownerA.user.email,
      password: "incorrect password",
    }),
  });
  const badLoginPayload = await badLogin.json();
  assert.equal(badLogin.status, 401);
  assert.equal(badLoginPayload.error.code, "unauthorized");

  const missingCsrf = await fetch(`${fixture.baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: {
      Cookie: fixture.ownerA.headers.Cookie,
      "x-workspace-id": workspaceA,
    },
  });
  assert.equal(missingCsrf.status, 403);
  assert.equal((await missingCsrf.json()).error.code, "forbidden");

  const logout = await fetch(`${fixture.baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: sessionHeaders(fixture),
  });
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { loggedOut: true });

  const revoked = await fetch(`${fixture.baseUrl}/api/auth/session`, {
    headers: sessionHeaders(fixture),
  });
  assert.equal(revoked.status, 401);

  const login = await fetch(`${fixture.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: fixture.ownerA.user.email,
      password: "correct horse battery staple",
    }),
  });
  const loginPayload = await login.json();
  assert.equal(login.status, 200);
  assert.equal(loginPayload.user.id, fixture.ownerA.user.id);
  assert.ok(authenticationHeaders(login).headers.Cookie);
});

test("reauthentication gates identity changes and revokes other sessions", async (t) => {
  const fixture = await createFixture(t);
  const secondSession = await loginTestUser(fixture, {
    email: fixture.ownerA.user.email,
  });

  const deniedEnrollment = await fetch(
    `${fixture.baseUrl}/api/auth/mfa/totp/enroll`,
    {
      method: "POST",
      headers: fixture.ownerA.headers,
    },
  );
  assert.equal(deniedEnrollment.status, 403);
  const deniedPayload = await deniedEnrollment.json();
  assert.equal(deniedPayload.error.details.reason, "reauthentication_required");

  const wrongPassword = await fetch(
    `${fixture.baseUrl}/api/auth/reauthenticate`,
    {
      method: "POST",
      headers: {
        ...fixture.ownerA.headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: "wrong password" }),
    },
  );
  assert.equal(wrongPassword.status, 401);

  const reauthenticated = await fetch(
    `${fixture.baseUrl}/api/auth/reauthenticate`,
    {
      method: "POST",
      headers: {
        ...fixture.ownerA.headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        password: "correct horse battery staple",
      }),
    },
  );
  assert.equal(reauthenticated.status, 200);
  const reauthenticatedPayload = await reauthenticated.json();
  assert.equal(reauthenticatedPayload.method, "password");
  assert.ok(Date.parse(reauthenticatedPayload.reauthenticatedAt) > 0);

  const revoked = await fetch(
    `${fixture.baseUrl}/api/auth/sessions/revoke-others`,
    {
      method: "POST",
      headers: fixture.ownerA.headers,
    },
  );
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).revokedSessions, 1);

  const staleSession = await fetch(`${fixture.baseUrl}/api/auth/session`, {
    headers: secondSession.headers,
  });
  assert.equal(staleSession.status, 401);
  const currentSession = await fetch(`${fixture.baseUrl}/api/auth/session`, {
    headers: fixture.ownerA.headers,
  });
  assert.equal(currentSession.status, 200);

  const events = fixture.api.workspaceStore.listAuditEventsForUser(
    fixture.ownerA.user.id,
    100,
  );
  assert.ok(events.some((event) => event.action === "auth.reauthenticated"));
  assert.ok(
    events.some((event) => event.action === "auth.other_sessions_revoked"),
  );
});

test("TOTP enrollment, login challenges, and recovery codes are one-time", async (t) => {
  const fixture = await createFixture(t);
  const reauthenticated = await fetch(
    `${fixture.baseUrl}/api/auth/reauthenticate`,
    {
      method: "POST",
      headers: {
        ...fixture.ownerA.headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        password: "correct horse battery staple",
      }),
    },
  );
  assert.equal(reauthenticated.status, 200);

  const enrollment = await fetch(
    `${fixture.baseUrl}/api/auth/mfa/totp/enroll`,
    {
      method: "POST",
      headers: fixture.ownerA.headers,
    },
  );
  assert.equal(enrollment.status, 201);
  const enrollmentPayload = await enrollment.json();
  assert.match(enrollmentPayload.secret, /^[A-Z2-7]{24,64}$/);
  assert.match(enrollmentPayload.otpauthUri, /^otpauth:\/\/totp\//);

  const activationCode = generateTotpCode(enrollmentPayload.secret, {
    timestamp: Date.now() - 30_000,
  });
  const activation = await fetch(
    `${fixture.baseUrl}/api/auth/mfa/totp/activate`,
    {
      method: "POST",
      headers: {
        ...fixture.ownerA.headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code: activationCode }),
    },
  );
  assert.equal(activation.status, 200);
  const activationPayload = await activation.json();
  assert.equal(activationPayload.enabled, true);
  assert.equal(activationPayload.recoveryCodes.length, 10);

  const passwordLogin = await fetch(`${fixture.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: fixture.ownerA.user.email,
      password: "correct horse battery staple",
    }),
  });
  assert.equal(passwordLogin.status, 202);
  const challenge = await passwordLogin.json();
  assert.equal(challenge.mfaRequired, true);
  assert.ok(challenge.challengeToken);

  const wrongCode = await fetch(`${fixture.baseUrl}/api/auth/login/mfa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeToken: challenge.challengeToken,
      code: "not-a-valid-code",
    }),
  });
  assert.equal(wrongCode.status, 401);

  const totpLogin = await fetch(`${fixture.baseUrl}/api/auth/login/mfa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeToken: challenge.challengeToken,
      code: generateTotpCode(enrollmentPayload.secret),
    }),
  });
  assert.equal(totpLogin.status, 200);
  const totpSession = authenticationHeaders(totpLogin);
  const totpPayload = await totpLogin.json();
  assert.ok(totpPayload.session.mfaVerifiedAt);

  const replay = await fetch(`${fixture.baseUrl}/api/auth/login/mfa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeToken: challenge.challengeToken,
      code: generateTotpCode(enrollmentPayload.secret),
    }),
  });
  assert.equal(replay.status, 401);

  const recoveryChallengeResponse = await fetch(
    `${fixture.baseUrl}/api/auth/login`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: fixture.ownerA.user.email,
        password: "correct horse battery staple",
      }),
    },
  );
  const recoveryChallenge = await recoveryChallengeResponse.json();
  const recoveryLogin = await fetch(`${fixture.baseUrl}/api/auth/login/mfa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeToken: recoveryChallenge.challengeToken,
      code: activationPayload.recoveryCodes[0],
    }),
  });
  assert.equal(recoveryLogin.status, 200);
  const recoveryPayload = await recoveryLogin.json();
  assert.ok(recoveryPayload.session.mfaVerifiedAt);

  const secondRecoveryChallengeResponse = await fetch(
    `${fixture.baseUrl}/api/auth/login`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: fixture.ownerA.user.email,
        password: "correct horse battery staple",
      }),
    },
  );
  const secondRecoveryChallenge = await secondRecoveryChallengeResponse.json();
  const reusedRecovery = await fetch(`${fixture.baseUrl}/api/auth/login/mfa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeToken: secondRecoveryChallenge.challengeToken,
      code: activationPayload.recoveryCodes[0],
    }),
  });
  assert.equal(reusedRecovery.status, 401);

  const mfaStatus = await fetch(`${fixture.baseUrl}/api/auth/mfa`, {
    headers: totpSession.headers,
  });
  assert.equal(mfaStatus.status, 200);
  assert.equal((await mfaStatus.json()).enabled, true);

  const events = fixture.api.workspaceStore.listAuditEventsForUser(
    fixture.ownerA.user.id,
    100,
  );
  assert.ok(events.some((event) => event.action === "auth.mfa_enabled"));
  assert.ok(events.some((event) => event.action === "auth.mfa_login"));
  assert.ok(events.some((event) => event.action === "auth.mfa_recovery_login"));
});

test("MFA challenges lock after five failed verification attempts", async (t) => {
  const fixture = await createFixture(t);
  const tokenHash = "a".repeat(64);
  fixture.api.workspaceStore.createMfaLoginChallenge(
    fixture.ownerA.user.id,
    tokenHash,
    new Date(Date.now() + 60_000),
  );

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = fixture.api.workspaceStore.verifyMfaLoginChallenge(
      tokenHash,
      () => ({ ok: false, reason: "invalid_code" }),
    );
    assert.equal(result.ok, false);
  }

  const locked = fixture.api.workspaceStore.verifyMfaLoginChallenge(
    tokenHash,
    () => ({ ok: true, value: { method: "totp" } }),
  );
  assert.equal(locked.ok, false);
  assert.equal(locked.reason, "invalid_or_expired");
});

test("viewer membership can read but cannot mutate owner-scoped resources", async (t) => {
  const fixture = await createFixture(t);
  const headers = fixture.viewerHeaders;

  const workspace = await fetch(`${fixture.baseUrl}/api/workspace`, {
    headers,
  });
  assert.equal(workspace.status, 200);

  const attemptedMutations = [
    fetch(`${fixture.baseUrl}/api/workspace`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        state: workspaceState("Viewer write"),
        revision: 1,
      }),
    }),
    fetch(`${fixture.baseUrl}/api/chat`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Attempt a viewer chat.",
        history: [],
        options: { agentMode: "solo", contextMode: "none" },
        settings: {},
      }),
    }),
    fetch(`${fixture.baseUrl}/api/knowledge`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        itemId: "viewer-write",
        name: "Viewer write",
        content: "This must not be indexed.",
      }),
    }),
    fetch(`${fixture.baseUrl}/api/repository/proposals`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        files: [
          { path: "src/example.ts", content: "export const viewer = true;\n" },
        ],
      }),
    }),
    fetch(`${fixture.baseUrl}/api/workflows/release-review/run`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        workflow: { name: "Viewer run", steps: ["Must not run"] },
      }),
    }),
  ];

  const responses = await Promise.all(attemptedMutations);
  for (const response of responses) {
    assert.equal(response.status, 403);
  }

  const search = await fetch(
    `${fixture.baseUrl}/api/knowledge/search?q=activation`,
    { headers },
  );
  assert.equal(search.status, 200);

  const members = await fetch(`${fixture.baseUrl}/api/workspace/members`, {
    headers,
  });
  assert.equal(members.status, 200);
  const membersPayload = await members.json();
  assert.ok(
    membersPayload.members.some(
      (member) =>
        member.userId === fixture.ownerA.user.id && member.role === "owner",
    ),
  );
  assert.ok(
    membersPayload.members.some(
      (member) =>
        member.userId === fixture.viewer.user.id && member.role === "viewer",
    ),
  );

  const audit = await fetch(`${fixture.baseUrl}/api/audit-events`, { headers });
  const usage = await fetch(`${fixture.baseUrl}/api/usage`, { headers });
  assert.equal(audit.status, 403);
  assert.equal(usage.status, 403);
});

test("member management is owner-only and preserves the last owner", async (t) => {
  const fixture = await createFixture(t);
  const viewerHeaders = fixture.viewerHeaders;

  const viewerAdd = await fetch(`${fixture.baseUrl}/api/workspace/members`, {
    method: "POST",
    headers: { ...viewerHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: fixture.ownerB.user.email,
      role: "viewer",
    }),
  });
  assert.equal(viewerAdd.status, 403);

  const viewerRemove = await fetch(
    `${fixture.baseUrl}/api/workspace/members/${fixture.ownerA.user.id}`,
    { method: "DELETE", headers: viewerHeaders },
  );
  assert.equal(viewerRemove.status, 403);

  const removeLastOwner = await jsonRequest(
    fixture,
    `/api/workspace/members/${fixture.ownerA.user.id}`,
    workspaceA,
    { method: "DELETE" },
  );
  assert.equal(removeLastOwner.response.status, 409);
  assert.match(
    removeLastOwner.body.error.message,
    /retain at least one owner/i,
  );

  const removeViewer = await jsonRequest(
    fixture,
    `/api/workspace/members/${fixture.viewer.user.id}`,
    workspaceA,
    { method: "DELETE" },
  );
  assert.equal(removeViewer.response.status, 200);
  assert.deepEqual(removeViewer.body, { removed: true });

  const members = await jsonRequest(
    fixture,
    "/api/workspace/members",
    workspaceA,
  );
  assert.equal(members.response.status, 200);
  assert.deepEqual(
    members.body.members.map((member) => ({
      userId: member.userId,
      role: member.role,
    })),
    [{ userId: fixture.ownerA.user.id, role: "owner" }],
  );
});

test("public and authenticated rate limits use independent buckets", async (t) => {
  const fixture = await createFixture(t, {
    env: {
      TANDEM_PUBLIC_RATE_LIMIT_PER_MINUTE: "10",
      TANDEM_RATE_LIMIT_PER_MINUTE: "30",
    },
  });

  let publicLimited = false;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const response = await fetch(`${fixture.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "missing@example.test",
        password: "not the right password",
      }),
    });
    if (response.status === 429) {
      publicLimited = true;
      assert.ok(Number(response.headers.get("ratelimit-reset")) > 0);
      break;
    }
  }
  assert.equal(publicLimited, true);

  let ownerALimited = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await fetch(`${fixture.baseUrl}/api/workspaces`, {
      headers: sessionHeaders(fixture),
    });
    if (response.status === 429) {
      ownerALimited = true;
      break;
    }
  }
  assert.equal(ownerALimited, true);

  const ownerB = await fetch(`${fixture.baseUrl}/api/workspaces`, {
    headers: fixture.ownerB.headers,
  });
  assert.equal(ownerB.status, 200);
});

test("workspace snapshots support revision checks, conflicts, and deletion", async (t) => {
  const fixture = await createFixture(t);
  const headers = workspaceHeaders(fixture, workspaceA);

  const initialResponse = await fetch(`${fixture.baseUrl}/api/workspace`, {
    headers,
  });
  const initial = await initialResponse.json();
  assert.equal(initialResponse.status, 200);
  assert.equal(initial.revision, 1);
  assert.equal(initial.state.conversations[0].title, "Initial task");

  const updateResponse = await fetch(`${fixture.baseUrl}/api/workspace`, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      state: workspaceState("Updated task"),
      revision: initial.revision,
    }),
  });
  const updated = await updateResponse.json();
  assert.equal(updateResponse.status, 200);
  assert.equal(updated.revision, 2);
  assert.equal(updated.state.conversations[0].title, "Updated task");

  const conflictResponse = await fetch(`${fixture.baseUrl}/api/workspace`, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      state: workspaceState("Stale write"),
      revision: initial.revision,
    }),
  });
  const conflict = await conflictResponse.json();
  assert.equal(conflictResponse.status, 409);
  assert.equal(conflict.error.details.revision, 2);

  const isolated = await fetch(`${fixture.baseUrl}/api/workspace`, {
    headers: workspaceHeadersForClient(fixture.ownerA, workspaceB),
  });
  assert.equal(isolated.status, 404);

  const invalid = await fetch(`${fixture.baseUrl}/api/workspace`, {
    headers: workspaceHeaders(fixture, "bad"),
  });
  assert.equal(invalid.status, 400);

  const deleteResponse = await fetch(`${fixture.baseUrl}/api/workspace`, {
    method: "DELETE",
    headers,
  });
  assert.equal(deleteResponse.status, 200);
  assert.deepEqual(await deleteResponse.json(), { deleted: true });
});

test("workspace mutations persist audit and usage records", async (t) => {
  const fixture = await createFixture(t);

  const audit = await jsonRequest(
    fixture,
    "/api/audit-events?limit=25",
    workspaceA,
  );
  assert.equal(audit.response.status, 200);
  assert.ok(
    audit.body.events.some(
      (event) =>
        event.action === "workspace.created" && event.resourceId === workspaceA,
    ),
  );

  fixture.api.workspaceStore.recordUsageEvent({
    workspaceId: workspaceA,
    userId: fixture.ownerA.user.id,
    provider: "test-provider",
    model: "test-model",
    inputTokens: 12,
    outputTokens: 7,
    totalTokens: 19,
    estimatedCostMicros: 42,
  });

  const usage = await jsonRequest(fixture, "/api/usage?limit=25", workspaceA);
  assert.equal(usage.response.status, 200);
  assert.equal(usage.body.events.length, 1);
  assert.equal(usage.body.events[0].totalTokens, 19);
  assert.equal(usage.body.summary.totalTokens, 19);
});
