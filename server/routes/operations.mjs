import { ApiError } from "../database.mjs";
import { createAndRunPlanner } from "../planner.mjs";
import { downgradeWorkspaceProvider, getWorkspaceProviderState, resolveEffectiveProviderConfig, rollbackWorkspaceProvider } from "../provider-state.mjs";
import { requireOwner } from "../auth.mjs";
import { deadLetterListQuerySchema, externalMetricAggregateQuerySchema, externalMetricListQuerySchema, externalMetricSnapshotSchema, listQuerySchema, parseRequest, plannerRunCreateSchema, plannerRunListQuerySchema, providerDowngradeSchema, providerRollbackSchema } from "../validation.mjs";
import { requireWorkspace, externalCollectorId } from "../app-support.mjs";

export function registerOperationRoutes(router, context) {
  const { env, workspaceStore, providerConfig, metrics } = context;

  router.get("/planner/runs", requireWorkspace, (req, res) => {
    const query = parseRequest(plannerRunListQuerySchema, req.query || {});
    res.json({
      plannerRuns: workspaceStore.listPlannerRuns(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.post(
    "/planner/runs",
    requireWorkspace,
    requireOwner,
    async (req, res, next) => {
      try {
        const workspaceId = req.workspaceAccess.workspaceId;
        const input = parseRequest(plannerRunCreateSchema, req.body || {});
        const history = input.conversationId
          ? workspaceStore.getConversationHistory(
              workspaceId,
              input.conversationId,
              24,
            )
          : [];
        const memory = input.conversationId
          ? workspaceStore.getConversationMemory(
              workspaceId,
              input.conversationId,
              input.prompt,
              { recentLimit: 24 },
            )
          : [];
        const result = await createAndRunPlanner({
          workspaceStore,
          workspaceId,
          conversationId: input.conversationId,
          prompt: input.prompt,
          history,
          memory,
          providerConfig: resolveEffectiveProviderConfig(
            providerConfig,
            workspaceStore.getWorkspaceProviderState(workspaceId),
          ),
          fetchImpl: context.fetchImpl,
          signal: undefined,
          timeoutMs: env.TANDEM_PLANNER_TIMEOUT_MS,
        });
        workspaceStore.recordAuditEvent({
          workspaceId,
          actorUserId: req.auth.user.id,
          action: "planner.completed",
          resourceType: "planner_run",
          resourceId: result.plannerRun.id,
          metadata: {
            source: result.plannerRun.source,
            taskCount: result.graph.nodes.length,
          },
          requestId: req.requestId,
        });
        res.status(201).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get("/planner/runs/:id", requireWorkspace, (req, res) => {
    const plannerRun = workspaceStore.getPlannerRun(
      req.workspaceAccess.workspaceId,
      req.params.id,
    );
    if (!plannerRun) throw new ApiError(404, "Planner run not found.");
    res.json({ plannerRun });
  });

  router.get("/dead-letters", requireWorkspace, (req, res) => {
    const query = parseRequest(deadLetterListQuerySchema, req.query || {});
    res.json({
      deadLetters: workspaceStore.listDeadLetters(
        req.workspaceAccess.workspaceId,
        query,
      ),
    });
  });

  for (const [action, status] of [
    ["replay", "replayed"],
    ["ignore", "ignored"],
  ]) {
    router.post(
      `/dead-letters/:id/${action}`,
      requireWorkspace,
      requireOwner,
      (req, res) => {
        const workspaceId = req.workspaceAccess.workspaceId;
        const deadLetter = workspaceStore.markDeadLetterReplay(
          workspaceId,
          req.params.id,
          { status },
        );
        workspaceStore.recordAuditEvent({
          workspaceId,
          actorUserId: req.auth.user.id,
          action: `dead_letter.${action}`,
          resourceType: "dead_letter",
          resourceId: deadLetter.id,
          metadata: {
            workflowId: deadLetter.workflowId,
            taskId: deadLetter.taskId,
            status: deadLetter.replayStatus,
          },
          requestId: req.requestId,
        });
        res.json({ deadLetter });
      },
    );
  }

  router.get("/providers/status", requireWorkspace, (req, res) => {
    res.json(
      getWorkspaceProviderState(
        workspaceStore,
        providerConfig,
        req.workspaceAccess.workspaceId,
      ),
    );
  });

  router.get("/providers/transitions", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      transitions: workspaceStore.listProviderTransitions(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.post(
    "/providers/downgrade",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(providerDowngradeSchema, req.body || {});
      const result = downgradeWorkspaceProvider({
        workspaceStore,
        baseConfig: providerConfig,
        workspaceId: req.workspaceAccess.workspaceId,
        reason: input.reason,
        actorUserId: req.auth.user.id,
      });
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "provider.downgraded",
        resourceType: "provider_transition",
        resourceId: result.transition.id,
        metadata: { reason: input.reason },
        requestId: req.requestId,
      });
      res.json(result);
    },
  );

  router.post(
    "/providers/rollback",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(providerRollbackSchema, req.body || {});
      const result = rollbackWorkspaceProvider({
        workspaceStore,
        baseConfig: providerConfig,
        workspaceId: req.workspaceAccess.workspaceId,
        transitionId: input.transitionId,
        reason: input.reason,
        actorUserId: req.auth.user.id,
      });
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "provider.rolled_back",
        resourceType: "provider_transition",
        resourceId: result.transition.id,
        metadata: {
          rolledBackTransitionId: result.rolledBackTransition.id,
        },
        requestId: req.requestId,
      });
      res.json(result);
    },
  );

  const ingestExternalMetrics = (req, res) => {
    const input = parseRequest(externalMetricSnapshotSchema, req.body || {});
    const collectorId = externalCollectorId(req.auth.user.id);
    const snapshot = workspaceStore.recordExternalMetricSnapshot(
      req.workspaceAccess.workspaceId,
      {
        collectorId,
        observedProcess: input.observedProcess,
        observedAt: input.observedAt,
        metrics: input.metrics,
      },
    );
    res.status(201).json({ collectorId, snapshot });
  };

  router.post(
    "/metrics/external",
    requireWorkspace,
    requireOwner,
    ingestExternalMetrics,
  );

  router.post(
    "/metrics/external/collect",
    requireWorkspace,
    requireOwner,
    ingestExternalMetrics,
  );

  router.get("/metrics/external", requireWorkspace, (req, res) => {
    const query = parseRequest(externalMetricListQuerySchema, req.query || {});
    res.json({
      snapshots: workspaceStore.listExternalMetricSnapshots(
        req.workspaceAccess.workspaceId,
        query,
      ),
    });
  });

  router.get("/metrics/external/aggregate", requireWorkspace, (req, res) => {
    const query = parseRequest(
      externalMetricAggregateQuerySchema,
      req.query || {},
    );
    res.json(
      workspaceStore.aggregateExternalMetrics(
        req.workspaceAccess.workspaceId,
        query,
      ),
    );
  });
}
