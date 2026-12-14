import { existsSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { RepositoryService } from "./repository.mjs";

const repositoryKeyPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;

export class RepositoryManager {
  constructor({
    rootDirectory,
    dataDirectory,
    workspaceStore,
    legacyRepository = null,
    repositoryOptions = {},
  }) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.dataDirectory = path.resolve(dataDirectory);
    this.workspaceStore = workspaceStore;
    this.legacyRepository = legacyRepository;
    this.repositoryOptions = repositoryOptions;
    this.repositories = new Map();
    this.repositoryRoot = path.join(this.dataDirectory, "repositories");
    this.transactionRoot = path.join(this.dataDirectory, "transactions");
    mkdirSync(this.repositoryRoot, { recursive: true });
    mkdirSync(this.transactionRoot, { recursive: true });
  }

  getForWorkspace(workspaceId) {
    if (this.repositories.has(workspaceId)) {
      return this.repositories.get(workspaceId);
    }
    const workspace = this.workspaceStore.get(workspaceId);
    if (!workspace) return null;

    let service;
    if (workspace.repositoryKey === ".") {
      service =
        this.legacyRepository ||
        new RepositoryService(this.rootDirectory, this.workspaceStore, {
          ...this.repositoryOptions,
          transactionDirectory: path.join(this.transactionRoot, "legacy"),
        });
    } else {
      const key = normalizeRepositoryKey(workspace.repositoryKey);
      const repositoryRoot = path.resolve(this.repositoryRoot, key);
      if (!isWithin(this.repositoryRoot, repositoryRoot)) {
        throw new Error("The workspace repository path escaped its storage root.");
      }
      ensureDirectory(repositoryRoot);
      service = new RepositoryService(repositoryRoot, this.workspaceStore, {
        ...this.repositoryOptions,
        transactionDirectory: path.join(this.transactionRoot, key),
      });
    }
    this.repositories.set(workspaceId, service);
    return service;
  }

  close() {
    for (const repository of this.repositories.values()) {
      repository.close();
    }
    this.repositories.clear();
  }
}

function normalizeRepositoryKey(value) {
  if (typeof value !== "string" || !repositoryKeyPattern.test(value)) {
    throw new Error("The workspace repository key is invalid.");
  }
  return value;
}

function ensureDirectory(directory) {
  if (existsSync(directory)) {
    const stats = lstatSync(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("The workspace repository root is not a regular directory.");
    }
    return;
  }
  mkdirSync(directory, { recursive: true });
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
