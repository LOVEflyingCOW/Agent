import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExecutionReceipt,
  deriveExecutionReceipt,
} from "./execution-receipt.mjs";

test("derives proposal_ready only from completed repository proposals", () => {
  const receipt = deriveExecutionReceipt({
    traces: [
      trace("running", "repository_propose", proposalResult("proposal-running")),
      trace("failed", "repository_propose", proposalResult("proposal-failed")),
      trace("denied", "repository_propose", proposalResult("proposal-denied")),
      trace("completed", "repository_tree", { fileCount: 4 }),
      null,
      trace("completed", "repository_propose", {
        proposalId: " proposal-1 ",
        path: " snake/index.html ",
        additions: "17.9",
        deletions: 2.8,
      }),
    ],
  });

  assert.deepEqual(receipt, {
    version: 1,
    status: "proposal_ready",
    filesChanged: 0,
    proposalCount: 1,
    proposals: [
      {
        proposalId: "proposal-1",
        path: "snake/index.html",
        additions: 17,
        deletions: 2,
      },
    ],
    summary:
      "No repository files were changed. 1 durable proposal is awaiting human approval.",
  });
});

test("deduplicates proposal identifiers and keeps the first valid trace", () => {
  const receipt = deriveExecutionReceipt({
    traces: [
      trace("completed", "repository_propose", {
        proposalId: "proposal-1",
        path: "first.txt",
        additions: 4,
        deletions: 1,
      }),
      trace("completed", "repository_propose", {
        proposalId: "proposal-1",
        path: "duplicate.txt",
        additions: 99,
        deletions: 99,
      }),
    ],
  });

  assert.equal(receipt.proposalCount, 1);
  assert.deepEqual(receipt.proposals, [
    {
      proposalId: "proposal-1",
      path: "first.txt",
      additions: 4,
      deletions: 1,
    },
  ]);
});

test("ignores malformed proposal results and normalizes invalid counts", () => {
  const receipt = deriveExecutionReceipt({
    traces: [
      trace("completed", "repository_propose", null),
      trace("completed", "repository_propose", { projection: "wrong" }),
      trace("completed", "repository_propose", {
        proposalId: "   ",
        path: "empty-id.txt",
      }),
      trace("completed", "repository_propose", {
        proposalId: "empty-path",
        path: "   ",
      }),
      trace("completed", "repository_propose", {
        proposalId: "proposal-negative",
        path: "negative.txt",
        additions: -4,
        deletions: Number.POSITIVE_INFINITY,
      }),
    ],
  });

  assert.equal(receipt.status, "proposal_ready");
  assert.equal(receipt.filesChanged, 0);
  assert.equal(receipt.proposalCount, 1);
  assert.deepEqual(receipt.proposals[0], {
    proposalId: "proposal-negative",
    path: "negative.txt",
    additions: 0,
    deletions: 0,
  });
});

test("returns answer_only for missing or non-array traces", () => {
  for (const run of [null, undefined, {}, { traces: "not-an-array" }]) {
    const receipt = deriveExecutionReceipt(run);
    assert.equal(receipt.status, "answer_only");
    assert.equal(receipt.filesChanged, 0);
    assert.equal(receipt.proposalCount, 0);
    assert.deepEqual(receipt.proposals, []);
  }
});

test("buildExecutionReceipt safely handles missing or malformed stores", () => {
  for (const workspaceStore of [
    null,
    undefined,
    {},
    { getAgentRun: "not-a-function" },
  ]) {
    const receipt = buildExecutionReceipt({
      workspaceStore,
      workspaceId: "workspace-a",
      runId: "run-a",
    });
    assert.equal(receipt.status, "answer_only");
    assert.equal(receipt.filesChanged, 0);
  }
});

test("buildExecutionReceipt derives the stored run receipt", () => {
  const receipt = buildExecutionReceipt({
    workspaceStore: {
      getAgentRun(workspaceId, runId) {
        assert.equal(workspaceId, "workspace-a");
        assert.equal(runId, "run-a");
        return {
          traces: [
            trace("completed", "repository_propose", {
              proposalId: "stored-proposal",
              path: "src/app.ts",
              additions: 3,
              deletions: 0,
            }),
          ],
        };
      },
    },
    workspaceId: "workspace-a",
    runId: "run-a",
  });

  assert.equal(receipt.status, "proposal_ready");
  assert.equal(receipt.proposals[0].proposalId, "stored-proposal");
});

function trace(status, name, result) {
  return { status, name, result };
}

function proposalResult(proposalId) {
  return {
    proposalId,
    path: `${proposalId}.txt`,
    additions: 1,
    deletions: 0,
  };
}
