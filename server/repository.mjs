import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { ApiError } from "./database.mjs";

const ignoredSegments = new Set([
  ".git",
  ".idea",
  ".next",
  ".vite",
  "dist",
  "node_modules",
  "server/data",
]);

const blockedFiles = new Set([
  ".env",
  ".env.local",
  ".env.production",
  "package-lock.json",
]);

const textExtensions = new Set([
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

const maxFileBytes = 512 * 1024;
const maxProposalFiles = 20;
const defaultMaxFileCount = 1_000;
const defaultMaxRepositoryBytes = 50 * 1024 * 1024;
const proposalLifetimeMs = 24 * 60 * 60 * 1000;
const maxTreeEntries = 800;
const maxTreeDepth = 8;
const maxCachedDirectories = 5_000;

export class RepositoryService {
  constructor(rootDirectory, proposalStore = null, options = {}) {
    if (!rootDirectory || !existsSync(rootDirectory)) {
      throw new Error("The repository root does not exist.");
    }
    this.root = path.resolve(rootDirectory);
    this.proposals = new Map();
    this.proposalStore = proposalStore;
    this.renameFile = options.renameFile || renameSync;
    this.maxFileCount = clampInteger(
      options.maxFileCount,
      10,
      100_000,
      defaultMaxFileCount,
    );
    this.maxRepositoryBytes = clampInteger(
      options.maxRepositoryBytes,
      1024 * 1024,
      10 * 1024 * 1024 * 1024,
      defaultMaxRepositoryBytes,
    );
    this.transactionDirectory = path.resolve(
      options.transactionDirectory ||
        path.join(path.dirname(this.root), ".tandem-transactions"),
    );
    this.treeDirectoryCache = new Map();
    this.treeInFlight = null;
    this.treeCacheGeneration = 0;
    this.treeWatcher = this.startTreeWatcher();
    this.treeCacheStats = {
      directoryReads: 0,
      cacheHits: 0,
      cacheMisses: 0,
      rebuilds: 0,
      restarts: 0,
      evictions: 0,
    };
    mkdirSync(this.transactionDirectory, { recursive: true });
    this.recoverTransactions();
  }

  startTreeWatcher() {
    try {
      const watcher = watch(
        this.root,
        { recursive: true, persistent: false },
        () => this.invalidateTreeCache(),
      );
      watcher.on("error", () => {
        if (this.treeWatcher === watcher) this.treeWatcher = null;
        watcher.close();
      });
      watcher.unref?.();
      return watcher;
    } catch {
      // The mtime cache remains a best-effort fallback on unsupported hosts.
      return null;
    }
  }

  listTree() {
    if (this.treeInFlight) return this.treeInFlight;
    this.treeInFlight = this.buildTree().finally(() => {
      this.treeInFlight = null;
    });
    return this.treeInFlight;
  }

  async buildTree() {
    const generation = this.treeCacheGeneration;
    this.treeCacheStats.rebuilds += 1;
    const files = [];
    const directories = [];
    let visited = 0;

    const walk = async (directory, depth) => {
      if (visited >= maxTreeEntries || depth > maxTreeDepth) return;
      let entries;
      try {
        entries = await this.cachedDirectoryEntries(directory);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (visited >= maxTreeEntries) break;
        const absolute = path.join(directory, entry.name);
        const relative = toPosix(path.relative(this.root, absolute));
        if (isIgnoredPath(relative, entry.name) || entry.symbolicLink) continue;
        visited += 1;
        if (entry.kind === "directory") {
          directories.push(relative);
          await walk(absolute, depth + 1);
        } else if (entry.kind === "file" && isTextFile(relative)) {
          files.push({ path: relative, size: entry.size });
        }
      }
    };

    await walk(this.root, 0);
    if (generation !== this.treeCacheGeneration) {
      this.treeCacheStats.restarts += 1;
      return this.buildTree();
    }
    return {
      files,
      directories,
      truncated: visited >= maxTreeEntries,
    };
  }

  async cachedDirectoryEntries(directory) {
    const stats = await fsPromises.stat(directory);
    const cached = this.treeDirectoryCache.get(directory);
    if (cached && cached.mtimeMs === stats.mtimeMs) {
      cached.lastUsed = Date.now();
      this.treeCacheStats.cacheHits += 1;
      return cached.entries;
    }

    this.treeCacheStats.cacheMisses += 1;
    const dirents = await fsPromises.readdir(directory, {
      withFileTypes: true,
    });
    const sorted = dirents
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
    const entries = [];
    for (const entry of sorted) {
      if (entry.isSymbolicLink()) {
        entries.push({
          name: entry.name,
          kind: "symlink",
          symbolicLink: true,
          size: 0,
        });
        continue;
      }
      if (entry.isDirectory()) {
        entries.push({
          name: entry.name,
          kind: "directory",
          symbolicLink: false,
          size: 0,
        });
        continue;
      }
      if (!entry.isFile()) continue;
      const absolute = path.join(directory, entry.name);
      const relative = toPosix(path.relative(this.root, absolute));
      let size = 0;
      if (isTextFile(relative)) {
        try {
          size = (await fsPromises.stat(absolute)).size;
        } catch {
          continue;
        }
      }
      entries.push({
        name: entry.name,
        kind: "file",
        symbolicLink: false,
        size,
      });
    }

    this.treeDirectoryCache.set(directory, {
      mtimeMs: stats.mtimeMs,
      entries,
      lastUsed: Date.now(),
    });
    this.pruneDirectoryCache();
    this.treeCacheStats.directoryReads += 1;
    return entries;
  }

  pruneDirectoryCache() {
    if (this.treeDirectoryCache.size <= maxCachedDirectories) return;
    const removable = [...this.treeDirectoryCache.entries()]
      .sort((left, right) => left[1].lastUsed - right[1].lastUsed)
      .slice(0, this.treeDirectoryCache.size - maxCachedDirectories);
    for (const [directory] of removable) {
      this.treeDirectoryCache.delete(directory);
      this.treeCacheStats.evictions += 1;
    }
  }

  getTreeCacheStats() {
    return { ...this.treeCacheStats, size: this.treeDirectoryCache.size };
  }

  invalidateTreeCache() {
    this.treeCacheGeneration += 1;
    this.treeDirectoryCache.clear();
  }

  close() {
    this.treeWatcher?.close();
    this.treeWatcher = null;
    this.treeDirectoryCache.clear();
  }

  async readFile(relativePath) {
    const safePath = this.resolveSafePath(relativePath);
    await assertNoSymlinkSegmentsAsync(this.root, safePath.relative);
    if (!safePath.absolute) {
      throw new ApiError(404, "Repository file not found.");
    }
    if (!isTextFile(safePath.relative)) {
      throw new ApiError(415, "Only text repository files can be read.");
    }
    let stats;
    try {
      stats = await fsPromises.stat(safePath.absolute);
    } catch (error) {
      if (isFsErrorCode(error, "ENOENT")) {
        throw new ApiError(404, "Repository file not found.");
      }
      throw error;
    }
    if (!stats.isFile()) throw new ApiError(400, "The path is not a file.");
    if (stats.size > maxFileBytes) {
      throw new ApiError(413, "The repository file is too large to read.");
    }
    const content = await fsPromises.readFile(safePath.absolute, "utf8");
    return {
      path: safePath.relative,
      content,
      size: stats.size,
      updatedAt: stats.mtime.toISOString(),
    };
  }

  async search(query, limit = 30) {
    if (typeof query !== "string" || query.trim().length < 2) {
      throw new ApiError(400, "Search requires at least two characters.");
    }
    const needle = query.trim().toLowerCase().slice(0, 200);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
    const results = [];
    const tree = await this.listTree();

    for (const file of tree.files) {
      if (results.length >= safeLimit) break;
      const absolute = path.join(this.root, file.path);
      let content;
      try {
        const stats = await fsPromises.stat(absolute);
        if (!stats.isFile() || stats.size > maxFileBytes) continue;
        content = await fsPromises.readFile(absolute, "utf8");
      } catch {
        continue;
      }
      if (content.includes("\0")) continue;
      const lines = content.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const column = lines[index].toLowerCase().indexOf(needle);
        if (column === -1) continue;
        results.push({
          path: file.path,
          line: index + 1,
          column: column + 1,
          preview: lines[index].trim().slice(0, 240),
        });
        if (results.length >= safeLimit) break;
      }
    }

    return { query: needle, results, truncated: results.length >= safeLimit };
  }

  async getQuota() {
    const usage = await this.measureRepository();
    return {
      maxFiles: this.maxFileCount,
      maxBytes: this.maxRepositoryBytes,
      fileCount: usage.fileCount,
      totalBytes: usage.totalBytes,
      remainingFiles: Math.max(0, this.maxFileCount - usage.fileCount),
      remainingBytes: Math.max(0, this.maxRepositoryBytes - usage.totalBytes),
      exceeded:
        usage.fileCount > this.maxFileCount ||
        usage.totalBytes > this.maxRepositoryBytes,
    };
  }

  async proposeFiles(workspaceId, inputFiles) {
    assertWorkspace(workspaceId);
    if (!Array.isArray(inputFiles) || inputFiles.length === 0) {
      throw new ApiError(400, "A proposal must include at least one file.");
    }
    if (inputFiles.length > maxProposalFiles) {
      throw new ApiError(400, `A proposal can include at most ${maxProposalFiles} files.`);
    }

    const seen = new Set();
    const quota = await this.getQuota();
    if (quota.exceeded) {
      throw new ApiError(
        507,
        "The workspace repository quota is exhausted. Remove files before creating another proposal.",
        quota,
      );
    }
    const files = [];
    for (let index = 0; index < inputFiles.length; index += 1) {
      const file = inputFiles[index];
      const safePath = this.resolveSafePath(file?.path);
      if (seen.has(safePath.relative)) {
        throw new ApiError(400, `Duplicate proposal path: ${safePath.relative}`);
      }
      seen.add(safePath.relative);
      if (!isEditablePath(safePath.relative)) {
        throw new ApiError(403, `The file is protected from agent edits: ${safePath.relative}`);
      }
      if (typeof file?.content !== "string") {
        throw new ApiError(400, `Proposal file ${index + 1} has no text content.`);
      }
      if (Buffer.byteLength(file.content, "utf8") > maxFileBytes) {
        throw new ApiError(413, `Proposal file is too large: ${safePath.relative}`);
      }

      await assertNoSymlinkSegmentsAsync(this.root, safePath.relative);
      await assertRegularDestinationAsync(safePath.absolute);
      const previousContent = await readTextFileIfPresent(safePath.absolute);
      const baselineHash = hashContent(previousContent);
      if (
        typeof file.expectedHash === "string" &&
        file.expectedHash !== baselineHash
      ) {
        throw new ApiError(409, `The file changed before the proposal was created: ${safePath.relative}`, {
          path: safePath.relative,
          currentHash: baselineHash,
        });
      }

      files.push({
        path: safePath.relative,
        content: file.content,
        previousContent,
        baselineHash,
        resultHash: hashContent(file.content),
        ...diffStats(previousContent, file.content),
      });
    }
    await this.assertQuotaForProposal(files, quota);

    const proposal = {
      id: randomUUID(),
      workspaceId,
      files,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + proposalLifetimeMs).toISOString(),
      status: "pending",
    };
    this.saveProposal(proposal);
    return publicProposal(proposal);
  }

  getProposal(workspaceId, proposalId, options = {}) {
    assertWorkspace(workspaceId);
    const proposal = this.requireProposal(workspaceId, proposalId, options);
    return publicProposal(proposal);
  }

  applyProposal(workspaceId, proposalId, approval) {
    assertWorkspace(workspaceId);
    const approved =
      approval === true ||
      (approval &&
        typeof approval === "object" &&
        approval.approved === true);
    if (approved !== true) {
      throw new ApiError(403, "The proposal must be explicitly approved before it can be applied.");
    }
    const approvedBy =
      approval && typeof approval === "object"
        ? approval.approvedBy
        : undefined;
    const requestId =
      approval && typeof approval === "object"
        ? approval.requestId
        : undefined;
    let proposal = this.requireProposal(workspaceId, proposalId, { requestId });
    if (proposal.status !== "pending") {
      throw new ApiError(
        409,
        `The proposal cannot be applied because its status is ${proposal.status}.`,
      );
    }

    if (this.proposalStore?.markRepositoryProposal) {
      proposal = this.proposalStore.markRepositoryProposal(
        workspaceId,
        proposalId,
        {
          status: "applying",
          approvedBy,
          fromStatuses: ["pending"],
        },
      );
    } else {
      proposal = { ...proposal, status: "applying", approvedBy };
      this.proposals.set(proposal.id, proposal);
    }

    const transactionId = randomUUID();
    const transactionDirectory = path.join(
      this.transactionDirectory,
      transactionId,
    );
    mkdirSync(transactionDirectory, { recursive: true });
    const entries = proposal.files.map((file, index) => {
      const safePath = this.resolveSafePath(file.path);
      return {
        path: file.path,
        destination: safePath.absolute,
        staged: path.join(transactionDirectory, `${index}.staged`),
        backup: path.join(transactionDirectory, `${index}.backup`),
        existed: existsSync(safePath.absolute),
      };
    });
    const journalPath = path.join(
      this.transactionDirectory,
      `${transactionId}.json`,
    );
    let filesCommitted = false;

    try {
      for (const file of proposal.files) {
        const safePath = this.resolveSafePath(file.path);
        assertNoSymlinkSegments(this.root, safePath.relative);
        assertRegularDestination(safePath.absolute);
        const current = existsSync(safePath.absolute)
          ? readFileSync(safePath.absolute, "utf8")
          : "";
        if (hashContent(current) !== file.baselineHash) {
          throw new ApiError(409, `The file changed before approval: ${file.path}`, {
            path: file.path,
          });
        }
      }

      for (let index = 0; index < proposal.files.length; index += 1) {
        const file = proposal.files[index];
        const entry = entries[index];
        mkdirSync(path.dirname(entry.destination), { recursive: true });
        writeFileSync(entry.staged, file.content, "utf8");
        if (entry.existed) copyFileSync(entry.destination, entry.backup);
      }
      writeFileSync(
        journalPath,
        JSON.stringify({
          id: transactionId,
          workspaceId,
          proposalId: proposal.id,
          approvedBy: approvedBy || null,
          phase: "prepared",
          entries,
        }),
        "utf8",
      );
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        this.renameFile(entry.staged, entry.destination, {
          index,
          path: entry.path,
        });
      }
      filesCommitted = true;
      this.invalidateTreeCache();
      writeFileSync(
        journalPath,
        JSON.stringify({
          id: transactionId,
          workspaceId,
          proposalId: proposal.id,
          approvedBy: approvedBy || null,
          phase: "committed",
          entries,
        }),
        "utf8",
      );

      if (this.proposalStore?.markRepositoryProposal) {
        proposal = this.proposalStore.markRepositoryProposal(
          workspaceId,
          proposal.id,
          {
            status: "applied",
            approvedBy,
            fromStatuses: ["applying"],
            audit: {
              action: "repository.proposal_applied",
              actorUserId: approvedBy,
              requestId,
              metadata: { fileCount: proposal.files.length },
            },
          },
        );
      } else {
        proposal = {
          ...proposal,
          status: "applied",
          appliedAt: new Date().toISOString(),
        };
        this.proposals.set(proposal.id, proposal);
      }
    } catch (error) {
      if (!filesCommitted) {
        this.invalidateTreeCache();
        restoreTransaction(entries);
        rmSync(transactionDirectory, { recursive: true, force: true });
        rmSync(journalPath, { force: true });
        if (this.proposalStore?.markRepositoryProposal) {
          try {
            this.proposalStore.markRepositoryProposal(workspaceId, proposal.id, {
              status: "failed",
              approvedBy,
              fromStatuses: ["applying"],
              audit: {
                action: "repository.proposal_failed",
                actorUserId: approvedBy,
                requestId,
                metadata: {
                  fileCount: proposal.files.length,
                  reason:
                    error instanceof Error
                      ? error.message
                      : "The proposal apply operation failed.",
                },
              },
            });
          } catch {
            // The committed filesystem journal remains the source for operator recovery.
          }
        } else {
          this.proposals.set(proposal.id, {
            ...proposal,
            status: "failed",
            approvedBy,
          });
        }
      }
      throw error;
    }

    try {
      rmSync(transactionDirectory, { recursive: true, force: true });
      rmSync(journalPath, { force: true });
    } catch {
      // A committed journal is safe to leave behind. Startup recovery makes the
      // database status idempotent and then retries cleanup.
    }

    return {
      id: proposal.id,
      appliedAt: proposal.appliedAt || new Date().toISOString(),
      files: proposal.files.map((file) => ({
        path: file.path,
        additions: file.additions,
        deletions: file.deletions,
      })),
    };
  }

  listProposals(workspaceId, options = {}) {
    assertWorkspace(workspaceId);
    if (this.proposalStore?.listRepositoryProposals) {
      return this.proposalStore.listRepositoryProposals(
        workspaceId,
        50,
        options,
      );
    }
    return Array.from(this.proposals.values())
      .filter((proposal) => proposal.workspaceId === workspaceId)
      .map((proposal) => ({
        ...proposal,
        fileCount: proposal.files.length,
      }));
  }

  rejectProposal(workspaceId, proposalId, actor = {}) {
    assertWorkspace(workspaceId);
    const actorRecord =
      actor && typeof actor === "object"
        ? /** @type {{ approvedBy?: string; actorUserId?: string; requestId?: string }} */ (
            actor
          )
        : null;
    const approvedBy =
      typeof actor === "string"
        ? actor
        : actorRecord?.approvedBy || actorRecord?.actorUserId;
    const requestId = actorRecord?.requestId;
    const proposal = this.requireProposal(workspaceId, proposalId, { requestId });
    if (this.proposalStore?.markRepositoryProposal) {
      return this.proposalStore.markRepositoryProposal(workspaceId, proposalId, {
        status: "rejected",
        approvedBy,
        fromStatuses: ["pending"],
        audit: {
          action: "repository.proposal_rejected",
          actorUserId: approvedBy,
          requestId,
          metadata: { fileCount: proposal.files.length },
        },
      });
    }
    this.proposals.delete(proposalId);
    return { id: proposalId, status: "rejected" };
  }

  resolveSafePath(relativePath) {
    if (typeof relativePath !== "string" || !relativePath.trim()) {
      throw new ApiError(400, "A repository path is required.");
    }
    const normalizedInput = relativePath.replaceAll("\\", "/").trim();
    if (
      normalizedInput.startsWith("/") ||
      /^[a-zA-Z]:/.test(normalizedInput) ||
      normalizedInput.includes("\0")
    ) {
      throw new ApiError(400, "The repository path must be relative.");
    }
    const normalized = path.posix.normalize(normalizedInput);
    const segments = normalized.split("/");
    if (
      normalized === "." ||
      normalized.startsWith("../") ||
      segments.some((segment) => segment === "..")
    ) {
      throw new ApiError(400, "The repository path escapes the workspace.");
    }
    if (isIgnoredPath(normalized, segments.at(-1) || "")) {
      throw new ApiError(403, "The repository path is protected.");
    }
    const absolute = path.resolve(this.root, ...segments);
    const relativeToRoot = path.relative(this.root, absolute);
    if (
      relativeToRoot.startsWith("..") ||
      path.isAbsolute(relativeToRoot)
    ) {
      throw new ApiError(400, "The repository path escapes the workspace.");
    }
    return { absolute, relative: toPosix(relativeToRoot) };
  }

  requireProposal(workspaceId, proposalId, options = {}) {
    if (typeof proposalId !== "string" || !proposalId) {
      throw new ApiError(400, "A proposal identifier is required.");
    }
    const proposal = this.readProposal(workspaceId, proposalId, options);
    if (!proposal || proposal.workspaceId !== workspaceId) {
      throw new ApiError(404, "Repository proposal not found.");
    }
    if (proposal.status === "expired") {
      throw new ApiError(410, "The repository proposal has expired.");
    }
    if (
      proposal.status === "pending" &&
      proposal.expiresAt &&
      Date.parse(proposal.expiresAt) <= Date.now()
    ) {
      if (this.proposalStore?.markRepositoryProposal) {
        this.proposalStore.markRepositoryProposal(workspaceId, proposalId, {
          status: "expired",
          audit: {
            action: "repository.proposal_expired",
            actorUserId: options.actorUserId,
            requestId: options.requestId,
            metadata: {
              expiresAt: proposal.expiresAt,
              source: "proposal_validation",
            },
          },
        });
      } else {
        this.proposals.set(proposalId, { ...proposal, status: "expired" });
      }
      throw new ApiError(410, "The repository proposal has expired.");
    }
    return proposal;
  }

  saveProposal(proposal) {
    if (this.proposalStore) {
      this.proposalStore.saveRepositoryProposal(proposal.workspaceId, proposal);
      return;
    }
    this.proposals.set(proposal.id, proposal);
  }

  readProposal(workspaceId, proposalId, options = {}) {
    if (this.proposalStore) {
      return this.proposalStore.getRepositoryProposal(
        workspaceId,
        proposalId,
        options,
      );
    }
    return this.proposals.get(proposalId) || null;
  }

  deleteProposal(workspaceId, proposalId) {
    if (this.proposalStore) {
      this.proposalStore.deleteRepositoryProposal(workspaceId, proposalId);
      return;
    }
    this.proposals.delete(proposalId);
  }

  async measureRepository() {
    let fileCount = 0;
    let totalBytes = 0;
    const walk = async (directory) => {
      const entries = await fsPromises.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        const relative = toPosix(path.relative(this.root, absolute));
        if (isIgnoredPath(relative, entry.name)) continue;
        let stats;
        try {
          stats = await fsPromises.lstat(absolute);
        } catch {
          continue;
        }
        if (stats.isSymbolicLink()) continue;
        if (stats.isDirectory()) {
          await walk(absolute);
          continue;
        }
        if (!stats.isFile() || !isTextFile(relative)) continue;
        fileCount += 1;
        totalBytes += stats.size;
      }
    };
    await walk(this.root);
    return { fileCount, totalBytes };
  }

  async computeBaseline() {
    const entries = [];
    let totalBytes = 0;
    const walk = async (directory) => {
      const dirents = await fsPromises.readdir(directory, {
        withFileTypes: true,
      });
      for (const entry of dirents) {
        const absolute = path.join(directory, entry.name);
        const relative = toPosix(path.relative(this.root, absolute));
        if (isIgnoredPath(relative, entry.name)) continue;
        const stats = await fsPromises.lstat(absolute);
        if (stats.isSymbolicLink()) continue;
        if (stats.isDirectory()) {
          await walk(absolute);
          continue;
        }
        if (!stats.isFile() || !isTextFile(relative)) continue;
        if (entries.length >= this.maxFileCount) {
          throw new ApiError(
            507,
            "The repository exceeds its file-count quota during baseline hashing.",
          );
        }
        totalBytes += stats.size;
        if (totalBytes > this.maxRepositoryBytes) {
          throw new ApiError(
            507,
            "The repository exceeds its storage quota during baseline hashing.",
          );
        }
        const content = await fsPromises.readFile(absolute);
        entries.push({
          path: relative,
          hash: createHash("sha256").update(content).digest("hex"),
        });
      }
    };
    await walk(this.root);
    entries.sort((left, right) => left.path.localeCompare(right.path));
    const digest = createHash("sha256");
    for (const entry of entries) {
      digest.update(entry.path);
      digest.update("\0");
      digest.update(entry.hash);
      digest.update("\n");
    }
    return {
      hash: digest.digest("hex"),
      fileCount: entries.length,
      totalBytes,
    };
  }

  async assertQuotaForProposal(files, quota) {
    let projectedFiles = quota.fileCount;
    let projectedBytes = quota.totalBytes;
    for (const file of files) {
      const absolute = path.resolve(this.root, ...file.path.split("/"));
      let existing = null;
      try {
        existing = await fsPromises.lstat(absolute);
      } catch (error) {
        if (!isFsErrorCode(error, "ENOENT")) throw error;
      }
      if (!existing) projectedFiles += 1;
      else {
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new ApiError(403, "Only regular text files can be modified.");
        }
        projectedBytes -= existing.size;
      }
      projectedBytes += Buffer.byteLength(file.content, "utf8");
    }
    if (projectedFiles > this.maxFileCount) {
      throw new ApiError(507, "The proposal exceeds the workspace file-count quota.", {
        projectedFiles,
        maxFiles: this.maxFileCount,
      });
    }
    if (projectedBytes > this.maxRepositoryBytes) {
      throw new ApiError(507, "The proposal exceeds the workspace storage quota.", {
        projectedBytes,
        maxBytes: this.maxRepositoryBytes,
      });
    }
  }

  recoverTransactions() {
    for (const entry of readdirSync(this.transactionDirectory, {
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const journalPath = path.join(this.transactionDirectory, entry.name);
      try {
        const journal = JSON.parse(readFileSync(journalPath, "utf8"));
        const committed = journal.phase === "committed";
        if (!committed && Array.isArray(journal.entries)) {
          restoreTransaction(journal.entries);
        }
        if (
          this.proposalStore?.markRepositoryProposal &&
          typeof journal.workspaceId === "string" &&
          typeof journal.proposalId === "string"
        ) {
          this.proposalStore.markRepositoryProposal(
            journal.workspaceId,
            journal.proposalId,
            {
              status: committed ? "applied" : "failed",
              approvedBy:
                typeof journal.approvedBy === "string"
                  ? journal.approvedBy
                  : undefined,
              fromStatuses: committed
                ? ["applying", "applied"]
                : ["applying", "failed"],
            },
          );
        }
        const transactionDirectory = path.join(
          this.transactionDirectory,
          String(journal.id || ""),
        );
        rmSync(transactionDirectory, { recursive: true, force: true });
        rmSync(journalPath, { force: true });
      } catch {
        // A malformed journal or failed status update is left for operator
        // inspection and retried on the next startup.
      }
    }
  }

}

function assertWorkspace(workspaceId) {
  if (typeof workspaceId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/.test(workspaceId)) {
    throw new ApiError(400, "A valid workspace identifier is required.");
  }
}

function assertNoSymlinkSegments(root, relative) {
  let current = root;
  for (const segment of relative.split("/")) {
    current = path.join(current, segment);
    if (!existsSync(current)) return;
    if (lstatSync(current).isSymbolicLink()) {
      throw new ApiError(403, "Symbolic links are not available to repository tools.");
    }
  }
}

function assertRegularDestination(absolute) {
  if (!existsSync(absolute)) return;
  const stats = lstatSync(absolute);
  if (stats.isSymbolicLink()) {
    throw new ApiError(403, "Symbolic links are not available to repository tools.");
  }
  if (!stats.isFile()) {
    throw new ApiError(403, "Only regular text files can be modified.");
  }
}

async function assertNoSymlinkSegmentsAsync(root, relative) {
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

async function assertRegularDestinationAsync(absolute) {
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

async function readTextFileIfPresent(absolute) {
  try {
    return await fsPromises.readFile(absolute, "utf8");
  } catch (error) {
    if (isFsErrorCode(error, "ENOENT")) return "";
    throw error;
  }
}

/**
 * @param {unknown} error
 * @param {string} code
 */
function isFsErrorCode(error, code) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === code,
  );
}

function isIgnoredPath(relative, leaf) {
  const normalized = relative.replaceAll("\\", "/");
  if (blockedFiles.has(leaf) || leaf.startsWith(".env")) return true;
  return [...ignoredSegments].some(
    (segment) =>
      normalized === segment ||
      normalized.startsWith(`${segment}/`) ||
      normalized.includes(`/${segment}/`),
  );
}

function isTextFile(relative) {
  const lower = relative.toLowerCase();
  const base = path.posix.basename(lower);
  if (base === ".env.example") return true;
  return textExtensions.has(path.posix.extname(lower));
}

function isEditablePath(relative) {
  const normalized = relative.replaceAll("\\", "/");
  return (
    isTextFile(normalized) &&
    !blockedFiles.has(path.posix.basename(normalized)) &&
    !normalized
      .split("/")
      .some((segment) => ignoredSegments.has(segment) || segment.startsWith(".env"))
  );
}

function hashContent(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function diffStats(previousContent, nextContent) {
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

function publicProposal(proposal) {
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

function restoreTransaction(entries) {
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

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function toPosix(value) {
  return value.replaceAll("\\", "/");
}
