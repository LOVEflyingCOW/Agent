const PROPOSAL_TOOL = "repository_propose";

export function deriveExecutionReceipt(run) {
  const proposals = [];
  const seen = new Set();
  for (const trace of Array.isArray(run?.traces) ? run.traces : []) {
    if (!trace || trace.status !== "completed" || trace.name !== PROPOSAL_TOOL) {
      continue;
    }
    const result =
      trace.result && typeof trace.result === "object" && !Array.isArray(trace.result)
        ? trace.result
        : null;
    const proposalId =
      typeof result?.proposalId === "string" ? result.proposalId.trim() : "";
    const path = typeof result?.path === "string" ? result.path.trim() : "";
    if (!proposalId || !path || seen.has(proposalId)) continue;
    seen.add(proposalId);
    proposals.push({
      proposalId,
      path,
      additions: countOrZero(result.additions),
      deletions: countOrZero(result.deletions),
    });
  }

  const proposalCount = proposals.length;
  return {
    version: 1,
    status: proposalCount > 0 ? "proposal_ready" : "answer_only",
    filesChanged: 0,
    proposalCount,
    proposals,
    summary:
      proposalCount > 0
        ? `No repository files were changed. ${proposalCount} durable proposal${proposalCount === 1 ? " is" : "s are"} awaiting human approval.`
        : "No repository files were changed and no durable change proposal was recorded.",
  };
}

export function buildExecutionReceipt({ workspaceStore, workspaceId, runId }) {
  const run =
    workspaceStore &&
    typeof workspaceStore.getAgentRun === "function" &&
    workspaceId &&
    runId
      ? workspaceStore.getAgentRun(workspaceId, runId)
      : null;
  return deriveExecutionReceipt(run);
}

function countOrZero(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.trunc(number);
}
