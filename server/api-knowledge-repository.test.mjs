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
