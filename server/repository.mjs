import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import {
  clampInteger,
  defaultMaxFileCount,
  defaultMaxRepositoryBytes,
} from "./repository/shared.mjs";
import {
  implStartTreeWatcher,
  implListTree,
  implBuildTree,
  implCachedDirectoryEntries,
  implPruneDirectoryCache,
  implGetTreeCacheStats,
  implInvalidateTreeCache,
  implClose,
  implReadFile,
  implSearch,
  implGetQuota,
  implResolveSafePath,
  implMeasureRepository,
  implComputeBaseline,
  implAssertQuotaForProposal,
} from "./repository/tree.mjs";
import {
  implProposeFiles,
  implGetProposal,
  implApplyProposal,
  implListProposals,
  implRejectProposal,
  implRequireProposal,
  implSaveProposal,
  implReadProposal,
  implDeleteProposal,
  implRecoverTransactions,
} from "./repository/proposals.mjs";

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
    return implStartTreeWatcher(this);
  }

listTree() {
    return implListTree(this);
  }

async buildTree() {
    return implBuildTree(this);
  }

async cachedDirectoryEntries(directory) {
    return implCachedDirectoryEntries(this, directory);
  }

pruneDirectoryCache() {
    return implPruneDirectoryCache(this);
  }

getTreeCacheStats() {
    return implGetTreeCacheStats(this);
  }

invalidateTreeCache() {
    return implInvalidateTreeCache(this);
  }

close() {
    return implClose(this);
  }

async readFile(relativePath) {
    return implReadFile(this, relativePath);
  }

async search(query, limit = 30) {
    return implSearch(this, query, limit);
  }

async getQuota() {
    return implGetQuota(this);
  }

async proposeFiles(workspaceId, inputFiles) {
    return implProposeFiles(this, workspaceId, inputFiles);
  }

getProposal(workspaceId, proposalId, options = {}) {
    return implGetProposal(this, workspaceId, proposalId, options);
  }

applyProposal(workspaceId, proposalId, approval) {
    return implApplyProposal(this, workspaceId, proposalId, approval);
  }

listProposals(workspaceId, options = {}) {
    return implListProposals(this, workspaceId, options);
  }

rejectProposal(workspaceId, proposalId, actor = {}) {
    return implRejectProposal(this, workspaceId, proposalId, actor);
  }

resolveSafePath(relativePath) {
    return implResolveSafePath(this, relativePath);
  }

requireProposal(workspaceId, proposalId, options = {}) {
    return implRequireProposal(this, workspaceId, proposalId, options);
  }

saveProposal(proposal) {
    return implSaveProposal(this, proposal);
  }

readProposal(workspaceId, proposalId, options = {}) {
    return implReadProposal(this, workspaceId, proposalId, options);
  }

deleteProposal(workspaceId, proposalId) {
    return implDeleteProposal(this, workspaceId, proposalId);
  }

async measureRepository() {
    return implMeasureRepository(this);
  }

async computeBaseline() {
    return implComputeBaseline(this);
  }

async assertQuotaForProposal(files, quota) {
    return implAssertQuotaForProposal(this, files, quota);
  }

recoverTransactions() {
    return implRecoverTransactions(this);
  }
}
