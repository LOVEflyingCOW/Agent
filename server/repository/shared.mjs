import { createHash } from "node:crypto";
import {
  promises as fsPromises,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { ApiError } from "../database.mjs";

export const ignoredSegments = new Set([
  ".git",
  ".idea",
  ".next",
  ".vite",
  "dist",
  "node_modules",
  "server/data",
]);

export const blockedFiles = new Set([
  ".env",
  ".env.local",
  ".env.production",
  "package-lock.json",
]);

export const textExtensions = new Set([
  ".c",
  ".cc",
  ".css",
  ".csv",
  ".env.example",
  ".go",
  ".h",
  ".html",
  ".ini",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mjs",
  ".py",
  ".rb",
  ".rs",
  ".scss",
  ".sh",
  ".sql",
  ".svg",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".yaml",
  ".yml",
]);

export const maxFileBytes = 512 * 1024;

export const maxProposalFiles = 20;

export const defaultMaxFileCount = 1_000;

export const defaultMaxRepositoryBytes = 50 * 1024 * 1024;

export const proposalLifetimeMs = 24 * 60 * 60 * 1000;

export const maxTreeEntries = 800;

export const maxTreeDepth = 8;

export const maxCachedDirectories = 5_000;

export function assertWorkspace(workspaceId) {
  if (typeof workspaceId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/.test(workspaceId)) {
    throw new ApiError(400, "A valid workspace identifier is required.");
  }
}

export function assertNoSymlinkSegments(root, relative) {
  let current = root;
  for (const segment of relative.split("/")) {
    current = path.join(current, segment);
    if (!existsSync(current)) return;
    if (lstatSync(current).isSymbolicLink()) {
      throw new ApiError(403, "Symbolic links are not available to repository tools.");
    }
  }
}

export function assertRegularDestination(absolute) {
  if (!existsSync(absolute)) return;
  const stats = lstatSync(absolute);
  if (stats.isSymbolicLink()) {
    throw new ApiError(403, "Symbolic links are not available to repository tools.");
  }
  if (!stats.isFile()) {
    throw new ApiError(403, "Only regular text files can be modified.");
  }
}

export async function assertNoSymlinkSegmentsAsync(root, relative) {
  let current = root;
  for (const segment of relative.split("/")) {
    current = path.join(current, segment);
    let stats;
    try {
      stats = await fsPromises.lstat(current);
    } catch (error) {
      if (isFsErrorCode(error, "ENOENT")) return;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new ApiError(403, "Symbolic links are not available to repository tools.");
    }
  }
}

export async function assertRegularDestinationAsync(absolute) {
  let stats;
  try {
    stats = await fsPromises.lstat(absolute);
  } catch (error) {
    if (isFsErrorCode(error, "ENOENT")) return;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new ApiError(403, "Symbolic links are not available to repository tools.");
  }
  if (!stats.isFile()) {
    throw new ApiError(403, "Only regular text files can be modified.");
  }
}

export async function readTextFileIfPresent(absolute) {
  try {
    return await fsPromises.readFile(absolute, "utf8");
  } catch (error) {
    if (isFsErrorCode(error, "ENOENT")) return "";
    throw error;
  }
}

export function isFsErrorCode(error, code) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === code,
  );
}

export function isIgnoredPath(relative, leaf) {
  const normalized = relative.replaceAll("\\", "/");
  if (blockedFiles.has(leaf) || leaf.startsWith(".env")) return true;
  return [...ignoredSegments].some(
    (segment) =>
      normalized === segment ||
      normalized.startsWith(`${segment}/`) ||
      normalized.includes(`/${segment}/`),
  );
}

export function isTextFile(relative) {
  const lower = relative.toLowerCase();
  const base = path.posix.basename(lower);
  if (base === ".env.example") return true;
  return textExtensions.has(path.posix.extname(lower));
}

export function isEditablePath(relative) {
  const normalized = relative.replaceAll("\\", "/");
  return (
    isTextFile(normalized) &&
    !blockedFiles.has(path.posix.basename(normalized)) &&
    !normalized
      .split("/")
      .some((segment) => ignoredSegments.has(segment) || segment.startsWith(".env"))
  );
}

export function hashContent(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function diffStats(previousContent, nextContent) {
  if (previousContent === nextContent) return { additions: 0, deletions: 0 };
  const previousLines = previousContent ? previousContent.split(/\r?\n/) : [];
  const nextLines = nextContent ? nextContent.split(/\r?\n/) : [];
  const counts = new Map();
  for (const line of previousLines) counts.set(line, (counts.get(line) || 0) + 1);
  let common = 0;
  for (const line of nextLines) {
    const count = counts.get(line) || 0;
    if (count > 0) {
      common += 1;
      counts.set(line, count - 1);
    }
  }
  return {
    additions: Math.max(0, nextLines.length - common),
    deletions: Math.max(0, previousLines.length - common),
  };
}

export function publicProposal(proposal) {
  return {
    id: proposal.id,
    createdAt: proposal.createdAt,
    status: proposal.status || "pending",
    expiresAt: proposal.expiresAt || null,
    approvedBy: proposal.approvedBy || null,
    approvedAt: proposal.approvedAt || null,
    appliedAt: proposal.appliedAt || null,
    rejectedAt: proposal.rejectedAt || null,
    files: proposal.files.map((file) => ({
      path: file.path,
      content: file.content,
      baselineHash: file.baselineHash,
      resultHash: file.resultHash,
      additions: file.additions,
      deletions: file.deletions,
    })),
  };
}

export function restoreTransaction(entries) {
  for (const entry of entries) {
    try {
      if (entry.existed && existsSync(entry.backup)) {
        mkdirSync(path.dirname(entry.destination), { recursive: true });
        copyFileSync(entry.backup, entry.destination);
      } else if (!entry.existed && existsSync(entry.destination)) {
        unlinkSync(entry.destination);
      }
    } catch {
      // Recovery continues so one damaged entry does not block the others.
    }
  }
}

export function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

export function toPosix(value) {
  return value.replaceAll("\\", "/");
}
