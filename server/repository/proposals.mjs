import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ApiError } from "../database.mjs";
import { assertNoSymlinkSegments, assertNoSymlinkSegmentsAsync, assertRegularDestination, assertRegularDestinationAsync, assertWorkspace, diffStats, hashContent, isEditablePath, maxFileBytes, maxProposalFiles, proposalLifetimeMs, publicProposal, readTextFileIfPresent, restoreTransaction } from "./shared.mjs";

export async function implProposeFiles(self, workspaceId, inputFiles) {
    assertWorkspace(workspaceId);
    if (!Array.isArray(inputFiles) || inputFiles.length === 0) {
      throw new ApiError(400, "A proposal must include at least one file.");
    }
    if (inputFiles.length > maxProposalFiles) {
      throw new ApiError(400, `A proposal can include at most ${maxProposalFiles} files.`);
    }

    const seen = new Set();
    const quota = await self.getQuota();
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
      const safePath = self.resolveSafePath(file?.path);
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

      await assertNoSymlinkSegmentsAsync(self.root, safePath.relative);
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
    await self.assertQuotaForProposal(files, quota);

    const proposal = {
      id: randomUUID(),
      workspaceId,
      files,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + proposalLifetimeMs).toISOString(),
      status: "pending",
    };
    self.saveProposal(proposal);
    return publicProposal(proposal);
  }

export function implGetProposal(self, workspaceId, proposalId, options = {}) {
    assertWorkspace(workspaceId);
    const proposal = self.requireProposal(workspaceId, proposalId, options);
    return publicProposal(proposal);
  }

export function implApplyProposal(self, workspaceId, proposalId, approval) {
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
    let proposal = self.requireProposal(workspaceId, proposalId, { requestId });
    if (proposal.status !== "pending") {
      throw new ApiError(
        409,
        `The proposal cannot be applied because its status is ${proposal.status}.`,
      );
    }

    if (self.proposalStore?.markRepositoryProposal) {
      proposal = self.proposalStore.markRepositoryProposal(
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
      self.proposals.set(proposal.id, proposal);
    }

    const transactionId = randomUUID();
    const transactionDirectory = path.join(
      self.transactionDirectory,
      transactionId,
    );
    mkdirSync(transactionDirectory, { recursive: true });
    const entries = proposal.files.map((file, index) => {
      const safePath = self.resolveSafePath(file.path);
      return {
        path: file.path,
        destination: safePath.absolute,
        staged: path.join(transactionDirectory, `${index}.staged`),
        backup: path.join(transactionDirectory, `${index}.backup`),
        existed: existsSync(safePath.absolute),
      };
    });
    const journalPath = path.join(
      self.transactionDirectory,
      `${transactionId}.json`,
    );
    let filesCommitted = false;

    try {
      for (const file of proposal.files) {
        const safePath = self.resolveSafePath(file.path);
        assertNoSymlinkSegments(self.root, safePath.relative);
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
        self.renameFile(entry.staged, entry.destination, {
          index,
          path: entry.path,
        });
      }
      filesCommitted = true;
      self.invalidateTreeCache();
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

      if (self.proposalStore?.markRepositoryProposal) {
        proposal = self.proposalStore.markRepositoryProposal(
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
        self.proposals.set(proposal.id, proposal);
      }
    } catch (error) {
      if (!filesCommitted) {
        self.invalidateTreeCache();
        restoreTransaction(entries);
        rmSync(transactionDirectory, { recursive: true, force: true });
        rmSync(journalPath, { force: true });
        if (self.proposalStore?.markRepositoryProposal) {
          try {
            self.proposalStore.markRepositoryProposal(workspaceId, proposal.id, {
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
          self.proposals.set(proposal.id, {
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

export function implListProposals(self, workspaceId, options = {}) {
    assertWorkspace(workspaceId);
    if (self.proposalStore?.listRepositoryProposals) {
      return self.proposalStore.listRepositoryProposals(
        workspaceId,
        50,
        options,
      );
    }
    return Array.from(self.proposals.values())
      .filter((proposal) => proposal.workspaceId === workspaceId)
      .map((proposal) => ({
        ...proposal,
        fileCount: proposal.files.length,
      }));
  }

export function implRejectProposal(self, workspaceId, proposalId, actor = {}) {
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
    const proposal = self.requireProposal(workspaceId, proposalId, { requestId });
    if (self.proposalStore?.markRepositoryProposal) {
      return self.proposalStore.markRepositoryProposal(workspaceId, proposalId, {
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
    self.proposals.delete(proposalId);
    return { id: proposalId, status: "rejected" };
  }

export function implRequireProposal(self, workspaceId, proposalId, options = {}) {
    if (typeof proposalId !== "string" || !proposalId) {
      throw new ApiError(400, "A proposal identifier is required.");
    }
    const proposal = self.readProposal(workspaceId, proposalId, options);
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
      if (self.proposalStore?.markRepositoryProposal) {
        self.proposalStore.markRepositoryProposal(workspaceId, proposalId, {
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
        self.proposals.set(proposalId, { ...proposal, status: "expired" });
      }
      throw new ApiError(410, "The repository proposal has expired.");
    }
    return proposal;
  }

export function implSaveProposal(self, proposal) {
    if (self.proposalStore) {
      self.proposalStore.saveRepositoryProposal(proposal.workspaceId, proposal);
      return;
    }
    self.proposals.set(proposal.id, proposal);
  }

export function implReadProposal(self, workspaceId, proposalId, options = {}) {
    if (self.proposalStore) {
      return self.proposalStore.getRepositoryProposal(
        workspaceId,
        proposalId,
        options,
      );
    }
    return self.proposals.get(proposalId) || null;
  }

export function implDeleteProposal(self, workspaceId, proposalId) {
    if (self.proposalStore) {
      self.proposalStore.deleteRepositoryProposal(workspaceId, proposalId);
      return;
    }
    self.proposals.delete(proposalId);
  }

export function implRecoverTransactions(self) {
    for (const entry of readdirSync(self.transactionDirectory, {
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const journalPath = path.join(self.transactionDirectory, entry.name);
      try {
        const journal = JSON.parse(readFileSync(journalPath, "utf8"));
        const committed = journal.phase === "committed";
        if (!committed && Array.isArray(journal.entries)) {
          restoreTransaction(journal.entries);
        }
        if (
          self.proposalStore?.markRepositoryProposal &&
          typeof journal.workspaceId === "string" &&
          typeof journal.proposalId === "string"
        ) {
          self.proposalStore.markRepositoryProposal(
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
          self.transactionDirectory,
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
