import type {
  AuditEvent,
  RepositoryProposal,
  RepositoryQuota,
} from "../../types";

export type LoadState = "loading" | "ready" | "missing" | "error";
export type HistoryLoadState = "idle" | "loading" | "ready" | "error";
export type DrawerTab = "review" | "preview" | "history";

export function proposedSummaryFor(proposal: RepositoryProposal) {
  const count = proposal.files.length;
  return `${count} file${count === 1 ? "" : "s"} prepared`;
}

export function errorText(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  return "The repository lifecycle data could not be loaded.";
}

export function formatProposalTime(value: string | null | undefined) {
  if (!value) return "Not recorded";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatBytes(bytes: number) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function quotaUsagePercent(used: number, maximum: number) {
  if (!Number.isFinite(used) || !Number.isFinite(maximum) || maximum <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, (used / maximum) * 100));
}

export function shortProposalId(id: string) {
  return id.length > 20 ? `Proposal ${id.slice(-10)}` : id;
}

export function proposalStatusLabel(status: string) {
  switch (status) {
    case "pending":
      return "Pending";
    case "approved":
      return "Approved";
    case "applying":
      return "Applying";
    case "applied":
      return "Applied";
    case "rejected":
      return "Rejected";
    case "expired":
      return "Expired";
    case "failed":
      return "Failed";
    default:
      return status;
  }
}

export function auditActionLabel(action: string) {
  switch (action) {
    case "repository.proposal_created":
      return "Proposal created";
    case "repository.proposal_applied":
      return "Applied to repository";
    case "repository.proposal_failed":
      return "Apply failed";
    case "repository.proposal_rejected":
      return "Rejected";
    case "repository.proposal_expired":
      return "Expired";
    default:
      return action.replaceAll("_", " ").replaceAll(".", " / ");
  }
}

export function auditTone(action: string) {
  if (action.endsWith("_applied")) return "success";
  if (action.endsWith("_failed") || action.endsWith("_rejected")) {
    return "danger";
  }
  if (action.endsWith("_expired")) return "warning";
  return "neutral";
}

export function groupLifecycleEvents(events: AuditEvent[]) {
  const grouped = new Map<string, AuditEvent[]>();
  for (const event of events) {
    if (
      event.resourceType !== "repository_proposal" ||
      !event.resourceId
    ) {
      continue;
    }
    const linked = grouped.get(event.resourceId) || [];
    linked.push(event);
    grouped.set(event.resourceId, linked);
  }
  for (const linked of grouped.values()) {
    linked.sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt),
    );
  }
  return grouped;
}

export type QuotaMetricProps = {
  label: string;
  value: string;
  detail: string;
};

export type RepositoryQuotaSnapshot = RepositoryQuota | null;
