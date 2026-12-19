import { describe, expect, it } from "vitest";
import {
  latestProposalArtifact,
  parseExecutionReceipt,
  proposalArtifactsForMessage,
} from "./execution-receipt";
import type { ExecutionReceipt, Message } from "./types";

const answerOnly: ExecutionReceipt = {
  version: 1,
  status: "answer_only",
  filesChanged: 0,
  proposalCount: 0,
  proposals: [],
  summary: "No repository files were changed.",
};

const proposalReady: ExecutionReceipt = {
  version: 1,
  status: "proposal_ready",
  filesChanged: 0,
  proposalCount: 1,
  proposals: [
    {
      proposalId: "proposal-1",
      path: "snake/index.html",
      additions: 24,
      deletions: 0,
    },
  ],
  summary: "One durable proposal is awaiting human approval.",
};

describe("parseExecutionReceipt", () => {
  it("accepts the two honest receipt states", () => {
    expect(parseExecutionReceipt(answerOnly)).toEqual(answerOnly);
    expect(parseExecutionReceipt(proposalReady)).toEqual(proposalReady);
  });

  it.each([
    null,
    { ...answerOnly, version: 2 },
    { ...answerOnly, status: "created" },
    { ...answerOnly, filesChanged: 1 },
    { ...answerOnly, proposalCount: -1 },
    { ...answerOnly, summary: " " },
    { ...proposalReady, proposalCount: 2 },
    {
      ...proposalReady,
      proposals: [{ ...proposalReady.proposals[0], proposalId: "" }],
    },
    {
      ...proposalReady,
      proposals: [{ ...proposalReady.proposals[0], additions: -1 }],
    },
  ])("rejects malformed receipt %#", (candidate) => {
    expect(parseExecutionReceipt(candidate)).toBeNull();
  });
});

describe("proposalArtifactsForMessage", () => {
  it("does not turn answer-only prose into an artifact", () => {
    const message = messageWith({
      executionReceipt: answerOnly,
      artifact: artifact("proposal-1", "snake/index.html"),
    });

    expect(proposalArtifactsForMessage(message)).toEqual([]);
    expect(latestProposalArtifact([message])).toBeNull();
  });

  it("creates artifacts only from proposal-ready receipts", () => {
    const message = messageWith({
      executionReceipt: proposalReady,
      artifact: {
        ...artifact("proposal-1", "snake/index.html"),
        title: "Snake game proposal",
        content: "<canvas></canvas>",
      },
    });

    expect(proposalArtifactsForMessage(message)).toEqual([
      {
        title: "Snake game proposal",
        path: "snake/index.html",
        additions: 24,
        deletions: 0,
        proposalId: "proposal-1",
        content: "<canvas></canvas>",
      },
    ]);
  });

  it("matches by proposal id and falls back to path when the id is absent", () => {
    const byId = messageWith({
      executionReceipt: proposalReady,
      artifact: {
        ...artifact("proposal-1", "different/path.html"),
        title: "Matched by id",
      },
    });
    const byPath = messageWith({
      executionReceipt: proposalReady,
      artifact: {
        ...artifact(undefined, "snake/index.html"),
        title: "Matched by path",
      },
    });

    expect(proposalArtifactsForMessage(byId)[0].title).toBe("Matched by id");
    expect(proposalArtifactsForMessage(byPath)[0].title).toBe(
      "Matched by path",
    );
  });
});

function messageWith(overrides: Partial<Message>): Message {
  return {
    id: "assistant-1",
    role: "assistant",
    content: "Response",
    createdAt: "10:00",
    ...overrides,
  };
}

function artifact(proposalId: string | undefined, path: string) {
  return {
    title: "Pending change proposal",
    path,
    additions: 24,
    deletions: 0,
    ...(proposalId ? { proposalId } : {}),
  };
}
