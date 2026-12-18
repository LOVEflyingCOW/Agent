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

test("knowledge ingestion replaces chunks, searches, deletes, and stays workspace-scoped", async (t) => {
  const fixture = await createFixture(t);

  const first = await jsonRequest(fixture, "/api/knowledge", workspaceA, {
    method: "POST",
    body: {
      itemId: "research-1",
      name: "Activation synthesis",
      content:
        "Activation funnel analysis, self-service signup, and import failure recovery notes.",
    },
  });
  assert.equal(first.response.status, 201);
  assert.equal(first.body.chunks, 1);
  assert.equal(first.body.retrieval.provider, "local-feature-hash");
  assert.equal(first.body.retrieval.hybrid, true);

  const distractor = await jsonRequest(fixture, "/api/knowledge", workspaceA, {
    method: "POST",
    body: {
      itemId: "billing-1",
      name: "Billing operations",
      content: "Invoice payment tax receipt and accounts receivable.",
    },
  });
  assert.equal(distractor.response.status, 201);

  const firstSearch = await jsonRequest(
    fixture,
    "/api/knowledge/search?q=activation%20funnel",
    workspaceA,
  );
  assert.equal(firstSearch.response.status, 200);
  assert.equal(firstSearch.body.results[0].itemId, "research-1");
  assert.equal(firstSearch.body.retrieval.fallback, false);
  assert.ok(firstSearch.body.results[0].lexicalScore > 0);
  assert.ok(firstSearch.body.results[0].semanticScore > 0);

  const semanticSearch = await jsonRequest(
    fixture,
    "/api/knowledge/search?q=registration",
    workspaceA,
  );
  assert.equal(semanticSearch.body.results[0].itemId, "research-1");
  assert.equal(semanticSearch.body.results[0].lexicalScore, 0);
  assert.ok(semanticSearch.body.results[0].semanticScore > 0);
  assert.ok(
    semanticSearch.body.results.every(
      (result) => result.itemId !== "billing-1",
    ),
    "an unrelated billing document must not match a registration query",
  );

  const otherWorkspace = await jsonRequest(
    fixture,
    "/api/knowledge/search?q=activation",
    workspaceB,
  );
  assert.deepEqual(otherWorkspace.body.results, []);

  const replacement = await jsonRequest(fixture, "/api/knowledge", workspaceA, {
    method: "POST",
    body: {
      itemId: "research-1",
      name: "Retention synthesis",
      content: "Retention guardrails and week-one cohort analysis.",
    },
  });
  assert.equal(replacement.response.status, 201);

  const staleSearch = await jsonRequest(
    fixture,
    "/api/knowledge/search?q=funnel",
    workspaceA,
  );
  assert.deepEqual(staleSearch.body.results, []);

  const newSearch = await jsonRequest(
    fixture,
    "/api/knowledge/search?q=retention",
    workspaceA,
  );
  assert.equal(newSearch.body.results[0].itemId, "research-1");

  const deleted = await jsonRequest(
    fixture,
    "/api/knowledge/research-1",
    workspaceA,
    { method: "DELETE" },
  );
  assert.deepEqual(deleted.body, { deleted: true });

  const afterDelete = await jsonRequest(
    fixture,
    "/api/knowledge/search?q=retention",
    workspaceA,
  );
  assert.deepEqual(afterDelete.body.results, []);
});

test("workflow runs stream events and persist their completed history", async (t) => {
  const fixture = await createFixture(t);
  const response = await fetch(
    `${fixture.baseUrl}/api/workflows/release-review/run`,
    {
      method: "POST",
      headers: {
        ...workspaceHeaders(fixture, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        trigger: "manual test",
        workflow: {
          name: "Release readiness",
          trigger: "manual test",
          steps: ["Inspect release diff", "Run focused checks"],
        },
      }),
    },
  );

  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  assert.ok(events.some((event) => event.event === "step"));
  assert.ok(events.some((event) => event.event === "result"));
  assert.equal(events.at(-1)?.event, "done");

  const history = await jsonRequest(
    fixture,
    "/api/workflows/release-review/runs",
    workspaceA,
  );
  assert.equal(history.response.status, 200);
  assert.equal(history.body.runs.length, 1);
  assert.equal(history.body.runs[0].status, "completed");
  assert.deepEqual(
    history.body.runs[0].steps.map((step) => step.status),
    ["done", "done"],
  );
  assert.equal(typeof history.body.runs[0].agentRunId, "string");

  const aggregateHistory = await jsonRequest(
    fixture,
    "/api/workflow-runs?limit=25",
    workspaceA,
  );
  assert.equal(aggregateHistory.response.status, 200);
  assert.equal(aggregateHistory.body.runs.length, 1);
  assert.equal(
    aggregateHistory.body.runs[0].agentRunId,
    history.body.runs[0].agentRunId,
  );

  const linkedAgentRun = await jsonRequest(
    fixture,
    `/api/agent-runs/${history.body.runs[0].agentRunId}`,
    workspaceA,
  );
  assert.equal(linkedAgentRun.response.status, 200);
  assert.equal(linkedAgentRun.body.status, "completed");

  const isolatedHistory = await jsonRequest(
    fixture,
    "/api/workflows/release-review/runs",
    workspaceB,
  );
  assert.deepEqual(isolatedHistory.body.runs, []);
  const isolatedAggregate = await jsonRequest(
    fixture,
    "/api/workflow-runs",
    workspaceB,
  );
  assert.deepEqual(isolatedAggregate.body.runs, []);

  const missingWorkspace = await fetch(
    `${fixture.baseUrl}/api/workflows/release-review/run`,
    {
      method: "POST",
      headers: {
        ...sessionHeaders(fixture),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        workflow: { name: "No workspace", steps: ["Should fail"] },
      }),
    },
  );
  assert.equal(missingWorkspace.status, 400);
});

test("repository tools contain paths, hide protected files, and support search", async (t) => {
  const fixture = await createFixture(t);

  const tree = await jsonRequest(fixture, "/api/repository/tree", workspaceA);
  assert.equal(tree.response.status, 200);
  assert.ok(tree.body.files.some((file) => file.path === "src/example.ts"));
  assert.ok(!tree.body.files.some((file) => file.path === "package-lock.json"));

  const read = await jsonRequest(
    fixture,
    "/api/repository/file?path=src%2Fexample.ts",
    workspaceA,
  );
  assert.equal(read.response.status, 200);
  assert.match(read.body.content, /version = 1/);

  const search = await jsonRequest(
    fixture,
    "/api/repository/search?q=version",
    workspaceA,
  );
  assert.equal(search.response.status, 200);
  assert.ok(
    search.body.results.some((result) => result.path === "src/example.ts"),
  );

  for (const unsafePath of [
    "../secret.txt",
    "C:\\temp\\secret.txt",
    "node_modules\\pkg\\index.js",
    ".env",
  ]) {
    const response = await fetch(
      `${fixture.baseUrl}/api/repository/file?path=${encodeURIComponent(unsafePath)}`,
      { headers: workspaceHeaders(fixture, workspaceA) },
    );
    assert.ok(
      response.status === 400 || response.status === 403,
      `Expected ${unsafePath} to be rejected, received ${response.status}`,
    );
  }
});

test("repository tree cache reuses directory reads and coalesces rebuilds", async (t) => {
  const fixture = await createFixture(t);
  const repository = fixture.api.repositoryManager.getForWorkspace(workspaceA);
  assert.ok(repository);

  await repository.listTree();
  const initial = repository.getTreeCacheStats();
  await repository.listTree();
  const cached = repository.getTreeCacheStats();
  assert.equal(cached.directoryReads, initial.directoryReads);
  assert.ok(cached.cacheHits > initial.cacheHits);

  const nestedDirectory = path.join(repository.root, "src", "nested");
  mkdirSync(nestedDirectory, { recursive: true });
  const nestedFile = path.join(nestedDirectory, "cached.ts");
  writeFileSync(nestedFile, "export const cached = true;\n", "utf8");
  const afterAdd = await repository.listTree();
  assert.ok(
    afterAdd.files.some((file) => file.path === "src/nested/cached.ts"),
  );

  const renamedFile = path.join(nestedDirectory, "renamed.ts");
  renameSync(nestedFile, renamedFile);
  const afterRename = await repository.listTree();
  assert.ok(
    afterRename.files.some((file) => file.path === "src/nested/renamed.ts"),
  );
  assert.ok(
    !afterRename.files.some((file) => file.path === "src/nested/cached.ts"),
  );

  rmSync(renamedFile);
  const afterRemove = await repository.listTree();
  assert.ok(
    !afterRemove.files.some((file) => file.path === "src/nested/renamed.ts"),
  );

  repository.invalidateTreeCache();
  const beforeConcurrentRebuild = repository.getTreeCacheStats();
  await Promise.all([
    repository.listTree(),
    repository.listTree(),
    repository.listTree(),
  ]);
  const afterConcurrentRebuild = repository.getTreeCacheStats();
  assert.equal(
    afterConcurrentRebuild.rebuilds - beforeConcurrentRebuild.rebuilds,
    1,
  );
});

test("repository tree excludes directory links without traversing them", async (t) => {
  const fixture = await createFixture(t);
  const repository = fixture.api.repositoryManager.getForWorkspace(workspaceA);
  assert.ok(repository);
  const outsideDirectory = path.join(fixture.rootDirectory, "outside-tree");
  mkdirSync(outsideDirectory, { recursive: true });
  writeFileSync(
    path.join(outsideDirectory, "outside.txt"),
    "must not be indexed\n",
    "utf8",
  );
  try {
    symlinkSync(
      outsideDirectory,
      path.join(repository.root, "linked-outside"),
      "junction",
    );
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      t.skip("Directory links are not permitted in this Windows environment.");
      return;
    }
    throw error;
  }

  const tree = await repository.listTree();
  assert.ok(
    !tree.files.some((file) => file.path.startsWith("linked-outside/")),
  );
  assert.ok(!tree.directories.includes("linked-outside"));
});

test("repository proposals require approval and reject stale or cross-workspace applies", async (t) => {
  const fixture = await createFixture(t);

  const proposal = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [
          {
            path: "src/example.ts",
            content: "export const version = 2;\n",
          },
        ],
      },
    },
  );
  assert.equal(proposal.response.status, 201);
  assert.equal(proposal.body.files[0].additions, 1);
  assert.equal(proposal.body.files[0].deletions, 1);

  const unapproved = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}/apply`,
    workspaceA,
    { method: "POST", body: { approved: false } },
  );
  assert.equal(unapproved.response.status, 403);

  const crossWorkspace = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}/apply`,
    workspaceB,
    { method: "POST", body: { approved: true } },
  );
  assert.equal(crossWorkspace.response.status, 404);

  const applied = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}/apply`,
    workspaceA,
    { method: "POST", body: { approved: true } },
  );
  assert.equal(applied.response.status, 200);
  assert.match(readFileSync(fixture.exampleFile, "utf8"), /version = 2/);

  const staleProposal = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [
          {
            path: "src/example.ts",
            content: "export const version = 3;\n",
          },
        ],
      },
    },
  );
  writeFileSync(fixture.exampleFile, "export const version = 4;\n", "utf8");

  const staleApply = await jsonRequest(
    fixture,
    `/api/repository/proposals/${staleProposal.body.id}/apply`,
    workspaceA,
    { method: "POST", body: { approved: true } },
  );
  assert.equal(staleApply.response.status, 409);

  const protectedProposal = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [{ path: "package-lock.json", content: "{}\n" }],
      },
    },
  );
  assert.equal(protectedProposal.response.status, 403);
});

test("repository proposals survive an API restart with their workspace boundary", async (t) => {
  const fixture = await createFixture(t);
  const proposal = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [
          {
            path: "src/example.ts",
            content: "export const version = 7;\n",
          },
        ],
      },
    },
  );
  assert.equal(proposal.response.status, 201);

  await fixture.restart();

  const restored = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}`,
    workspaceA,
  );
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.id, proposal.body.id);
  assert.equal(restored.body.files[0].content, "export const version = 7;\n");

  const isolated = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}`,
    workspaceB,
  );
  assert.equal(isolated.response.status, 404);

  const applied = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}/apply`,
    workspaceA,
    { method: "POST", body: { approved: true } },
  );
  assert.equal(applied.response.status, 200);
  assert.match(readFileSync(fixture.exampleFile, "utf8"), /version = 7/);
});

test("repository proposal history exposes summaries and quota to viewers", async (t) => {
  const fixture = await createFixture(t);
  const first = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [
          {
            path: "src/example.ts",
            content: "export const version = 2;\n",
          },
        ],
      },
    },
  );
  assert.equal(first.response.status, 201);

  const second = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [
          {
            path: "src/example.ts",
            content: "export const version = 3;\n",
          },
          {
            path: "src/added.ts",
            content: "export const added = true;\n",
          },
        ],
      },
    },
  );
  assert.equal(second.response.status, 201);

  const quota = await jsonRequest(fixture, "/api/repository/quota", workspaceA);
  assert.equal(quota.response.status, 200);
  assert.equal(typeof quota.body.remainingFiles, "number");
  assert.equal(typeof quota.body.remainingBytes, "number");
  assert.equal(
    quota.body.remainingFiles,
    Math.max(0, quota.body.maxFiles - quota.body.fileCount),
  );
  assert.equal(
    quota.body.remainingBytes,
    Math.max(0, quota.body.maxBytes - quota.body.totalBytes),
  );

  const viewerList = await fetch(
    `${fixture.baseUrl}/api/repository/proposals`,
    {
      headers: fixture.viewerHeaders,
    },
  );
  assert.equal(viewerList.status, 200);
  const viewerListBody = await viewerList.json();
  const firstSummary = viewerListBody.proposals.find(
    (proposal) => proposal.id === first.body.id,
  );
  const secondSummary = viewerListBody.proposals.find(
    (proposal) => proposal.id === second.body.id,
  );
  assert.equal(firstSummary.fileCount, 1);
  assert.deepEqual(
    firstSummary.files.map((file) => file.path),
    ["src/example.ts"],
  );
  assert.equal(secondSummary.fileCount, 2);
  assert.deepEqual(
    secondSummary.files.map((file) => file.path),
    ["src/example.ts", "src/added.ts"],
  );

  const viewerQuota = await fetch(`${fixture.baseUrl}/api/repository/quota`, {
    headers: fixture.viewerHeaders,
  });
  assert.equal(viewerQuota.status, 200);
  const viewerQuotaBody = await viewerQuota.json();
  assert.equal(viewerQuotaBody.remainingFiles, quota.body.remainingFiles);
  assert.equal(viewerQuotaBody.remainingBytes, quota.body.remainingBytes);

  const viewerApply = await fetch(
    `${fixture.baseUrl}/api/repository/proposals/${first.body.id}/apply`,
    {
      method: "POST",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ approved: true }),
    },
  );
  assert.equal(viewerApply.status, 403);

  const viewerReject = await fetch(
    `${fixture.baseUrl}/api/repository/proposals/${first.body.id}/reject`,
    {
      method: "POST",
      headers: fixture.viewerHeaders,
    },
  );
  assert.equal(viewerReject.status, 403);
});

test("repository proposal rejection is persisted and audited", async (t) => {
  const fixture = await createFixture(t);
  const proposal = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [
          {
            path: "src/example.ts",
            content: "export const version = 5;\n",
          },
        ],
      },
    },
  );
  assert.equal(proposal.response.status, 201);

  const rejected = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}/reject`,
    workspaceA,
    { method: "POST" },
  );
  assert.equal(rejected.response.status, 200);
  assert.equal(rejected.body.id, proposal.body.id);
  assert.equal(rejected.body.status, "rejected");

  const applied = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}/apply`,
    workspaceA,
    { method: "POST", body: { approved: true } },
  );
  assert.equal(applied.response.status, 409);
  assert.match(readFileSync(fixture.exampleFile, "utf8"), /version = 1/);

  const restored = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}`,
    workspaceA,
  );
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.status, "rejected");

  const audit = await jsonRequest(
    fixture,
    "/api/audit-events?limit=100",
    workspaceA,
  );
  assert.equal(audit.response.status, 200);
  const rejectionEvents = audit.body.events.filter(
    (event) =>
      event.action === "repository.proposal_rejected" &&
      event.resourceId === proposal.body.id,
  );
  assert.equal(rejectionEvents.length, 1);
  assert.equal(rejectionEvents[0].actorUserId, fixture.ownerA.user.id);
  assert.equal(rejectionEvents[0].metadata.fileCount, 1);
});

test("successful proposal apply records an approval audit", async (t) => {
  const fixture = await createFixture(t);
  const proposal = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [
          {
            path: "src/example.ts",
            content: "export const version = 6;\n",
          },
        ],
      },
    },
  );
  assert.equal(proposal.response.status, 201);

  const applied = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}/apply`,
    workspaceA,
    { method: "POST", body: { approved: true } },
  );
  assert.equal(applied.response.status, 200);
  assert.match(readFileSync(fixture.exampleFile, "utf8"), /version = 6/);

  const restored = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}`,
    workspaceA,
  );
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.status, "applied");
  assert.equal(restored.body.approvedBy, fixture.ownerA.user.id);
  assert.ok(restored.body.appliedAt);

  const audit = await jsonRequest(
    fixture,
    "/api/audit-events?limit=100",
    workspaceA,
  );
  assert.equal(audit.response.status, 200);
  const applyEvents = audit.body.events.filter(
    (event) =>
      event.action === "repository.proposal_applied" &&
      event.resourceId === proposal.body.id,
  );
  assert.equal(applyEvents.length, 1);
  assert.equal(applyEvents[0].actorUserId, fixture.ownerA.user.id);
  assert.equal(applyEvents[0].metadata.fileCount, 1);
});

test("expired repository proposals transition once and are no longer readable", async (t) => {
  const fixture = await createFixture(t);
  const proposal = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
    {
      method: "POST",
      body: {
        files: [
          {
            path: "src/example.ts",
            content: "export const version = 8;\n",
          },
        ],
      },
    },
  );
  assert.equal(proposal.response.status, 201);

  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  fixture.api.workspaceStore.db
    .prepare("UPDATE repository_proposals SET expires_at = ? WHERE id = ?")
    .run(expiredAt, proposal.body.id);

  const expiredRead = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}`,
    workspaceA,
  );
  assert.equal(expiredRead.response.status, 410);

  const expiredApply = await jsonRequest(
    fixture,
    `/api/repository/proposals/${proposal.body.id}/apply`,
    workspaceA,
    { method: "POST", body: { approved: true } },
  );
  assert.equal(expiredApply.response.status, 410);

  const listed = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
  );
  assert.equal(listed.response.status, 200);
  const summary = listed.body.proposals.find(
    (candidate) => candidate.id === proposal.body.id,
  );
  assert.equal(summary.status, "expired");
  assert.equal(summary.fileCount, 1);
  assert.deepEqual(
    summary.files.map((file) => file.path),
    ["src/example.ts"],
  );

  const audit = await jsonRequest(
    fixture,
    "/api/audit-events?limit=100",
    workspaceA,
  );
  assert.equal(audit.response.status, 200);
  const expirationEvents = audit.body.events.filter(
    (event) =>
      event.action === "repository.proposal_expired" &&
      event.resourceId === proposal.body.id,
  );
  assert.equal(expirationEvents.length, 1);
  assert.equal(expirationEvents[0].metadata.expiresAt, expiredAt);
  assert.match(readFileSync(fixture.exampleFile, "utf8"), /version = 1/);
});

test("chat requires a workspace identity and streams retrieved knowledge", async (t) => {
  const fixture = await createFixture(t);
  const payload = {
    message: "Build a TypeScript component from the activation research.",
    attachments: [],
    history: [],
    knowledge: [
      {
        itemId: "research-1",
        name: "Activation research synthesis",
        chunkIndex: 0,
        score: 3,
        snippet: "Replace the checklist with a guided first-value path.",
        indexedAt: new Date().toISOString(),
      },
    ],
    options: { agentMode: "team", contextMode: "knowledge" },
    settings: {
      memory: true,
      citations: true,
      requireApproval: true,
      allowNetwork: false,
    },
  };

  const missingWorkspace = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...sessionHeaders(fixture),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  assert.equal(missingWorkspace.status, 400);

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200);

  const events = parseSse(await response.text());
  assert.equal(
    events.find((event) => event.event === "meta")?.data.mode,
    "demo",
  );
  assert.ok(events.some((event) => event.event === "artifact"));
  assert.ok(events.some((event) => event.event === "done"));

  const answer = events
    .filter((event) => event.event === "token")
    .map((event) => event.data.text)
    .join("");
  assert.match(answer, /Activation research synthesis/);
});

test("live chat applies a provider deadline and returns a correlated error", async (t) => {
  let providerSignal;
  const fetchImpl = (_url, options) =>
    new Promise((_resolve, reject) => {
      providerSignal = options.signal;
      options.signal.addEventListener(
        "abort",
        () => {
          const error = new Error("Provider call aborted.");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  const fixture = await createFixture(t, {
    env: {
      OPENAI_API_KEY: "test-key",
      TANDEM_MODEL_TIMEOUT_MS: "25",
    },
    apiOptions: { fetchImpl },
  });
  const requestId = "timeout-request-1234";
  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
      "x-request-id": requestId,
    },
    body: JSON.stringify({
      message: "Generate a release plan.",
      attachments: [],
      history: [],
      options: { agentMode: "solo", contextMode: "workspace" },
      settings: { memory: false, citations: false, allowNetwork: false },
    }),
  });

  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const errorEvent = events.find((event) => event.event === "error");
  assert.ok(errorEvent);
  assert.match(errorEvent.data.message, /did not respond within 25 ms/);
  assert.equal(errorEvent.data.requestId, requestId);
  assert.equal(providerSignal.aborted, true);
  assert.equal(
    events.find((event) => event.event === "meta")?.data.requestId,
    requestId,
  );
});

test("Ollama tool-shaped JSON executes a repository tool and persists its trace", async (t) => {
  let completionRound = 0;
  const completions = [
    completionResponse(
      {
        role: "assistant",
        content: '{"name":"repository_tree","arguments":{}}',
      },
      "tool_calls",
    ),
    completionResponse({
      role: "assistant",
      content: "Repository inspected successfully.",
    }),
  ];
  const fetchImpl = async () =>
    completions[Math.min(completionRound++, completions.length - 1)];
  const fixture = await createFixture(t, {
    env: {
      TANDEM_MODEL_PROVIDER: "ollama",
      TANDEM_MODEL: "qwen2.5-coder:3b",
      TANDEM_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
    },
    apiOptions: { fetchImpl },
  });

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: "Inspect this repository before answering.",
      attachments: [],
      history: [],
      options: { agentMode: "solo", contextMode: "workspace" },
      settings: {
        memory: false,
        citations: false,
        requireApproval: true,
        allowNetwork: false,
      },
    }),
  });

  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const toolStart = events.find((event) => event.event === "tool_start")?.data;
  const toolEnd = events.find((event) => event.event === "tool_end")?.data;
  const done = events.find((event) => event.event === "done")?.data;
  assert.equal(meta?.provider, "ollama");
  assert.equal(toolStart?.name, "repository_tree");
  assert.equal(toolEnd?.status, "completed");
  assert.equal(done?.toolCallCount, 1);
  assert.equal(typeof meta?.runId, "string");
  assert.equal(completionRound, 2);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  assert.equal(persisted.response.status, 200);
  assert.equal(persisted.body.status, "completed");
  assert.equal(persisted.body.toolCallCount, 1);
  assert.equal(persisted.body.traces.length, 1);
  assert.equal(persisted.body.traces[0].name, "repository_tree");
  assert.equal(persisted.body.traces[0].status, "completed");
});

test("team runs four process-isolated specialists and persists their handoffs", async (t) => {
  let coderInput = "";
  const requestedModels = new Map();
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    requestedModels.set(role, body.model);
    if (role === "researcher") {
      if (!hasToolResult(body)) {
        return completionResponse(
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "research-tree-call",
                type: "function",
                function: {
                  name: "repository_tree",
                  arguments: "{}",
                },
              },
            ],
          },
          "tool_calls",
        );
      }
      return completionResponse({
        role: "assistant",
        content:
          "Researcher evidence: src/example.ts is the implementation file to inspect.",
      });
    }
    if (role === "coder") {
      coderInput = JSON.stringify(body.messages);
      return completionResponse({
        role: "assistant",
        content:
          "Coder report: no file change is required for this integration run.",
      });
    }
    if (role === "reviewer") {
      return completionResponse({
        role: "assistant",
        content:
          "Reviewer report: the implementation is reviewable and has no blocking issue.",
      });
    }
    if (role === "synthesizer") {
      return completionResponse({
        role: "assistant",
        content:
          "Final synthesis: research completed, implementation reviewed, and no proposal was applied.",
      });
    }
    throw new Error(`Unexpected specialist role in provider request: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      TANDEM_RESEARCHER_MODEL: "research-model",
      TANDEM_CODER_MODEL: "coding-model",
      TANDEM_REVIEWER_MODEL: "review-model",
      TANDEM_SYNTHESIZER_MODEL: "synthesis-model",
    },
    apiOptions: { fetchImpl },
  });

  const response = await teamChat(fixture);
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const done = events.find((event) => event.event === "done")?.data;
  const meta = events.find((event) => event.event === "meta")?.data;
  assert.equal(done?.status, "completed");
  assert.equal(done?.specialistCount, 4);
  assert.equal(meta?.orchestration, "process-isolated-dag");
  assert.deepEqual(meta?.specialistModels, {
    researcher: "research-model",
    coder: "coding-model",
    reviewer: "review-model",
    synthesizer: "synthesis-model",
  });

  const workingAgents = events
    .filter(
      (event) =>
        event.event === "agent" &&
        event.data.status === "working" &&
        Number.isInteger(event.data.pid),
    )
    .map((event) => event.data);
  assert.equal(workingAgents.length, 4);
  assert.equal(new Set(workingAgents.map((agent) => agent.pid)).size, 4);
  for (const agent of workingAgents) {
    assert.ok(agent.executionId);
    assert.ok(agent.pid > 0);
  }
  assert.match(coderInput, /Researcher evidence/);

  const handoffEvents = events.filter((event) => event.event === "handoff");
  assert.deepEqual(
    handoffEvents.map((event) => [
      event.data.producerRole,
      event.data.consumerRole,
    ]),
    [
      ["researcher", "coder"],
      ["coder", "reviewer"],
      ["reviewer", "synthesizer"],
    ],
  );

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  assert.equal(persisted.response.status, 200);
  assert.equal(persisted.body.status, "completed");
  assert.deepEqual(
    persisted.body.specialistExecutions.map((execution) => execution.role),
    ["researcher", "coder", "reviewer", "synthesizer"],
  );
  assert.deepEqual(
    persisted.body.specialistExecutions.map((execution) => execution.status),
    ["completed", "completed", "completed", "completed"],
  );
  assert.equal(
    new Set(
      persisted.body.specialistExecutions.map((execution) => execution.pid),
    ).size,
    4,
  );
  assert.equal(persisted.body.handoffs.length, 3);
  assert.deepEqual(
    persisted.body.specialistExecutions.map((execution) => execution.model),
    ["research-model", "coding-model", "review-model", "synthesis-model"],
  );
  assert.deepEqual(Object.fromEntries(requestedModels), {
    researcher: "research-model",
    coder: "coding-model",
    reviewer: "review-model",
    synthesizer: "synthesis-model",
  });
  assert.match(
    persisted.body.handoffs[0].payload.output,
    /Researcher evidence/,
  );
  assert.match(
    persisted.body.specialistExecutions[1].input,
    /Researcher evidence/,
  );
});

test("DAG chat streams ordered workflow events and persists the graph", async (t) => {
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role === "researcher") {
      return completionResponse({
        role: "assistant",
        content: "DAG research found src/example.ts.",
      });
    }
    if (role === "synthesizer") {
      return delayedSseResponse(
        [
          sseData({ choices: [{ delta: { content: "DAG final " } }] }),
          sseData({ choices: [{ delta: { content: "answer." } }] }),
          sseData({
            choices: [{ delta: {}, finish_reason: "stop" }],
          }),
          "data: [DONE]\n\n",
        ],
        10,
      );
    }
    throw new Error(`Unexpected DAG role in provider request: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });

  const taskGraph = dagTaskGraph();
  const response = await dagChat(fixture, taskGraph);
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const plan = events.find((event) => event.event === "plan")?.data;
  const done = events.find((event) => event.event === "done")?.data;
  const workflowEvents = events
    .filter((event) => event.event === "workflow_event")
    .map((event) => event.data);

  assert.equal(meta?.orchestration, "durable-parallel-dag");
  assert.equal(meta?.topology, "dynamic");
  assert.equal(meta?.taskCount, 2);
  assert.equal(meta?.resumed, false);
  assert.deepEqual(
    plan?.tasks.map((task) => ({
      id: task.id,
      owner: task.owner,
      dependsOn: task.dependsOn,
    })),
    [
      { id: "research", owner: "researcher", dependsOn: [] },
      { id: "synthesize", owner: "synthesizer", dependsOn: ["research"] },
    ],
  );
  assert.ok(
    events.some(
      (event) => event.event === "agent" && event.data.id === "research",
    ),
  );
  assert.ok(
    events.some(
      (event) => event.event === "agent" && event.data.id === "synthesize",
    ),
  );
  assert.ok(
    events.some(
      (event) =>
        event.event === "task" &&
        event.data.key === "synthesize" &&
        event.data.status === "completed",
    ),
  );
  assert.equal(
    events
      .filter((event) => event.event === "token")
      .map((event) => event.data.text)
      .join(""),
    "DAG final answer.",
  );
  assert.equal(done?.status, "completed");
  assert.equal(done?.workflowId, meta.workflowId);
  assert.equal(done?.runId, meta.runId);
  assert.ok(workflowEvents.length >= 4);
  for (let index = 1; index < workflowEvents.length; index += 1) {
    assert.ok(
      workflowEvents[index].sequence > workflowEvents[index - 1].sequence,
      `workflow event ${index} must have a strictly increasing sequence`,
    );
  }
  assert.equal(workflowEvents.at(-1).sequence, done.eventSequence);
  assert.ok(workflowEvents.some((event) => event.type === "task.started"));
  assert.ok(workflowEvents.some((event) => event.type === "task.completed"));
  assert.ok(
    workflowEvents.some((event) => event.type === "workflow.completed"),
  );

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(persisted.response.status, 200);
  assert.equal(persisted.body.agentRunId, meta.runId);
  assert.equal(persisted.body.status, "completed");
  assert.equal(persisted.body.graph.key, taskGraph.key);
  assert.deepEqual(
    persisted.body.tasks.map((task) => ({
      key: task.key,
      role: task.role,
      status: task.status,
      dependsOn: task.dependsOn,
      attemptCount: task.attemptCount,
    })),
    [
      {
        key: "research",
        role: "researcher",
        status: "completed",
        dependsOn: [],
        attemptCount: 1,
      },
      {
        key: "synthesize",
        role: "synthesizer",
        status: "completed",
        dependsOn: ["research"],
        attemptCount: 1,
      },
    ],
  );
  assert.deepEqual(persisted.body.progress, {
    queued: 0,
    running: 0,
    completed: 2,
    failed: 0,
    cancelled: 0,
    total: 2,
  });
  assert.match(persisted.body.tasks[1].output.text, /DAG final answer/);

  const persistedHistory = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/events?after=0&limit=200`,
    workspaceA,
  );
  assert.equal(persistedHistory.response.status, 200);
  assert.ok(
    persistedHistory.body.events.some(
      (event) => event.type === "workflow.started",
    ),
  );
  const cursor = workflowEvents[0].sequence;
  const replay = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/events?after=${cursor}&limit=100`,
    workspaceA,
  );
  assert.equal(replay.response.status, 200);
  assert.equal(replay.body.after, cursor);
  assert.ok(replay.body.events.length > 0);
  assert.ok(replay.body.events.every((event) => event.sequence > cursor));
  assert.deepEqual(
    replay.body.events.map((event) => event.sequence),
    [...replay.body.events]
      .map((event) => event.sequence)
      .sort((left, right) => left - right),
  );
});

test("DAG chat rejects invalid request-level task graphs", async (t) => {
  const fixture = await createFixture(t);
  const baseGraph = () => ({
    key: "schema-validation",
    name: "Schema validation",
    maxConcurrency: 2,
    nodes: [
      {
        key: "research",
        role: "researcher",
        title: "Research the request",
        dependsOn: [],
      },
      {
        key: "synthesize",
        role: "synthesizer",
        title: "Synthesize the result",
        dependsOn: ["research"],
      },
    ],
    edges: [{ from: "research", to: "synthesize" }],
  });
  const cases = [
    {
      name: "duplicate node identifiers",
      path: "nodes.1.key",
      mutate(graph) {
        graph.nodes[1].key = "research";
      },
    },
    {
      name: "unknown dependency",
      path: "nodes.1.dependsOn.0",
      mutate(graph) {
        graph.nodes[1].dependsOn = ["missing"];
      },
    },
    {
      name: "dependency cycle",
      path: "nodes",
      mutate(graph) {
        graph.nodes[0].dependsOn = ["synthesize"];
        graph.edges = [];
      },
    },
    {
      name: "invalid role",
      path: "nodes.0.role",
      mutate(graph) {
        graph.nodes[0].role = "administrator";
      },
    },
    {
      name: "malformed edge",
      path: "edges.0",
      mutate(graph) {
        graph.edges = [{ from: "research" }];
      },
    },
    {
      name: "node count overflow",
      path: "nodes",
      mutate(graph) {
        graph.nodes = Array.from({ length: 33 }, (_, index) => ({
          key: `node-${index}`,
          role: "researcher",
          title: `Node ${index}`,
          dependsOn: [],
        }));
        graph.edges = [];
      },
    },
    {
      name: "node input overflow",
      path: "nodes.0.input",
      mutate(graph) {
        graph.nodes[0].input = { content: "x".repeat(120_001) };
      },
    },
    {
      name: "concurrency overflow",
      path: "maxConcurrency",
      mutate(graph) {
        graph.maxConcurrency = 9;
      },
    },
    {
      name: "timeout overflow",
      path: "nodes.0.timeoutMs",
      mutate(graph) {
        graph.nodes[0].timeoutMs = 600_001;
      },
    },
    {
      name: "unknown node field",
      path: "nodes.0",
      mutate(graph) {
        graph.nodes[0].shell = "rm -rf /";
      },
    },
  ];

  for (const testCase of cases) {
    const graph = baseGraph();
    testCase.mutate(graph);
    const response = await dagChat(fixture, graph);
    const body = await response.json();
    assert.equal(
      response.status,
      400,
      `${testCase.name} must fail at the HTTP boundary`,
    );
    assert.equal(body.error.code, "invalid_request");
    assert.ok(
      body.error.details.fields.some((field) =>
        field.path.startsWith(`options.taskGraph.${testCase.path}`),
      ),
      `${testCase.name} must report a path under ${testCase.path}`,
    );
  }
});

test("DAG resume HTTP replays after a cursor and completes a failed workflow", async (t) => {
  let failSynthesizer = true;
  let synthesizerCalls = 0;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role !== "synthesizer") {
      throw new Error(`Unexpected DAG resume role: ${role}`);
    }
    synthesizerCalls += 1;
    if (failSynthesizer) {
      throw new Error("Synthetic provider failure before resume.");
    }
    return delayedSseResponse(
      [
        sseData({ choices: [{ delta: { content: "Recovered " } }] }),
        sseData({ choices: [{ delta: { content: "answer." } }] }),
        sseData({
          choices: [{ delta: {}, finish_reason: "stop" }],
        }),
        "data: [DONE]\n\n",
      ],
      0,
    );
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const taskGraph = {
    key: "resume-http",
    name: "Resume HTTP coverage",
    maxConcurrency: 1,
    nodes: [
      {
        key: "synthesize",
        role: "synthesizer",
        title: "Synthesize the recovered result",
        dependsOn: [],
        maxAttempts: 1,
      },
    ],
    edges: [],
  };

  const firstResponse = await dagChat(fixture, taskGraph);
  assert.equal(firstResponse.status, 200);
  const firstEvents = parseSse(await firstResponse.text());
  const firstDone = firstEvents.find((event) => event.event === "done")?.data;
  const meta = firstEvents.find((event) => event.event === "meta")?.data;
  const failedAgent = firstEvents.find(
    (event) => event.event === "agent" && event.data.status === "failed",
  )?.data;
  assert.equal(firstDone?.status, "failed");
  assert.match(firstDone?.error, /required tasks failed/);
  assert.match(failedAgent?.error, /Synthetic provider failure/);
  assert.equal(synthesizerCalls, 1);

  const failed = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(failed.response.status, 200);
  assert.equal(failed.body.status, "failed");
  assert.equal(failed.body.tasks[0].status, "failed");
  assert.match(failed.body.tasks[0].error, /Synthetic provider failure/);
  const failedEvents = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/events?limit=200`,
    workspaceA,
  );
  const originalSequence = failedEvents.body.events.at(-1).sequence;

  const wrongRun = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/resume`,
    workspaceA,
    {
      method: "POST",
      body: {
        agentRunId: "00000000-0000-4000-8000-000000000000",
        after: 0,
      },
    },
  );
  assert.equal(wrongRun.response.status, 409);
  assert.equal(wrongRun.body.error.code, "conflict");
  const unchanged = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  const unchangedEvents = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/events?limit=200`,
    workspaceA,
  );
  assert.equal(unchanged.body.status, "failed");
  assert.equal(unchanged.body.tasks[0].status, "failed");
  assert.equal(unchangedEvents.body.events.at(-1).sequence, originalSequence);

  failSynthesizer = false;
  const replayCursor = failedEvents.body.events[0].sequence;
  const resumedResponse = await fetch(
    `${fixture.baseUrl}/api/agent-workflows/${meta.workflowId}/resume`,
    {
      method: "POST",
      headers: {
        ...workspaceHeaders(fixture, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentRunId: meta.runId,
        after: replayCursor,
      }),
    },
  );
  assert.equal(resumedResponse.status, 200);
  const resumedEvents = parseSse(await resumedResponse.text());
  const resumedMeta = resumedEvents.find(
    (event) => event.event === "meta",
  )?.data;
  const resumedDone = resumedEvents.find(
    (event) => event.event === "done",
  )?.data;
  const replayed = resumedEvents
    .filter((event) => event.event === "workflow_event")
    .map((event) => event.data);
  assert.equal(resumedMeta?.resumed, true);
  assert.equal(resumedDone?.status, "completed");
  assert.equal(synthesizerCalls, 2);
  assert.ok(replayed.length > 0);
  assert.ok(replayed.every((event) => event.sequence > replayCursor));
  assert.ok(replayed.some((event) => event.type === "workflow.resumed"));
  assert.ok(replayed.some((event) => event.type === "workflow.completed"));
  assert.equal(
    resumedEvents
      .filter((event) => event.event === "token")
      .map((event) => event.data.text)
      .join(""),
    "Recovered answer.",
  );

  const completed = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(completed.body.status, "completed");
  assert.equal(completed.body.tasks[0].status, "completed");
  assert.equal(completed.body.tasks[0].attemptCount, 2);
});

test("DAG resume HTTP rejects live leases, demo mode, and viewers", async (t) => {
  const liveFixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: {
      fetchImpl: async () => {
        throw new Error("Provider must not run for guarded resume requests.");
      },
    },
  });
  const leased = liveFixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "leased-resume",
      name: "Leased resume",
      maxConcurrency: 1,
      nodes: [
        {
          key: "leased-task",
          role: "coder",
          title: "Hold a live lease",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const claim = liveFixture.api.workspaceStore.claimReadyAgentTask(
    workspaceA,
    leased.id,
    { workerId: "resume-guard-test", leaseSeconds: 60 },
  );
  assert.ok(claim?.attempt?.leaseToken);

  const leasedResponse = await jsonRequest(
    liveFixture,
    `/api/agent-workflows/${leased.id}/resume`,
    workspaceA,
    { method: "POST", body: { after: 0 } },
  );
  assert.equal(leasedResponse.response.status, 409);
  assert.match(leasedResponse.body.error.message, /live lease/i);
  assert.equal(
    liveFixture.api.workspaceStore.getAgentWorkflow(workspaceA, leased.id)
      .status,
    "running",
  );

  const viewerResponse = await fetch(
    `${liveFixture.baseUrl}/api/agent-workflows/${leased.id}/resume`,
    {
      method: "POST",
      headers: {
        ...liveFixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ after: 0 }),
    },
  );
  assert.equal(viewerResponse.status, 403);
  assert.equal((await viewerResponse.json()).error.code, "forbidden");

  const demoFixture = await createFixture(t);
  const demoWorkflow = demoFixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "demo-resume",
      name: "Demo resume",
      maxConcurrency: 1,
      nodes: [
        {
          key: "demo-task",
          role: "researcher",
          title: "Demo task",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const demoResponse = await jsonRequest(
    demoFixture,
    `/api/agent-workflows/${demoWorkflow.id}/resume`,
    workspaceA,
    { method: "POST", body: { after: 0 } },
  );
  assert.equal(demoResponse.response.status, 503);
  assert.equal(typeof demoResponse.body.error.message, "string");
});

test("streamed synthesizer output reaches SSE before provider completion", async (t) => {
  const finalText = "Final streamed answer.";
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role === "researcher") {
      return completionResponse({
        role: "assistant",
        content: "Research complete.",
      });
    }
    if (role === "coder") {
      return completionResponse({
        role: "assistant",
        content: "Coder complete.",
      });
    }
    if (role === "reviewer") {
      return completionResponse({
        role: "assistant",
        content: "Review complete.",
      });
    }
    if (role === "synthesizer") {
      assert.equal(body.stream, true);
      return delayedSseResponse(
        [
          sseData({ choices: [{ delta: { content: "Final streamed " } }] }),
          sseData({ choices: [{ delta: { content: "answer." } }] }),
          sseData({
            choices: [{ delta: {}, finish_reason: "stop" }],
          }),
          "data: [DONE]\n\n",
        ],
        350,
      );
    }
    throw new Error(`Unexpected specialist role in provider request: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });

  const response = await teamChat(fixture);
  assert.equal(response.status, 200);
  const timeline = await readSseTimeline(response);
  const tokens = timeline.events
    .filter((event) => event.event === "token")
    .map((event) => event.data.text);
  assert.equal(tokens.join(""), finalText);
  assert.ok(timeline.firstTokenAt > 0);
  assert.ok(timeline.doneAt > 0);
  assert.ok(
    timeline.doneAt - timeline.firstTokenAt > 200,
    `Expected streaming to lead completion; token=${timeline.firstTokenAt}, done=${timeline.doneAt}`,
  );
  assert.equal(
    timeline.events.find((event) => event.event === "done")?.data.status,
    "completed",
  );
});

test("tool-free solo chat streams provider tokens before completion", async (t) => {
  let providerRequest = null;
  const fetchImpl = async (_url, options) => {
    providerRequest = JSON.parse(options.body);
    return delayedSseResponse(
      [
        sseData({ choices: [{ delta: { content: "Solo " } }] }),
        sseData({ choices: [{ delta: { content: "stream." } }] }),
        sseData({
          choices: [{ delta: {}, finish_reason: "stop" }],
        }),
        "data: [DONE]\n\n",
      ],
      350,
    );
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      conversationId: "solo-stream",
      message: "Stream a tool-free answer.",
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

  assert.equal(response.status, 200);
  const timeline = await readSseTimeline(response);
  const tokens = timeline.events
    .filter((event) => event.event === "token")
    .map((event) => event.data.text);
  assert.equal(tokens.join(""), "Solo stream.");
  assert.equal(providerRequest?.stream, true);
  assert.equal(providerRequest?.tools, undefined);
  assert.ok(
    timeline.doneAt - timeline.firstTokenAt > 200,
    `Expected provider tokens to lead completion; token=${timeline.firstTokenAt}, done=${timeline.doneAt}`,
  );
});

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

test("worker HTTP protocol replays exact terminal outcomes without duplicate events", async (t) => {
  const fixture = await createFixture(t);
  const registration = await jsonRequest(
    fixture,
    "/api/workers/register",
    workspaceA,
    {
      method: "POST",
      body: {
        name: "Idempotency worker",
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
  const token = registration.body.token;

  const completionWorkflow = fixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "http-idempotent-completion",
      name: "HTTP idempotent completion",
      maxConcurrency: 1,
      nodes: [
        {
          key: "http-complete",
          role: "coder",
          title: "Complete exactly once",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const completionClaim = await workerRequest(fixture, token, {
    route: "/tasks/claim",
    body: { workflowId: completionWorkflow.id, roles: ["coder"] },
  });
  assert.equal(completionClaim.response.status, 201);
  const completionBody = {
    workflowId: completionWorkflow.id,
    leaseToken: completionClaim.body.attempt.leaseToken,
    output: {
      summary: "same",
      details: { passed: true, files: ["a.mjs"] },
    },
  };
  const completed = await workerRequest(fixture, token, {
    route: `/attempts/${completionClaim.body.attempt.id}/complete`,
    body: completionBody,
  });
  assert.equal(completed.response.status, 200);
  assert.equal(completed.body.replayed, false);
  assert.equal(completed.body.workflow.status, "completed");

  const completionReplay = await workerRequest(fixture, token, {
    route: `/attempts/${completionClaim.body.attempt.id}/complete`,
    body: {
      workflowId: completionWorkflow.id,
      leaseToken: completionClaim.body.attempt.leaseToken,
      output: {
        details: { files: ["a.mjs"], passed: true },
        summary: "same",
      },
    },
  });
  assert.equal(completionReplay.response.status, 200);
  assert.equal(completionReplay.body.replayed, true);
  assert.deepEqual(completionReplay.body.event, completed.body.event);
  const conflictingCompletion = await workerRequest(fixture, token, {
    route: `/attempts/${completionClaim.body.attempt.id}/complete`,
    body: {
      ...completionBody,
      output: { summary: "different" },
    },
  });
  assert.equal(conflictingCompletion.response.status, 409);
  assert.equal(
    conflictingCompletion.body.error.details.code,
    "task_attempt_outcome_conflict",
  );
  const completionEvents = await workerRequest(fixture, token, {
    route: `/workflows/${completionWorkflow.id}/events`,
    method: "GET",
  });
  assert.equal(completionEvents.response.status, 200);
  assert.equal(
    completionEvents.body.events.filter(
      (event) => event.type === "task.completed",
    ).length,
    1,
  );

  const failureWorkflow = fixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "http-idempotent-failure",
      name: "HTTP idempotent failure",
      maxConcurrency: 1,
      nodes: [
        {
          key: "http-fail",
          role: "coder",
          title: "Fail exactly once",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const failureClaim = await workerRequest(fixture, token, {
    route: "/tasks/claim",
    body: { workflowId: failureWorkflow.id, roles: ["coder"] },
  });
  const failureBody = {
    workflowId: failureWorkflow.id,
    leaseToken: failureClaim.body.attempt.leaseToken,
    error: "Deterministic execution failure.",
    cancelled: false,
  };
  const failed = await workerRequest(fixture, token, {
    route: `/attempts/${failureClaim.body.attempt.id}/fail`,
    body: failureBody,
  });
  assert.equal(failed.response.status, 200);
  assert.equal(failed.body.replayed, false);
  assert.equal(failed.body.workflow.status, "failed");

  const failureReplay = await workerRequest(fixture, token, {
    route: `/attempts/${failureClaim.body.attempt.id}/fail`,
    body: failureBody,
  });
  assert.equal(failureReplay.response.status, 200);
  assert.equal(failureReplay.body.replayed, true);
  assert.deepEqual(failureReplay.body.event, failed.body.event);
  const conflictingFailure = await workerRequest(fixture, token, {
    route: `/attempts/${failureClaim.body.attempt.id}/fail`,
    body: {
      ...failureBody,
      error: "A different terminal failure.",
    },
  });
  assert.equal(conflictingFailure.response.status, 409);
  assert.equal(
    conflictingFailure.body.error.details.code,
    "task_attempt_outcome_conflict",
  );
  const failureEvents = await workerRequest(fixture, token, {
    route: `/workflows/${failureWorkflow.id}/events`,
    method: "GET",
  });
  assert.equal(
    failureEvents.body.events.filter((event) => event.type === "task.failed")
      .length,
    1,
  );
});

test("parent process denies unauthorized worker tool requests", async (t) => {
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role === "researcher") {
      return completionResponse({
        role: "assistant",
        content: "Research complete.",
      });
    }
    if (role === "coder") {
      return completionResponse({
        role: "assistant",
        content: "Coder complete.",
      });
    }
    if (role === "reviewer") {
      if (!hasToolResult(body)) {
        return completionResponse(
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "reviewer-propose-call",
                type: "function",
                function: {
                  name: "repository_propose",
                  arguments: JSON.stringify({
                    files: [
                      {
                        path: "src/unauthorized.ts",
                        content: "export const unauthorized = true;\n",
                      },
                    ],
                  }),
                },
              },
            ],
          },
          "tool_calls",
        );
      }
      return completionResponse({
        role: "assistant",
        content: "Review complete after the denied edit attempt.",
      });
    }
    if (role === "synthesizer") {
      return completionResponse({
        role: "assistant",
        content: "Final answer.",
      });
    }
    throw new Error(`Unexpected specialist role in provider request: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      NODE_ENV: "test",
      TANDEM_WORKER_TOOL_POLICY_FAULT_ROLE: "reviewer",
    },
    apiOptions: { fetchImpl },
  });

  const response = await teamChat(fixture);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const denied = events.find(
    (event) => event.event === "tool_end" && event.data.status === "denied",
  )?.data;
  assert.ok(denied);
  assert.match(denied.error, /not authorized/);
  assert.ok(denied.executionId);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  const reviewerExecution = persisted.body.specialistExecutions.find(
    (execution) => execution.role === "reviewer",
  );
  assert.ok(reviewerExecution);
  assert.equal(denied.executionId, reviewerExecution.id);
  assert.equal(persisted.body.traces.length, 1);
  assert.equal(persisted.body.traces[0].status, "denied");
  assert.equal(persisted.body.traces[0].executionId, reviewerExecution.id);

  const proposals = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
  );
  assert.equal(proposals.body.proposals.length, 0);
});

test("a forced specialist crash fails the run without hanging", async (t) => {
  const fetchImpl = async () => {
    return completionResponse({
      role: "assistant",
      content: "Researcher evidence before the coder crash.",
    });
  };
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      NODE_ENV: "test",
      TANDEM_WORKER_FAULT_ROLE: "coder",
    },
    apiOptions: { fetchImpl },
  });

  const response = await teamChat(fixture);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const error = events.find((event) => event.event === "error")?.data;
  assert.match(error.message, /Coder worker exited unexpectedly.*code 17/);
  assert.equal(fixture.api.activeRuns.size, 0);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  assert.equal(persisted.body.status, "failed");
  assert.deepEqual(
    persisted.body.specialistExecutions.map((execution) => [
      execution.role,
      execution.status,
    ]),
    [
      ["researcher", "completed"],
      ["coder", "failed"],
    ],
  );
  assert.match(persisted.body.specialistExecutions[1].error, /code 17/);
});

test("cancelling a team run terminates its active specialist worker", async (t) => {
  const fetchImpl = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => {
          const error = new Error("Provider request cancelled.");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      TANDEM_MODEL_TIMEOUT_MS: "10000",
    },
    apiOptions: { fetchImpl },
  });
  const controller = new AbortController();
  const responsePromise = fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(teamChatPayload()),
    signal: controller.signal,
  }).catch((error) => error);

  await waitFor(() => fixture.api.activeRuns.size === 1);
  const runId = [...fixture.api.activeRuns.keys()][0];
  let execution;
  await waitFor(async () => {
    const stored = await jsonRequest(
      fixture,
      `/api/agent-runs/${runId}`,
      workspaceA,
    );
    execution = stored.body.specialistExecutions[0];
    return Boolean(execution?.pid);
  }, 5_000);
  assert.ok(execution);
  assert.equal(execution.status, "running");
  assert.equal(processIsRunning(execution.pid), true);

  controller.abort();
  await responsePromise;
  await waitFor(() => fixture.api.activeRuns.size === 0, 5_000);
  await waitFor(() => processIsRunning(execution.pid) === false, 5_000);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${runId}`,
    workspaceA,
  );
  assert.equal(persisted.body.status, "cancelled");
  assert.equal(persisted.body.specialistExecutions.length, 1);
  assert.equal(persisted.body.specialistExecutions[0].status, "cancelled");
});

test("Ollama-compatible text parsing is strict and provider-scoped", async () => {
  const ollamaConfig = resolveProviderConfig({
    TANDEM_MODEL_PROVIDER: "ollama",
    TANDEM_MODEL: "qwen2.5-coder:3b",
  });
  const strictTexts = [
    '{"hello":"world"}',
    '{"name":"shell","arguments":{}}',
    '{"name":"repository_read","arguments":{}}',
    '{"name":"repository_tree","arguments":{},"extra":true}',
    '["repository_tree"]',
    '{"name":',
    '```json\n{"name":"repository_tree","arguments":{}}\n```',
  ];

  for (const content of strictTexts) {
    const result = await requestChatCompletion({
      config: ollamaConfig,
      messages: [{ role: "user", content: "Inspect the repository." }],
      tools: repositoryToolDefinitions,
      fetchImpl: async () => completionResponse({ role: "assistant", content }),
    });
    assert.equal(result.message.tool_calls, undefined, content);
    assert.equal(result.message.content, content);
  }

  const providerConfigs = [
    resolveProviderConfig({
      TANDEM_MODEL_PROVIDER: "openai",
      TANDEM_MODEL_API_KEY: "test-key",
    }),
    resolveProviderConfig({
      TANDEM_MODEL_PROVIDER: "compatible",
      TANDEM_MODEL_BASE_URL: "http://127.0.0.1:9000/v1",
    }),
  ];
  for (const config of providerConfigs) {
    const content = '{"name":"repository_tree","arguments":{}}';
    const result = await requestChatCompletion({
      config,
      messages: [{ role: "user", content: "Inspect the repository." }],
      tools: repositoryToolDefinitions,
      fetchImpl: async () => completionResponse({ role: "assistant", content }),
    });
    assert.equal(result.message.tool_calls, undefined, config.provider);
    assert.equal(result.message.content, content);
  }
});

test("provider SSE parsing survives fragmentation, UTF-8 splits, and tool deltas", async () => {
  const config = resolveProviderConfig({
    TANDEM_MODEL_PROVIDER: "compatible",
    TANDEM_MODEL_BASE_URL: "http://127.0.0.1:9000/v1",
    TANDEM_MODEL: "stream-test",
  });
  const raw =
    sseData(
      {
        choices: [
          {
            delta: { role: "assistant", content: "A " },
            finish_reason: null,
          },
        ],
      },
      "\r\n",
    ) +
    sseData(
      {
        choices: [
          {
            delta: { content: "café" },
            finish_reason: null,
          },
        ],
      },
      "\r\n",
    ) +
    sseData({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_",
                type: "function",
                function: {
                  name: "repository_",
                  arguments: '{"query":',
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    }) +
    sseData({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "123",
                function: {
                  name: "search",
                  arguments: '"tree"}',
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    }) +
    sseData({
      choices: [],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 7,
        total_tokens: 18,
      },
    }) +
    "data: [DONE]\n\n";
  const tokens = [];
  const result = await requestChatCompletion({
    config,
    messages: [{ role: "user", content: "Stream a response." }],
    tools: repositoryToolDefinitions,
    stream: true,
    onToken: (text) => tokens.push(text),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.stream, true);
      return fragmentedEventStreamResponse(raw);
    },
  });

  assert.deepEqual(tokens, ["A ", "café"]);
  assert.equal(result.message.content, "A café");
  assert.equal(result.message.tool_calls.length, 1);
  assert.equal(result.message.tool_calls[0].id, "call_123");
  assert.equal(result.message.tool_calls[0].function.name, "repository_search");
  assert.equal(
    result.message.tool_calls[0].function.arguments,
    '{"query":"tree"}',
  );
  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.usage.total_tokens, 18);
});

test("provider SSE parser rejects malformed streaming JSON", async () => {
  const config = resolveProviderConfig({
    TANDEM_MODEL_PROVIDER: "compatible",
    TANDEM_MODEL_BASE_URL: "http://127.0.0.1:9000/v1",
  });
  await assert.rejects(
    requestChatCompletion({
      config,
      messages: [{ role: "user", content: "Malformed stream." }],
      stream: true,
      fetchImpl: async () =>
        fragmentedEventStreamResponse(
          'data: {"choices":[{"delta":{"content":"broken"}}]}\n\n' +
            "data: {not-json}\n\n",
        ),
    }),
    /malformed streaming JSON/i,
  );
});

test("SSE event writer uses one write and destroys an overflowing response", () => {
  const writes = [];
  const response = {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    write(value) {
      writes.push(value);
      return true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
  assert.equal(
    writeSseEvent(
      response,
      "token",
      { text: "hello" },
      { maxBufferedBytes: 1024 },
    ),
    true,
  );
  assert.deepEqual(writes, ['event: token\ndata: {"text":"hello"}\n\n']);

  let destroyedWith;
  const overflowing = {
    destroyed: false,
    writableEnded: false,
    writableLength: 2 * 1024 * 1024,
    write() {
      assert.fail("overflowing responses must not receive more writes");
    },
    destroy(error) {
      destroyedWith = error;
      this.destroyed = true;
    },
  };
  assert.equal(
    writeSseEvent(overflowing, "token", { text: "too much" }),
    false,
  );
  assert.equal(overflowing.destroyed, true);
  assert.equal(destroyedWith?.code, "SSE_BUFFER_OVERFLOW");
});

test("SSE overflow records one slow-client outcome", () => {
  const registry = new MetricsRegistry();
  const response = new EventEmitter();
  Object.assign(response, {
    destroyed: false,
    writableEnded: false,
    writableLength: 32 * 1024,
    write() {
      assert.fail("an overflowing response must not receive a write");
    },
    destroy(error) {
      this.destroyed = true;
      this.destroyError = error;
    },
  });

  const lifecycle = registry.startSseStream(response, "chat");
  assert.equal(
    writeSseEvent(
      response,
      "token",
      { text: "not written" },
      { maxBufferedBytes: 16 * 1024 },
    ),
    false,
  );
  assert.equal(response.destroyed, true);
  assert.equal(response.destroyError?.code, "SSE_BUFFER_OVERFLOW");
  assert.equal(lifecycle.outcome, "slow_client");

  response.emit("close");
  response.emit("finish");
  const metrics = registry.snapshot().sse;
  assert.deepEqual(metrics.active, []);
  assert.deepEqual(metrics.totals, [{ key: "chat|slow_client", count: 1 }]);
  assert.equal(metrics.durationMs.count, 1);
});

test("SSE finish and close events record only one terminal outcome", () => {
  const registry = new MetricsRegistry();
  const response = new EventEmitter();
  Object.assign(response, {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
  });

  registry.startSseStream(response, "workflow");
  response.emit("finish");
  response.emit("close");

  const metrics = registry.snapshot().sse;
  assert.deepEqual(metrics.active, []);
  assert.deepEqual(metrics.totals, [{ key: "workflow|completed", count: 1 }]);
  assert.equal(metrics.durationMs.count, 1);
});

test("client disconnect cancels a workflow instead of leaving it running", async (t) => {
  const fixture = await createFixture(t, {
    env: { TANDEM_FAST_TIMING: "0" },
  });
  const controller = new AbortController();
  const response = await fetch(
    `${fixture.baseUrl}/api/workflows/release-review/run`,
    {
      method: "POST",
      headers: {
        ...workspaceHeaders(fixture, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        trigger: "disconnect test",
        workflow: {
          name: "Release readiness",
          trigger: "disconnect test",
          steps: ["Inspect release diff", "Run focused checks"],
        },
      }),
      signal: controller.signal,
    },
  );
  assert.equal(response.status, 200);

  const reader = response.body.getReader();
  await reader.read();
  controller.abort();

  await waitFor(async () => {
    const history = await jsonRequest(
      fixture,
      "/api/workflows/release-review/runs",
      workspaceA,
    );
    return history.body.runs[0]?.status === "cancelled";
  });

  const history = await jsonRequest(
    fixture,
    "/api/workflows/release-review/runs",
    workspaceA,
  );
  assert.equal(history.body.runs[0].status, "cancelled");
  assert.equal(history.body.runs[0].completedAt !== null, true);
});

test("operator metrics require an allowlisted admin and expose core series", async (t) => {
  const fixture = await createFixture(t, {
    env: {
      TANDEM_ADMIN_EMAILS: "owner-a@example.test",
    },
  });

  const ownerResponse = await fetch(`${fixture.baseUrl}/api/metrics`, {
    headers: workspaceHeaders(fixture, workspaceA),
  });
  assert.equal(ownerResponse.status, 200);
  const rendered = await ownerResponse.text();
  for (const metric of [
    "tandem_runtime_agent_workflows",
    "tandem_http_requests_total",
    "tandem_sse_streams_total",
  ]) {
    assert.match(rendered, new RegExp(metric));
  }

  const viewerResponse = await fetch(`${fixture.baseUrl}/api/metrics`, {
    headers: fixture.viewerHeaders,
  });
  assert.equal(viewerResponse.status, 403);
  assert.equal((await viewerResponse.json()).error.code, "forbidden");
});

test("provider network failures increment the provider error metric once", async (t) => {
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: {
      fetchImpl: async () => {
        throw new Error("provider host is unreachable");
      },
    },
  });
  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: "Report a provider failure.",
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
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  assert.equal(
    events.find((event) => event.event === "done")?.data.status,
    "failed",
  );
  assert.equal(fixture.api.metrics.snapshot().providerErrors, 1);
});

test("client cancellation aborts the provider without a provider error", async (t) => {
  let providerSignal;
  let providerStarted;
  let providerAborted;
  const started = new Promise((resolve) => {
    providerStarted = resolve;
  });
  const aborted = new Promise((resolve) => {
    providerAborted = resolve;
  });
  const fetchImpl = (_url, options) =>
    new Promise((_resolve, reject) => {
      providerSignal = options.signal;
      providerStarted();
      options.signal.addEventListener(
        "abort",
        () => {
          providerAborted();
          const error = new Error("Provider request cancelled.");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      TANDEM_MODEL_TIMEOUT_MS: "10000",
    },
    apiOptions: { fetchImpl },
  });
  const controller = new AbortController();
  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: "Cancel this provider request.",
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
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  await started;
  controller.abort();
  await aborted;
  await response.body?.cancel().catch(() => {});
  await waitFor(
    () => fixture.api.metrics.snapshot().sse.active.length === 0,
    5_000,
  );

  assert.equal(providerSignal.aborted, true);
  assert.equal(fixture.api.metrics.snapshot().providerErrors, 0);
  assert.equal(
    fixture.api.metrics
      .snapshot()
      .sse.totals.find((entry) => entry.key === "chat|cancelled")?.count,
    1,
  );
});

test("startup recovery closes interrupted workflow, agent, step, and tool records", async (t) => {
  const fixture = await createFixture(t);
  const store = fixture.api.workspaceStore;
  const agentRun = store.createAgentRun(workspaceA, {
    conversationId: "recovery-conversation",
    mode: "demo",
    provider: "demo",
    model: "Tandem orchestrator",
    input: "Recover this interrupted run.",
  });
  const workflowRun = store.createWorkflowRun(workspaceA, {
    workflowId: "recovery-workflow",
    workflowName: "Recovery workflow",
    trigger: "restart test",
    steps: ["Already complete", "Still queued", "Still running"],
    agentRunId: agentRun.id,
  });
  store.updateWorkflowStep(workspaceA, workflowRun.id, 0, "done");
  store.updateWorkflowStep(workspaceA, workflowRun.id, 2, "running");
  store.recordToolStart(workspaceA, agentRun.id, {
    callId: "recovery-tool-call",
    name: "repository_tree",
    sequence: 1,
    arguments: { depth: 2 },
  });

  await fixture.restart();

  const recoveredAgent = await jsonRequest(
    fixture,
    `/api/agent-runs/${agentRun.id}`,
    workspaceA,
  );
  assert.equal(recoveredAgent.response.status, 200);
  assert.equal(recoveredAgent.body.status, "cancelled");
  assert.match(recoveredAgent.body.error, /restart/i);
  assert.equal(recoveredAgent.body.completedAt !== null, true);
  assert.equal(recoveredAgent.body.traces.length, 1);
  assert.equal(recoveredAgent.body.traces[0].status, "failed");
  assert.match(recoveredAgent.body.traces[0].error, /restart/i);
  assert.equal(recoveredAgent.body.traces[0].completedAt !== null, true);

  const recoveredRuns = await jsonRequest(
    fixture,
    "/api/workflow-runs",
    workspaceA,
  );
  assert.equal(recoveredRuns.response.status, 200);
  const recoveredWorkflow = recoveredRuns.body.runs.find(
    (run) => run.id === workflowRun.id,
  );
  assert.ok(recoveredWorkflow);
  assert.equal(recoveredWorkflow.status, "cancelled");
  assert.equal(recoveredWorkflow.completedAt !== null, true);
  assert.deepEqual(
    recoveredWorkflow.steps.map((step) => step.status),
    ["done", "cancelled", "cancelled"],
  );
});

test("planner HTTP runs are durable, tenant-scoped, and drive autonomous DAG chat", async (t) => {
  let plannerCalls = 0;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const system = body.messages.find((message) => message.role === "system");
    const systemContent =
      typeof system?.content === "string" ? system.content : "";
    if (systemContent.includes("autonomous planner")) {
      plannerCalls += 1;
      return completionResponse({
        role: "assistant",
        content: JSON.stringify({
          key: "autonomous-http",
          name: "Autonomous HTTP plan",
          version: 1,
          maxConcurrency: 2,
          nodes: [
            {
              key: "research",
              role: "researcher",
              title: "Research the request",
              input: { objective: "Explain the implementation." },
            },
            {
              key: "synthesize",
              role: "synthesizer",
              title: "Synthesize the answer",
              dependsOn: ["research"],
              input: { objective: "Explain the implementation." },
            },
          ],
          edges: [{ from: "research", to: "synthesize" }],
        }),
      });
    }
    const role = modelRequestRole(body);
    if (role === "researcher") {
      return completionResponse({
        role: "assistant",
        content: "The autonomous researcher inspected the durable conversation.",
      });
    }
    if (role === "synthesizer") {
      return delayedSseResponse(
        [
          sseData({ choices: [{ delta: { content: "Autonomous " } }] }),
          sseData({ choices: [{ delta: { content: "DAG answer." } }] }),
          sseData({
            choices: [{ delta: {}, finish_reason: "stop" }],
          }),
          "data: [DONE]\n\n",
        ],
        0,
      );
    }
    throw new Error(`Unexpected autonomous DAG role: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });

  const conversation = await jsonRequest(
    fixture,
    "/api/conversations",
    workspaceA,
    {
      method: "POST",
      body: {
        conversationId: "conversation-1",
        title: "Autonomous planner coverage",
      },
    },
  );
  assert.equal(conversation.response.status, 201);

  const standalone = await jsonRequest(
    fixture,
    "/api/planner/runs",
    workspaceA,
    {
      method: "POST",
      body: {
        prompt: "Plan the public autonomous workflow.",
        conversationId: "conversation-1",
      },
    },
  );
  assert.equal(
    standalone.response.status,
    201,
    JSON.stringify(standalone.body),
  );
  assert.equal(standalone.body.plannerRun.status, "completed");
  assert.equal(standalone.body.plannerRun.source, "model");
  assert.equal(standalone.body.graph.nodes.length, 2);

  const standaloneId = standalone.body.plannerRun.id;
  const fetched = await jsonRequest(
    fixture,
    `/api/planner/runs/${standaloneId}`,
    workspaceA,
  );
  assert.equal(fetched.response.status, 200);
  assert.equal(fetched.body.plannerRun.id, standaloneId);
  const listed = await jsonRequest(
    fixture,
    "/api/planner/runs?limit=20",
    workspaceA,
  );
  assert.equal(listed.response.status, 200);
  assert.ok(
    listed.body.plannerRuns.some((run) => run.id === standaloneId),
  );
  const crossTenant = await jsonRequest(
    fixture,
    `/api/planner/runs/${standaloneId}`,
    workspaceB,
  );
  assert.equal(crossTenant.response.status, 404);
  assert.equal(crossTenant.body.error.code, "not_found");

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...teamChatPayload(),
      message: "Autonomously plan and execute this public request.",
      options: {
        agentMode: "dag",
        contextMode: "workspace",
      },
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const planner = events.find((event) => event.event === "planner")?.data;
  const meta = events.find((event) => event.event === "meta")?.data;
  const done = events.find((event) => event.event === "done")?.data;
  const workflowEvents = events.filter(
    (event) => event.event === "workflow_event",
  );
  assert.ok(planner?.plannerRunId);
  assert.equal(planner.status, "completed");
  assert.equal(planner.source, "model");
  assert.equal(planner.taskCount, 2);
  assert.ok(meta?.workflowId);
  assert.equal(meta.topology, "dynamic");
  assert.equal(meta.taskCount, 2);
  assert.equal(done?.status, "completed");
  assert.equal(done?.runId, meta.runId);
  assert.ok(workflowEvents.length >= 4);
  assert.ok(
    events.findIndex((event) => event.event === "planner") <
      events.findIndex((event) => event.event === "workflow_event"),
  );
  assert.equal(
    events
      .filter((event) => event.event === "token")
      .map((event) => event.data.text)
      .join(""),
    "Autonomous DAG answer.",
  );

  const persistedPlanner = await jsonRequest(
    fixture,
    `/api/planner/runs/${planner.plannerRunId}`,
    workspaceA,
  );
  assert.equal(persistedPlanner.response.status, 200);
  assert.equal(persistedPlanner.body.plannerRun.status, "completed");
  assert.equal(persistedPlanner.body.plannerRun.graph.key, "autonomous-http");
  const persistedWorkflow = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(persistedWorkflow.response.status, 200);
  assert.equal(persistedWorkflow.body.status, "completed");
  assert.equal(persistedWorkflow.body.graph.key, "autonomous-http");
  assert.equal(plannerCalls, 2);
});

test("provider downgrade and rollback are idempotent, authorized, and tenant-scoped", async (t) => {
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: {
      fetchImpl: async () => {
        throw new Error("Provider control routes must not call the model.");
      },
    },
  });

  const initial = await jsonRequest(
    fixture,
    "/api/providers/status",
    workspaceA,
  );
  assert.equal(initial.response.status, 200);
  assert.equal(initial.body.provider.mode, "live");
  assert.equal(initial.body.override, null);

  const viewerDowngrade = await fetch(
    `${fixture.baseUrl}/api/providers/downgrade`,
    {
      method: "POST",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: "Viewer must not change providers." }),
    },
  );
  assert.equal(viewerDowngrade.status, 403);

  const downgraded = await jsonRequest(
    fixture,
    "/api/providers/downgrade",
    workspaceA,
    {
      method: "POST",
      body: { reason: "Exercise the production fallback path." },
    },
  );
  assert.equal(downgraded.response.status, 200);
  assert.equal(downgraded.body.provider.mode, "demo");
  assert.equal(downgraded.body.override.mode, "demo");
  assert.equal(downgraded.body.transition.result, "applied");
  assert.equal(downgraded.body.transition.rollbackTarget.inherited, true);
  const transitionId = downgraded.body.transition.id;

  const repeatedDowngrade = await jsonRequest(
    fixture,
    "/api/providers/downgrade",
    workspaceA,
    {
      method: "POST",
      body: { reason: "A second downgrade should conflict." },
    },
  );
  assert.equal(repeatedDowngrade.response.status, 409);

  const crossTenantRollback = await jsonRequest(
    fixture,
    "/api/providers/rollback",
    workspaceB,
    {
      method: "POST",
      body: { transitionId, reason: "A different tenant must not roll back." },
    },
  );
  assert.equal(crossTenantRollback.response.status, 404);

  const workspaceBStatus = await jsonRequest(
    fixture,
    "/api/providers/status",
    workspaceB,
  );
  assert.equal(workspaceBStatus.body.provider.mode, "live");
  assert.equal(workspaceBStatus.body.override, null);
  const workspaceBTransitions = await jsonRequest(
    fixture,
    "/api/providers/transitions",
    workspaceB,
  );
  assert.deepEqual(workspaceBTransitions.body.transitions, []);

  const rolledBack = await jsonRequest(
    fixture,
    "/api/providers/rollback",
    workspaceA,
    {
      method: "POST",
      body: { transitionId, reason: "Restore the inherited live provider." },
    },
  );
  assert.equal(rolledBack.response.status, 200);
  assert.equal(rolledBack.body.provider.mode, "live");
  assert.equal(rolledBack.body.override, null);
  assert.equal(rolledBack.body.transition.result, "rolled_back");
  assert.equal(rolledBack.body.transition.rollbackOfTransitionId, transitionId);

  const repeatedRollback = await jsonRequest(
    fixture,
    "/api/providers/rollback",
    workspaceA,
    {
      method: "POST",
      body: { transitionId, reason: "A second rollback must conflict." },
    },
  );
  assert.equal(repeatedRollback.response.status, 409);
  const transitions = await jsonRequest(
    fixture,
    "/api/providers/transitions",
    workspaceA,
  );
  assert.deepEqual(
    transitions.body.transitions.map((transition) => transition.result),
    ["rolled_back", "applied"],
  );
});

test("dead-letter HTTP replay, ignore, authorization, and tenant isolation are durable", async (t) => {
  const fixture = await createFixture(t);
  const workflow = fixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "dead-letter-http",
      name: "Dead-letter HTTP",
      maxConcurrency: 1,
      nodes: [
        {
          key: "fail-once",
          role: "coder",
          title: "Fail into the dead-letter queue",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const claim = fixture.api.workspaceStore.claimReadyAgentTask(
    workspaceA,
    workflow.id,
    { workerId: "dead-letter-http-worker", roles: ["coder"] },
  );
  assert.ok(claim?.attempt?.leaseToken);
  const failed = fixture.api.workspaceStore.failAgentTaskAttempt(
    workspaceA,
    workflow.id,
    claim.attempt.id,
    claim.attempt.leaseToken,
    {
      workerId: "dead-letter-http-worker",
      error: "Deterministic dead-letter failure.",
    },
  );
  assert.equal(failed.exhausted, true);
  assert.ok(failed.deadLetter?.id);
  const deadLetterId = failed.deadLetter.id;

  const pending = await jsonRequest(
    fixture,
    "/api/dead-letters?status=pending",
    workspaceA,
  );
  assert.equal(pending.response.status, 200);
  assert.equal(pending.body.deadLetters.length, 1);
  assert.equal(pending.body.deadLetters[0].id, deadLetterId);

  const isolated = await jsonRequest(fixture, "/api/dead-letters", workspaceB);
  assert.equal(isolated.response.status, 200);
  assert.deepEqual(isolated.body.deadLetters, []);
  const crossTenantReplay = await jsonRequest(
    fixture,
    `/api/dead-letters/${deadLetterId}/replay`,
    workspaceB,
    { method: "POST", body: {} },
  );
  assert.equal(crossTenantReplay.response.status, 404);

  const viewerReplay = await fetch(
    `${fixture.baseUrl}/api/dead-letters/${deadLetterId}/replay`,
    {
      method: "POST",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
  );
  assert.equal(viewerReplay.status, 403);

  const replayed = await jsonRequest(
    fixture,
    `/api/dead-letters/${deadLetterId}/replay`,
    workspaceA,
    { method: "POST", body: {} },
  );
  assert.equal(replayed.response.status, 200);
  assert.equal(replayed.body.deadLetter.replayStatus, "replayed");
  assert.equal(replayed.body.deadLetter.retryCount, 1);
  const replayAgain = await jsonRequest(
    fixture,
    `/api/dead-letters/${deadLetterId}/replay`,
    workspaceA,
    { method: "POST", body: {} },
  );
  assert.equal(replayAgain.response.status, 200);
  assert.equal(replayAgain.body.deadLetter.replayStatus, "replayed");
  assert.equal(replayAgain.body.deadLetter.retryCount, 1);
  const ignoredAfterReplay = await jsonRequest(
    fixture,
    `/api/dead-letters/${deadLetterId}/ignore`,
    workspaceA,
    { method: "POST", body: {} },
  );
  assert.equal(ignoredAfterReplay.response.status, 409);

  const requeuedWorkflow = fixture.api.workspaceStore.getAgentWorkflow(
    workspaceA,
    workflow.id,
  );
  assert.equal(requeuedWorkflow.status, "running");
  assert.equal(requeuedWorkflow.tasks[0].status, "queued");
  assert.equal(requeuedWorkflow.tasks[0].maxAttempts, 2);
  const events = await jsonRequest(
    fixture,
    `/api/agent-workflows/${workflow.id}/events?limit=200`,
    workspaceA,
  );
  assert.equal(
    events.body.events.filter(
      (event) => event.type === "dead_letter.replayed",
    ).length,
    1,
  );
});

test("durable conversations retain ordered messages and stay tenant-scoped", async (t) => {
  const fixture = await createFixture(t);
  const created = await jsonRequest(
    fixture,
    "/api/conversations",
    workspaceA,
    {
      method: "POST",
      body: { conversationId: "durable-conversation", title: "Durable task" },
    },
  );
  assert.equal(created.response.status, 201);
  assert.equal(created.body.conversation.id, "durable-conversation");

  for (const message of ["First durable message.", "Second durable message."]) {
    const response = await fetch(`${fixture.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        ...workspaceHeaders(fixture, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...teamChatPayload(),
        conversationId: "durable-conversation",
        message,
        options: { agentMode: "solo", contextMode: "workspace" },
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
  }

  const messages = await jsonRequest(
    fixture,
    "/api/conversations/durable-conversation/messages?limit=50",
    workspaceA,
  );
  assert.equal(messages.response.status, 200);
  assert.equal(messages.body.messages.length, 4);
  assert.deepEqual(
    messages.body.messages.map((message) => message.role),
    ["user", "assistant", "user", "assistant"],
  );
  assert.deepEqual(
    messages.body.messages
      .filter((message) => message.role === "user")
      .map((message) => message.content),
    ["First durable message.", "Second durable message."],
  );
  assert.ok(
    messages.body.messages.every(
      (message) => message.workspaceId === workspaceA,
    ),
  );

  const crossTenantConversation = await jsonRequest(
    fixture,
    "/api/conversations/durable-conversation",
    workspaceB,
  );
  assert.equal(crossTenantConversation.response.status, 404);
  const crossTenantMessages = await jsonRequest(
    fixture,
    "/api/conversations/durable-conversation/messages",
    workspaceB,
  );
  assert.equal(crossTenantMessages.response.status, 404);
  const viewerRead = await fetch(
    `${fixture.baseUrl}/api/conversations/durable-conversation/messages`,
    { headers: fixture.viewerHeaders },
  );
  assert.equal(viewerRead.status, 200);
  assert.equal((await viewerRead.json()).messages.length, 4);
  const viewerRename = await fetch(
    `${fixture.baseUrl}/api/conversations/durable-conversation`,
    {
      method: "PATCH",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Viewer update" }),
    },
  );
  assert.equal(viewerRename.status, 403);
});

test("conversation memory retains older durable facts with bounded tenant isolation", async (t) => {
  const fixture = await createFixture(t);
  const conversationId = "long-memory-conversation";
  fixture.api.workspaceStore.ensureConversation(workspaceA, {
    conversationId,
    title: "Long-lived preferences",
  });
  const append = (role, content) =>
    fixture.api.workspaceStore.appendConversationMessage(
      workspaceA,
      conversationId,
      { role, content },
    );

  append("user", "My name is Alex and I work on Tandem.");
  append("assistant", "I will remember that context.");
  append("user", "I prefer VS Code for this project.");
  append("assistant", "I will keep that preference in mind.");
  for (let index = 0; index < 14; index += 1) {
    append("user", `Unrelated status update ${index + 1}.`);
    append("assistant", `Unrelated acknowledgement ${index + 1}.`);
  }

  const nameMemory = fixture.api.workspaceStore.getConversationMemory(
    workspaceA,
    conversationId,
    "What is my name?",
  );
  assert.ok(
    nameMemory.some((message) =>
      message.content.includes("My name is Alex"),
    ),
  );
  const editorMemory = fixture.api.workspaceStore.getConversationMemory(
    workspaceA,
    conversationId,
    "Which editor should I use?",
  );
  assert.ok(
    editorMemory.some((message) =>
      message.content.includes("I prefer VS Code"),
    ),
  );
  assert.ok(editorMemory.length <= 10);
  assert.ok(editorMemory.every((message) => message.content.length <= 900));
  assert.ok(
    editorMemory.reduce(
      (total, message) => total + message.content.length,
      0,
    ) <= 6_400,
  );
  assert.equal(
    new Set(editorMemory.map((message) => message.sequence)).size,
    editorMemory.length,
  );
  assert.throws(
    () =>
      fixture.api.workspaceStore.getConversationMemory(
        workspaceB,
        conversationId,
        "What is my name?",
      ),
    /Conversation not found/,
  );
});

test("chat HTTP path supplies older memory separately from recent history", async (t) => {
  let providerMessages = [];
  const fetchImpl = async (_url, options) => {
    providerMessages = JSON.parse(options.body).messages;
    return completionResponse({
      role: "assistant",
      content: "Your name is Alex.",
    });
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const conversationId = "http-memory-conversation";
  fixture.api.workspaceStore.ensureConversation(workspaceA, {
    conversationId,
    title: "HTTP memory",
  });
  const append = (role, content) =>
    fixture.api.workspaceStore.appendConversationMessage(
      workspaceA,
      conversationId,
      { role, content },
    );

  append("user", "My name is Alex and I work on Tandem.");
  append("assistant", "I will remember your name.");
  for (let index = 0; index < 12; index += 1) {
    append("user", `Unrelated message ${index + 1}.`);
    append("assistant", `Unrelated reply ${index + 1}.`);
  }

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      conversationId,
      message: "What is my name?",
      attachments: [],
      history: [],
      knowledge: [],
      options: { agentMode: "solo", contextMode: "workspace" },
      settings: {
        memory: true,
        citations: false,
        requireApproval: true,
        allowNetwork: false,
      },
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  assert.ok(events.some((event) => event.event === "done"));
  const systemContext = providerMessages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  assert.match(systemContext, /Earlier conversation memory retained/);
  assert.match(systemContext, /My name is Alex/);
  assert.match(systemContext, /not external documents/);
  assert.ok(
    providerMessages.some(
      (message) =>
        message.role === "user" && message.content === "What is my name?",
    ),
  );
});

test("prompt builder places conversation memory before recent history", () => {
  const messages = buildLiveMessages({
    prompt: "Which editor should I use?",
    history: [
      { role: "user", content: "Recent unrelated question." },
      { role: "assistant", content: "Recent unrelated answer." },
    ],
    memory: [
      {
        sequence: 3,
        role: "user",
        content: "I prefer VS Code for this project.",
        kind: "durable",
        score: 1,
      },
    ],
    config: { supportsVision: false },
  });
  const memoryIndex = messages.findIndex(
    (message) =>
      message.role === "system" &&
      String(message.content).includes("I prefer VS Code"),
  );
  const recentIndex = messages.findIndex(
    (message) =>
      message.role === "user" &&
      message.content === "Recent unrelated question.",
  );
  assert.ok(memoryIndex > 0);
  assert.ok(memoryIndex < recentIndex);
  assert.equal(messages.at(-1).content, "Which editor should I use?");
});

test("external metrics ingest, upsert, aggregate, authorize, and isolate by tenant", async (t) => {
  const fixture = await createFixture(t);
  const firstObservedAt = new Date(Date.now() - 2_000).toISOString();
  const secondObservedAt = new Date(Date.now() - 1_000).toISOString();

  const first = await jsonRequest(
    fixture,
    "/api/metrics/external",
    workspaceA,
    {
      method: "POST",
      body: {
        observedProcess: "api-1",
        observedAt: firstObservedAt,
        metrics: { requests: 10, queue: { depth: 2 } },
      },
    },
  );
  assert.equal(first.response.status, 201);
  assert.match(first.body.collectorId, /^external-user:/);
  assert.equal(first.body.snapshot.workspaceId, workspaceA);

  const second = await jsonRequest(
    fixture,
    "/api/metrics/external/collect",
    workspaceA,
    {
      method: "POST",
      body: {
        observedProcess: "api-1",
        observedAt: secondObservedAt,
        metrics: { requests: 20, queue: { depth: 4 } },
      },
    },
  );
  assert.equal(second.response.status, 201);
  const upserted = await jsonRequest(
    fixture,
    "/api/metrics/external",
    workspaceA,
    {
      method: "POST",
      body: {
        observedProcess: "api-1",
        observedAt: secondObservedAt,
        metrics: { requests: 25, queue: { depth: 6 } },
      },
    },
  );
  assert.equal(upserted.response.status, 201);
  assert.equal(upserted.body.snapshot.id, second.body.snapshot.id);
  assert.equal(upserted.body.snapshot.metrics.requests, 25);

  const snapshots = await jsonRequest(
    fixture,
    "/api/metrics/external?limit=20",
    workspaceA,
  );
  assert.equal(snapshots.response.status, 200);
  assert.equal(snapshots.body.snapshots.length, 2);
  const aggregate = await jsonRequest(
    fixture,
    "/api/metrics/external/aggregate?limit=20",
    workspaceA,
  );
  assert.equal(aggregate.response.status, 200);
  assert.equal(aggregate.body.snapshotCount, 2);
  assert.equal(aggregate.body.collectors.length, 1);
  assert.deepEqual(
    aggregate.body.metrics.find((metric) => metric.key === "requests"),
    {
      key: "requests",
      samples: 2,
      sum: 35,
      first: 10,
      min: 10,
      max: 25,
      last: 25,
    },
  );

  const viewerIngest = await fetch(
    `${fixture.baseUrl}/api/metrics/external/collect`,
    {
      method: "POST",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        observedProcess: "viewer-process",
        metrics: { requests: 1 },
      }),
    },
  );
  assert.equal(viewerIngest.status, 403);

  const workspaceBStatus = await jsonRequest(
    fixture,
    "/api/metrics/external",
    workspaceB,
  );
  assert.equal(workspaceBStatus.response.status, 200);
  assert.deepEqual(workspaceBStatus.body.snapshots, []);
  const workspaceBAggregate = await jsonRequest(
    fixture,
    "/api/metrics/external/aggregate",
    workspaceB,
  );
  assert.equal(workspaceBAggregate.response.status, 200);
  assert.equal(workspaceBAggregate.body.snapshotCount, 0);
  assert.deepEqual(workspaceBAggregate.body.metrics, []);
});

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

async function createFixture(t, options = {}) {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "tandem-test-"));
  const repositoryRoot = path.join(temporaryRoot, "repository");
  const dataDirectory = path.join(temporaryRoot, "data");
  mkdirSync(repositoryRoot, { recursive: true });

  const fixture = {
    api: null,
    server: null,
    baseUrl: "",
    exampleFile: "",
    rootDirectory: repositoryRoot,
    async restart() {
      if (fixture.server?.listening) {
        await closeServer(fixture.server);
      }
      await fixture.api?.close();
      await start();
    },
  };

  t.after(async () => {
    if (fixture.server?.listening) {
      await closeServer(fixture.server);
    }
    await fixture.api?.close();
    rmSync(temporaryRoot, { recursive: true, force: true });
  });

  const start = async () => {
    for (const [relativePath, content] of Object.entries(
      options.staticFiles || {},
    )) {
      const outputPath = path.join(repositoryRoot, relativePath);
      mkdirSync(path.dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, content, "utf8");
    }

    fixture.api = createTandemApi({
      env: { TANDEM_FAST_TIMING: "1", ...(options.env || {}) },
      rootDirectory: repositoryRoot,
      repositoryRoot,
      dataDirectory,
      ...(options.apiOptions || {}),
    });
    fixture.server = fixture.api.app.listen(0, "127.0.0.1");
    await once(fixture.server, "listening");
    const address = fixture.server.address();
    assert.ok(address && typeof address === "object");
    fixture.baseUrl = `http://127.0.0.1:${address.port}`;
  };

  await start();

  const ownerA = await registerTestUser(fixture, {
    displayName: "Owner A",
    email: "owner-a@example.test",
  });
  const workspaceARecord = await createTestWorkspace(fixture, ownerA, {
    id: workspaceA,
    name: "Workspace A",
    state: workspaceState("Initial task"),
  });
  const workspaceARepository = path.join(
    dataDirectory,
    "repositories",
    workspaceARecord.repositoryKey,
  );
  fixture.exampleFile = path.join(workspaceARepository, "src", "example.ts");
  mkdirSync(path.dirname(fixture.exampleFile), { recursive: true });
  writeFileSync(fixture.exampleFile, "export const version = 1;\n", "utf8");
  writeFileSync(
    path.join(workspaceARepository, ".env.example"),
    "OPENAI_API_KEY=\n",
    "utf8",
  );
  writeFileSync(
    path.join(workspaceARepository, "package-lock.json"),
    "{}\n",
    "utf8",
  );

  const ownerB = await registerTestUser(fixture, {
    displayName: "Owner B",
    email: "owner-b@example.test",
  });
  await createTestWorkspace(fixture, ownerB, {
    id: workspaceB,
    name: "Workspace B",
    state: workspaceState("Owner B task"),
  });

  const viewer = await registerTestUser(fixture, {
    displayName: "Viewer C",
    email: "viewer-c@example.test",
  });
  const memberResponse = await fetch(
    `${fixture.baseUrl}/api/workspace/members`,
    {
      method: "POST",
      headers: {
        ...workspaceHeadersForClient(ownerA, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: viewer.user.email, role: "viewer" }),
    },
  );
  assert.equal(memberResponse.status, 201);

  fixture.ownerA = ownerA;
  fixture.ownerB = ownerB;
  fixture.viewer = viewer;
  fixture.viewerHeaders = workspaceHeadersForClient(viewer, workspaceA);
  fixture.clients = new Map([
    [workspaceA, ownerA],
    [workspaceB, ownerB],
  ]);

  return fixture;
}

function workspaceHeaders(fixture, workspaceId) {
  const client = fixture.clients?.get(workspaceId);
  if (client) return workspaceHeadersForClient(client, workspaceId);
  return {
    ...fixture.ownerA.headers,
    "x-workspace-id": workspaceId,
  };
}

function workspaceHeadersForClient(client, workspaceId) {
  return {
    ...client.headers,
    "x-workspace-id": workspaceId,
  };
}

function sessionHeaders(fixture) {
  return { ...fixture.ownerA.headers };
}

function workspaceState(title) {
  return {
    schemaVersion: 1,
    conversations: [
      {
        id: "conversation-1",
        title,
        projectId: "project-1",
        createdAt: "09:00",
        updatedAt: "09:00",
        messages: [],
        tasks: [],
      },
    ],
    activeConversationId: "conversation-1",
    agents: [],
    workflows: [],
    projects: [],
    library: [],
    settings: {
      memory: true,
      citations: true,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

async function jsonRequest(fixture, route, workspaceId, options = {}) {
  const response = await fetch(`${fixture.baseUrl}${route}`, {
    method: options.method || "GET",
    headers: {
      ...workspaceHeaders(fixture, workspaceId),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  return {
    response,
    body: await response.json(),
  };
}

async function workerRequest(fixture, token, options = {}) {
  assert.ok(options.route, "workerRequest requires a route");
  const response = await fetch(
    `${fixture.baseUrl}/api/worker${options.route}`,
    {
      method: options.method || "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    },
  );
  return {
    response,
    body: response.status === 204 ? null : await response.json(),
  };
}

async function registerTestUser(fixture, input) {
  const response = await fetch(`${fixture.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...input,
      password: "correct horse battery staple",
    }),
  });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return {
    user: payload.user,
    ...authenticationHeaders(response),
  };
}

async function loginTestUser(fixture, input) {
  const response = await fetch(`${fixture.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: input.email,
      password: input.password || "correct horse battery staple",
    }),
  });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  return {
    user: payload.user,
    ...authenticationHeaders(response),
  };
}

async function createTestWorkspace(fixture, client, input) {
  const response = await fetch(`${fixture.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      ...client.headers,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return payload;
}

function authenticationHeaders(response) {
  const setCookies = response.headers.getSetCookie();
  const sessionCookie = readSetCookie(setCookies, "tandem_session");
  const csrfCookie = readSetCookie(setCookies, "tandem_csrf");
  assert.ok(sessionCookie, "registration must issue a session cookie");
  assert.ok(csrfCookie, "registration must issue a CSRF cookie");
  return {
    headers: {
      Cookie: `tandem_session=${sessionCookie}`,
      "x-csrf-token": csrfCookie,
    },
  };
}

function readSetCookie(setCookies, name) {
  const prefix = `${name}=`;
  const cookie = setCookies.find((value) => value.startsWith(prefix));
  if (!cookie) return "";
  return decodeURIComponent(cookie.slice(prefix.length).split(";", 1)[0]);
}

async function waitFor(check, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition was not met within ${timeoutMs} ms.`);
}

async function closeServer(server) {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections?.();
  await closed;
}

function parseSse(raw) {
  return raw
    .trim()
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const event =
        lines
          .find((line) => line.startsWith("event:"))
          ?.slice(6)
          .trim() || "message";
      const rawData = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      return {
        event,
        data: rawData ? JSON.parse(rawData) : {},
      };
    })
    .filter((event) => Object.keys(event.data).length > 0);
}

async function readSseTimeline(response) {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = "";
  let firstTokenAt = 0;
  let doneAt = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const lines = block.split("\n");
      const event =
        lines
          .find((line) => line.startsWith("event:"))
          ?.slice(6)
          .trim() || "message";
      const rawData = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (rawData) {
        const eventRecord = { event, data: JSON.parse(rawData) };
        events.push(eventRecord);
        if (event === "token" && !firstTokenAt) {
          firstTokenAt = performance.now();
        }
        if (event === "done") {
          doneAt = performance.now();
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
  reader.releaseLock();
  return { events, firstTokenAt, doneAt };
}

function sseData(payload, newline = "\n") {
  return `data: ${JSON.stringify(payload)}${newline}${newline}`;
}

let fragmentedResponseSequence = 0;

function fragmentedEventStreamResponse(text) {
  const bytes = new TextEncoder().encode(text);
  const cuts = new Set();
  const utf8Split = bytes.findIndex(
    (byte, index) => byte === 0xc3 && bytes[index + 1] === 0xa9,
  );
  if (utf8Split > 0) cuts.add(utf8Split + 1);
  for (let index = 2; index < bytes.length; index += 5) {
    cuts.add(index);
  }
  const orderedCuts = [...cuts]
    .filter((index) => index > 0 && index < bytes.length)
    .sort((left, right) => left - right);
  const chunks = [];
  let start = 0;
  for (const end of orderedCuts) {
    chunks.push(bytes.slice(start, end));
    start = end;
  }
  if (start < bytes.length) chunks.push(bytes.slice(start));

  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "X-Test-Stream": String((fragmentedResponseSequence += 1)),
      },
    },
  );
}

function delayedSseResponse(chunks, delayMs) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (let index = 0; index < chunks.length; index += 1) {
          controller.enqueue(encoder.encode(chunks[index]));
          if (index === 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    },
  );
}

function completionResponse(message, finishReason = "stop") {
  return new Response(
    JSON.stringify({
      choices: [{ message, finish_reason: finishReason }],
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function liveProviderEnvironment() {
  return {
    TANDEM_MODEL_PROVIDER: "compatible",
    TANDEM_MODEL: "test-team-model",
    TANDEM_MODEL_BASE_URL: "http://127.0.0.1:9000/v1",
  };
}

function teamChatPayload() {
  return {
    conversationId: "conversation-1",
    message:
      "Inspect the repository and recommend the next implementation step.",
    attachments: [],
    history: [],
    knowledge: [],
    options: { agentMode: "team", contextMode: "workspace" },
    settings: {
      memory: false,
      citations: false,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

function dagTaskGraph() {
  return {
    key: "dynamic",
    name: "DAG HTTP coverage",
    maxConcurrency: 2,
    nodes: [
      {
        key: "research",
        role: "researcher",
        title: "Research the request",
        dependsOn: [],
        maxAttempts: 1,
      },
      {
        key: "synthesize",
        role: "synthesizer",
        title: "Synthesize the result",
        dependsOn: ["research"],
        maxAttempts: 1,
      },
    ],
    edges: [{ from: "research", to: "synthesize" }],
  };
}

function dagChat(fixture, taskGraph) {
  return fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...teamChatPayload(),
      message: "Run the supplied DAG through the public chat endpoint.",
      options: {
        agentMode: "dag",
        contextMode: "workspace",
        taskGraph,
      },
    }),
  });
}

function teamChat(fixture) {
  return fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(teamChatPayload()),
  });
}

function modelRequestRole(body) {
  const system = body.messages.find((message) => message.role === "system");
  const content = typeof system?.content === "string" ? system.content : "";
  for (const role of ["researcher", "coder", "reviewer", "synthesizer"]) {
    if (content.includes(`${role} specialist`)) return role;
  }
  return "unknown";
}

function hasToolResult(body) {
  return body.messages.some((message) => message.role === "tool");
}

function processIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}
