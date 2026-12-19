import type {
  Artifact,
  ExecutionReceipt,
  ExecutionReceiptProposal,
  Message,
} from "./types";

export function parseExecutionReceipt(
  value: unknown,
): ExecutionReceipt | null {
  if (!isRecord(value)) return null;
  if (
    value.version !== 1 ||
    (value.status !== "proposal_ready" && value.status !== "answer_only") ||
    value.filesChanged !== 0 ||
    !isNonNegativeInteger(value.proposalCount) ||
    typeof value.summary !== "string" ||
    !value.summary.trim() ||
    !Array.isArray(value.proposals)
  ) {
    return null;
  }

  const proposals: ExecutionReceiptProposal[] = [];
  const proposalIds = new Set<string>();
  for (const candidate of value.proposals) {
    if (!isRecord(candidate)) return null;
    const proposalId =
      typeof candidate.proposalId === "string"
        ? candidate.proposalId.trim()
        : "";
    const path =
      typeof candidate.path === "string" ? candidate.path.trim() : "";
    if (
      !proposalId ||
      proposalIds.has(proposalId) ||
      !path ||
      !isNonNegativeInteger(candidate.additions) ||
      !isNonNegativeInteger(candidate.deletions)
    ) {
      return null;
    }
    proposalIds.add(proposalId);
    proposals.push({
      proposalId,
      path,
      additions: candidate.additions,
      deletions: candidate.deletions,
    });
  }

  if (
    proposals.length !== value.proposalCount ||
    (value.status === "proposal_ready") !== proposals.length > 0
  ) {
    return null;
  }

  return {
    version: 1,
    status: value.status,
    filesChanged: 0,
    proposalCount: proposals.length,
    proposals,
    summary: value.summary,
  };
}

export function proposalArtifactsForMessage(
  message: Message,
): Artifact[] {
  const receipt = message.executionReceipt;
  if (!receipt || receipt.status !== "proposal_ready") return [];
  const source = message.artifact;
  return receipt.proposals.map((proposal) => {
    const matchingSource =
      source &&
      ((source.proposalId &&
        source.proposalId === proposal.proposalId) ||
        (!source.proposalId && source.path === proposal.path))
        ? source
        : null;
    return {
      title: matchingSource?.title || "Pending change proposal",
      path: proposal.path,
      additions: proposal.additions,
      deletions: proposal.deletions,
      proposalId: proposal.proposalId,
      ...(typeof matchingSource?.content === "string"
        ? { content: matchingSource.content }
        : {}),
    };
  });
}

export function latestProposalArtifact(
  messages: Message[],
): Artifact | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const artifacts = proposalArtifactsForMessage(messages[index]);
    if (artifacts.length) return artifacts[artifacts.length - 1];
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}
