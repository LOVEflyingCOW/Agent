import { createHash } from "node:crypto";
import { promises as fsPromises, watch } from "node:fs";
import path from "node:path";
import { ApiError } from "../database.mjs";
import { assertNoSymlinkSegmentsAsync, isFsErrorCode, isIgnoredPath, isTextFile, maxCachedDirectories, maxFileBytes, maxTreeDepth, maxTreeEntries, toPosix } from "./shared.mjs";

export function implStartTreeWatcher(self) {
    try {
      const watcher = watch(
        self.root,
        { recursive: true, persistent: false },
        () => self.invalidateTreeCache(),
      );
      watcher.on("error", () => {
        if (self.treeWatcher === watcher) self.treeWatcher = null;
        watcher.close();
      });
      watcher.unref?.();
      return watcher;
    } catch {
      // The mtime cache remains a best-effort fallback on unsupported hosts.
      return null;
    }
  }

export function implListTree(self) {
    if (self.treeInFlight) return self.treeInFlight;
    self.treeInFlight = self.buildTree().finally(() => {
      self.treeInFlight = null;
    });
    return self.treeInFlight;
  }

export async function implBuildTree(self) {
    const generation = self.treeCacheGeneration;
    self.treeCacheStats.rebuilds += 1;
    const files = [];
    const directories = [];
    let visited = 0;

    const walk = async (directory, depth) => {
      if (visited >= maxTreeEntries || depth > maxTreeDepth) return;
      let entries;
      try {
        entries = await self.cachedDirectoryEntries(directory);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (visited >= maxTreeEntries) break;
        const absolute = path.join(directory, entry.name);
        const relative = toPosix(path.relative(self.root, absolute));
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

    await walk(self.root, 0);
    if (generation !== self.treeCacheGeneration) {
      self.treeCacheStats.restarts += 1;
      return self.buildTree();
    }
    return {
      files,
      directories,
      truncated: visited >= maxTreeEntries,
    };
  }

export async function implCachedDirectoryEntries(self, directory) {
    const stats = await fsPromises.stat(directory);
    const cached = self.treeDirectoryCache.get(directory);
    if (cached && cached.mtimeMs === stats.mtimeMs) {
      cached.lastUsed = Date.now();
      self.treeCacheStats.cacheHits += 1;
      return cached.entries;
    }

    self.treeCacheStats.cacheMisses += 1;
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
      const relative = toPosix(path.relative(self.root, absolute));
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

    self.treeDirectoryCache.set(directory, {
      mtimeMs: stats.mtimeMs,
      entries,
      lastUsed: Date.now(),
    });
    self.pruneDirectoryCache();
    self.treeCacheStats.directoryReads += 1;
    return entries;
  }

export function implPruneDirectoryCache(self) {
    if (self.treeDirectoryCache.size <= maxCachedDirectories) return;
    const removable = [...self.treeDirectoryCache.entries()]
      .sort((left, right) => left[1].lastUsed - right[1].lastUsed)
      .slice(0, self.treeDirectoryCache.size - maxCachedDirectories);
    for (const [directory] of removable) {
      self.treeDirectoryCache.delete(directory);
      self.treeCacheStats.evictions += 1;
    }
  }

export function implGetTreeCacheStats(self) {
    return { ...self.treeCacheStats, size: self.treeDirectoryCache.size };
  }

export function implInvalidateTreeCache(self) {
    self.treeCacheGeneration += 1;
    self.treeDirectoryCache.clear();
  }

export function implClose(self) {
    self.treeWatcher?.close();
    self.treeWatcher = null;
    self.treeDirectoryCache.clear();
  }

export async function implReadFile(self, relativePath) {
    const safePath = self.resolveSafePath(relativePath);
    await assertNoSymlinkSegmentsAsync(self.root, safePath.relative);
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

export async function implSearch(self, query, limit = 30) {
    if (typeof query !== "string" || query.trim().length < 2) {
      throw new ApiError(400, "Search requires at least two characters.");
    }
    const needle = query.trim().toLowerCase().slice(0, 200);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
    const results = [];
    const tree = await self.listTree();

    for (const file of tree.files) {
      if (results.length >= safeLimit) break;
      const absolute = path.join(self.root, file.path);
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

export async function implGetQuota(self) {
    const usage = await self.measureRepository();
    return {
      maxFiles: self.maxFileCount,
      maxBytes: self.maxRepositoryBytes,
      fileCount: usage.fileCount,
      totalBytes: usage.totalBytes,
      remainingFiles: Math.max(0, self.maxFileCount - usage.fileCount),
      remainingBytes: Math.max(0, self.maxRepositoryBytes - usage.totalBytes),
      exceeded:
        usage.fileCount > self.maxFileCount ||
        usage.totalBytes > self.maxRepositoryBytes,
    };
  }

export function implResolveSafePath(self, relativePath) {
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
    const absolute = path.resolve(self.root, ...segments);
    const relativeToRoot = path.relative(self.root, absolute);
    if (
      relativeToRoot.startsWith("..") ||
      path.isAbsolute(relativeToRoot)
    ) {
      throw new ApiError(400, "The repository path escapes the workspace.");
    }
    return { absolute, relative: toPosix(relativeToRoot) };
  }

export async function implMeasureRepository(self) {
    let fileCount = 0;
    let totalBytes = 0;
    const walk = async (directory) => {
      const entries = await fsPromises.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        const relative = toPosix(path.relative(self.root, absolute));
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
    await walk(self.root);
    return { fileCount, totalBytes };
  }

export async function implComputeBaseline(self) {
    const entries = [];
    let totalBytes = 0;
    const walk = async (directory) => {
      const dirents = await fsPromises.readdir(directory, {
        withFileTypes: true,
      });
      for (const entry of dirents) {
        const absolute = path.join(directory, entry.name);
        const relative = toPosix(path.relative(self.root, absolute));
        if (isIgnoredPath(relative, entry.name)) continue;
        const stats = await fsPromises.lstat(absolute);
        if (stats.isSymbolicLink()) continue;
        if (stats.isDirectory()) {
          await walk(absolute);
          continue;
        }
        if (!stats.isFile() || !isTextFile(relative)) continue;
        if (entries.length >= self.maxFileCount) {
          throw new ApiError(
            507,
            "The repository exceeds its file-count quota during baseline hashing.",
          );
        }
        totalBytes += stats.size;
        if (totalBytes > self.maxRepositoryBytes) {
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
    await walk(self.root);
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

export async function implAssertQuotaForProposal(self, files, quota) {
    let projectedFiles = quota.fileCount;
    let projectedBytes = quota.totalBytes;
    for (const file of files) {
      const absolute = path.resolve(self.root, ...file.path.split("/"));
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
    if (projectedFiles > self.maxFileCount) {
      throw new ApiError(507, "The proposal exceeds the workspace file-count quota.", {
        projectedFiles,
        maxFiles: self.maxFileCount,
      });
    }
    if (projectedBytes > self.maxRepositoryBytes) {
      throw new ApiError(507, "The proposal exceeds the workspace storage quota.", {
        projectedBytes,
        maxBytes: self.maxRepositoryBytes,
      });
    }
  }
