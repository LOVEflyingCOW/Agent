import path from "node:path";
import { ApiError } from "../database.mjs";
import { requireOwner } from "../auth.mjs";
import { workflowRunStream } from "../runtime.mjs";
import { knowledgeIngestSchema, listQuerySchema, parseRequest, proposalApprovalSchema, repositoryProposalSchema, workflowRunSchema } from "../validation.mjs";
import { requireWorkspace, prepareSse, acquireStreamingAdmission, bindDisconnect, registerActiveRun, recordUsage, repositoryForRequest, applyQuotaHeaders, handleStreamingError, errorMessage, adminEmails } from "../app-support.mjs";

export function registerRunKnowledgeRoutes(router, context) {
  const { env, workspaceStore, repositoryManager, providerConfig, metrics, activeRuns, logger, semanticSearch } = context;

  router.post(
    "/workflows/:id/run",
    requireWorkspace,
    requireOwner,
    async (req, res, next) => {
      let admission = null;
      try {
        const body = parseRequest(workflowRunSchema, req.body || {});
        const workspaceId = req.workspaceAccess.workspaceId;
        const workflow = body.workflow;
        admission = acquireStreamingAdmission(
          res,
          workspaceStore,
          env,
          "workflow",
          logger,
          metrics,
        );
        const agentRun = workspaceStore.createAgentRun(workspaceId, {
          mode: providerConfig.configured ? providerConfig.mode : "demo",
          provider: providerConfig.provider,
          model: providerConfig.model,
          input: workflow.name,
        });
        const workflowRun = workspaceStore.createWorkflowRun(workspaceId, {
          workflowId: req.params.id,
          workflowName: workflow.name,
          trigger: body.trigger || workflow.trigger || "manual run",
          steps: workflow.steps,
          agentRunId: agentRun.id,
        });
        metrics.startSseStream(res, "workflow");
        prepareSse(res);
        const controller = new AbortController();
        registerActiveRun(activeRuns, agentRun.id, {
          controller,
          workspaceId,
          userId: req.auth.user.id,
          kind: "workflow",
          workflowRunId: workflowRun.id,
        });
        bindDisconnect(req, res, controller);
        let finalSteps = workflowRun.steps;
        try {
          await workflowRunStream(req.params.id, body, res, {
            env,
            signal: controller.signal,
            requestId: req.requestId,
            providerConfig,
            runId: workflowRun.id,
            agentRunId: agentRun.id,
            workspaceStore,
            workspaceId,
            repository: repositoryManager.getForWorkspace(workspaceId),
            fetchImpl: context.fetchImpl,
            timeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
            stepDelayScale: env.TANDEM_FAST_TIMING === "1" ? 0 : 1,
            onStep: ({ index, status }) => {
              finalSteps = workspaceStore.updateWorkflowStep(
                workspaceId,
                workflowRun.id,
                index,
                status,
              ).steps;
            },
            onComplete: ({ status, summary, toolCallCount = 0 }) => {
              workspaceStore.completeWorkflowRun(workspaceId, workflowRun.id, {
                status,
                result: summary,
              });
              workspaceStore.finishAgentRun(workspaceId, agentRun.id, {
                status,
                result: summary,
                toolCallCount,
              });
            },
            onUsage: (usage) =>
              recordUsage(workspaceStore, workspaceId, req.auth.user.id, usage),
          });
        } catch (error) {
          const cancelled = controller.signal.aborted;
          workspaceStore.completeWorkflowRun(workspaceId, workflowRun.id, {
            status: cancelled ? "cancelled" : "failed",
            result: errorMessage(error),
          });
          workspaceStore.finishAgentRun(workspaceId, agentRun.id, {
            status: cancelled ? "cancelled" : "failed",
            error: errorMessage(error),
          });
          throw error;
        } finally {
          activeRuns.delete(agentRun.id);
        }
        workspaceStore.recordAuditEvent({
          workspaceId,
          actorUserId: req.auth.user.id,
          action: "workflow.completed",
          resourceType: "workflow_run",
          resourceId: workflowRun.id,
          metadata: { workflowId: req.params.id, steps: finalSteps.length },
          requestId: req.requestId,
        });
      } catch (error) {
        handleStreamingError(req, res, metrics, error, next);
      } finally {
        admission?.release();
      }
    },
  );

  router.get("/workflows/:id/runs", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      runs: workspaceStore.listWorkflowRuns(
        req.workspaceAccess.workspaceId,
        req.params.id,
        query.limit,
      ),
    });
  });

  router.get("/workflow-runs", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      runs: workspaceStore.listWorkflowRuns(
        req.workspaceAccess.workspaceId,
        null,
        query.limit,
      ),
    });
  });

  router.get("/agent-runs", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    const conversationId =
      typeof req.query.conversationId === "string"
        ? req.query.conversationId.trim()
        : "";
    if (conversationId.length > 120) {
      throw new ApiError(400, "conversationId must not exceed 120 characters.");
    }
    res.json({
      runs: workspaceStore.listAgentRuns(
        req.workspaceAccess.workspaceId,
        conversationId || null,
        query.limit,
      ),
    });
  });

  router.get("/agent-runs/:runId", requireWorkspace, (req, res) => {
    const run = workspaceStore.getAgentRun(
      req.workspaceAccess.workspaceId,
      req.params.runId,
    );
    if (!run) throw new ApiError(404, "Agent run not found.");
    res.json(run);
  });

  router.post(
    "/agents/runs/:runId/cancel",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const run = activeRuns.get(req.params.runId);
      if (!run || run.workspaceId !== req.workspaceAccess.workspaceId) {
        throw new ApiError(404, "No active run matches that identifier.");
      }
      run.controller.abort();
      workspaceStore.recordAuditEvent({
        workspaceId: run.workspaceId,
        actorUserId: req.auth.user.id,
        action: "agent_run.cancel_requested",
        resourceType: "agent_run",
        resourceId: req.params.runId,
        metadata: { kind: run.kind },
        requestId: req.requestId,
      });
      res
        .status(202)
        .json({ cancellationRequested: true, runId: req.params.runId });
    },
  );

  router.post(
    "/knowledge",
    requireWorkspace,
    requireOwner,
    async (req, res) => {
      const input = parseRequest(knowledgeIngestSchema, req.body || {});
      const index = await semanticSearch.indexKnowledge(
        input.name,
        input.content,
      );
      const result = workspaceStore.ingestKnowledge(
        req.workspaceAccess.workspaceId,
        input,
        index,
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "knowledge.indexed",
        resourceType: "knowledge_item",
        resourceId: input.itemId,
        metadata: {
          chunks: result.chunks,
          embeddingProvider: result.retrieval.provider,
          fallback: result.retrieval.fallback,
        },
        requestId: req.requestId,
      });
      res.status(201).json(result);
    },
  );

  router.get("/knowledge/search", requireWorkspace, async (req, res) => {
    const query = String(req.query.q || "").trim();
    if (!query || query.length > 500) {
      throw new ApiError(
        400,
        "Search requires a query between 1 and 500 characters.",
      );
    }
    const retrieval = await semanticSearch.searchQuery(query);
    res.json({
      results: workspaceStore.searchKnowledge(
        req.workspaceAccess.workspaceId,
        query,
        req.query.limit,
        retrieval,
      ),
      retrieval: retrieval.retrieval,
    });
  });

  router.delete(
    "/knowledge/:itemId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const deleted = workspaceStore.deleteKnowledge(
        req.workspaceAccess.workspaceId,
        req.params.itemId,
      );
      if (!deleted) throw new ApiError(404, "Knowledge item not found.");
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "knowledge.deleted",
        resourceType: "knowledge_item",
        resourceId: req.params.itemId,
        requestId: req.requestId,
      });
      res.json({ deleted: true });
    },
  );

  router.get("/repository/tree", requireWorkspace, async (req, res) => {
    res.json(
      await repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).listTree(),
    );
  });

  router.get("/repository/file", requireWorkspace, async (req, res) => {
    res.json(
      await repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).readFile(String(req.query.path || "")),
    );
  });

  router.get("/repository/search", requireWorkspace, async (req, res) => {
    res.json(
      await repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).search(String(req.query.q || ""), req.query.limit),
    );
  });

  router.get("/repository/quota", requireWorkspace, async (req, res) => {
    res.json(
      await repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).getQuota(),
    );
  });

  router.get("/repository/proposals", requireWorkspace, (req, res) => {
    res.json({
      proposals: repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).listProposals(req.workspaceAccess.workspaceId, {
        requestId: req.requestId,
      }),
    });
  });

  router.post(
    "/repository/proposals",
    requireWorkspace,
    requireOwner,
    async (req, res) => {
      const input = parseRequest(repositoryProposalSchema, req.body || {});
      const repository = repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      );
      const proposal = await repository.proposeFiles(
        req.workspaceAccess.workspaceId,
        input.files,
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "repository.proposal_created",
        resourceType: "repository_proposal",
        resourceId: proposal.id,
        metadata: { fileCount: proposal.files.length },
        requestId: req.requestId,
      });
      applyQuotaHeaders(res, await repository.getQuota());
      res.status(201).json(proposal);
    },
  );

  router.get("/repository/proposals/:id", requireWorkspace, (req, res) => {
    res.json(
      repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).getProposal(req.workspaceAccess.workspaceId, req.params.id, {
        requestId: req.requestId,
      }),
    );
  });

  router.post(
    "/repository/proposals/:id/apply",
    requireWorkspace,
    requireOwner,
    async (req, res) => {
      const input = parseRequest(proposalApprovalSchema, req.body || {});
      const repository = repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      );
      const result = repository.applyProposal(
        req.workspaceAccess.workspaceId,
        req.params.id,
        {
          approved: input.approved,
          approvedBy: req.auth.user.id,
          requestId: req.requestId,
        },
      );
      applyQuotaHeaders(res, await repository.getQuota());
      res.json(result);
    },
  );

  router.post(
    "/repository/proposals/:id/reject",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const result = repositoryForRequest(
        repositoryManager,
        req.workspaceAccess.workspaceId,
      ).rejectProposal(req.workspaceAccess.workspaceId, req.params.id, {
        approvedBy: req.auth.user.id,
        requestId: req.requestId,
      });
      res.json(result);
    },
  );

  router.get("/audit-events", requireWorkspace, requireOwner, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      events: workspaceStore.listAuditEvents(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.get("/usage", requireWorkspace, requireOwner, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      summary: workspaceStore.getUsageSummary(req.workspaceAccess.workspaceId),
      events: workspaceStore.listUsageEvents(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.get("/metrics", (req, res) => {
    const allowed = adminEmails(env);
    if (
      !allowed.length ||
      !allowed.includes(req.auth.user.email.toLowerCase())
    ) {
      throw new ApiError(403, "Operator metrics access is required.");
    }
    res
      .type("text/plain; version=0.0.4")
      .send(
        metrics.renderPrometheus(workspaceStore.getRuntimeMetricsSnapshot()),
      );
  });
}
