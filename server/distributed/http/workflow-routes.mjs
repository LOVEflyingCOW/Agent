import {
  agentWorkflowCancelSchema,
  agentWorkflowResumeSchema,
  distributedWorkflowCreateSchema,
  parseRequest,
} from "../../validation.mjs";
import { resolveWorkspace } from "./security.mjs";
import {
  asyncRoute,
  errorMessage,
  hashCanonicalJson,
  headerText,
  httpError,
  integerQuery,
  requestId,
  requiredPath,
  writeSseFrame,
} from "./support.mjs";

export function registerWorkflowRoutes(app, context) {
  const {
    store,
    eventHub,
    metrics,
    defaultWorkspaceId,
    maxEventBatch,
    maxStreams,
    maxSseBufferedBytes,
    logger,
  } = context;

  app.post(
    "/api/workflows",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const graph = parseRequest(
        distributedWorkflowCreateSchema,
        request.body ?? {},
      );
      const requestHash = hashCanonicalJson(graph);
      const operationKey = headerText(request, "idempotency-key", 240);
      if (operationKey) {
        const claim = await store.claimIdempotencyKey({
          workspaceId,
          operationKey,
          operationType: "workflow.create",
          requestHash,
        });
        if (!claim.owner) {
          if (claim.record?.status === "completed") {
            response.status(200).json({
              replayed: true,
              workflow: claim.record.result,
            });
            return;
          }
          throw httpError(
            409,
            "A workflow with this idempotency key is already being created.",
          );
        }
        try {
          const workflow = await store.createWorkflow(workspaceId, {
            ...graph,
            traceId: requestId(request),
          });
          await store.completeIdempotencyKey({
            workspaceId,
            operationKey,
            operationType: "workflow.create",
            requestHash,
            result: workflow,
          });
          response.status(202).json({ replayed: false, workflow });
        } catch (error) {
          await store.completeIdempotencyKey({
            workspaceId,
            operationKey,
            operationType: "workflow.create",
            requestHash,
            status: "failed",
            result: { error: errorMessage(error) },
          }).catch(() => {});
          throw error;
        }
        return;
      }
      const workflow = await store.createWorkflow(workspaceId, {
        ...graph,
        traceId: requestId(request),
      });
      response.status(202).json({ replayed: false, workflow });
    }),
  );

  app.get(
    "/api/workflows",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const workflows = await store.listWorkflows(
        workspaceId,
        integerQuery(request, "limit", 1, 100, 20),
      );
      response.json({ workflows });
    }),
  );

  app.get(
    "/api/workflows/:workflowId",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const workflow = await store.getWorkflow(
        workspaceId,
        request.params.workflowId,
      );
      if (!workflow) throw httpError(404, "Agent workflow not found.");
      response.json({ workflow });
    }),
  );

  app.get(
    "/api/workflows/:workflowId/events",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const events = await store.listEventsAfter(
        workspaceId,
        request.params.workflowId,
        integerQuery(request, "after", 0, Number.MAX_SAFE_INTEGER, 0),
        integerQuery(request, "limit", 1, maxEventBatch, 500),
      );
      response.json({ events });
    }),
  );

  app.get(
    "/api/workflows/:workflowId/stream",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const workflowId = requiredPath(request.params.workflowId);
      const after = integerQuery(
        request,
        "after",
        0,
        Number.MAX_SAFE_INTEGER,
        0,
      );
      const workflow = await store.getWorkflow(workspaceId, workflowId);
      if (!workflow) throw httpError(404, "Agent workflow not found.");
      const lease = await store.acquireStreamLease({
        workspaceId,
        ownerId: `${requestId(request)}:${process.pid}`,
        workflowId,
        maxStreams,
        ttlMs: 90_000,
      });
      response.status(200);
      response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      response.setHeader("Connection", "keep-alive");
      response.setHeader("X-Accel-Buffering", "no");
      response.flushHeaders?.();
      if (!writeSseFrame(response, "retry: 1000\n\n", maxSseBufferedBytes)) {
        await store.releaseStreamLease(workspaceId, lease.id);
        return;
      }

      const heartbeat = setInterval(() => {
        if (
          !writeSseFrame(
            response,
            ": heartbeat\n\n",
            maxSseBufferedBytes,
          )
        ) {
          close();
        }
      }, 15_000);
      heartbeat.unref?.();
      let unsubscribe = () => {};
      let closed = false;
      let leaseReleased = false;
      let gaugeActive = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        if (gaugeActive) {
          gaugeActive = false;
          metrics?.decrementGauge("tandem_sse_active_connections");
        }
        metrics?.increment("tandem_sse_connections_closed_total");
        if (!leaseReleased) {
          leaseReleased = true;
          void store.releaseStreamLease(workspaceId, lease.id).catch(() => {});
        }
      };
      request.once("aborted", close);
      response.once("close", close);
      metrics?.increment("tandem_sse_connections_total");
      metrics?.incrementGauge("tandem_sse_active_connections");
      gaugeActive = true;
      if (response.destroyed || response.writableEnded) {
        close();
        return;
      }

      unsubscribe = eventHub.subscribe({
        workspaceId,
        workflowId,
        after,
        onEvent: (event) => {
          if (response.writableEnded || response.destroyed) return false;
          if (response.writableLength > 1024 * 1024) return false;
          const deliveredAt = Date.now();
          const createdAt = Date.parse(event.createdAt);
          if (Number.isFinite(createdAt)) {
            metrics?.observe(
              "tandem_sse_event_age_ms",
              {},
              Math.max(0, deliveredAt - createdAt),
            );
          }
          return writeSseFrame(
            response,
            `id: ${event.sequence}\nevent: workflow_event\ndata: ${JSON.stringify(event)}\n\n`,
            maxSseBufferedBytes,
          );
        },
        onError: (error) => {
          logger.error?.("Workflow event stream failed", error);
          if (!response.writableEnded) response.end();
        },
        onClose: close,
      });
      if (closed) unsubscribe();
    }),
  );

  app.post(
    "/api/workflows/:workflowId/cancel",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const input = parseRequest(
        agentWorkflowCancelSchema,
        request.body ?? {},
      );
      const workflow = await store.cancelWorkflow(
        workspaceId,
        request.params.workflowId,
        input.reason || "Workflow cancelled by request.",
      );
      response.json({ workflow });
    }),
  );

  app.post(
    "/api/workflows/:workflowId/resume",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      parseRequest(agentWorkflowResumeSchema, request.body ?? {});
      const workflow = await store.resumeWorkflow(
        workspaceId,
        request.params.workflowId,
      );
      response.json({ workflow });
    }),
  );

  app.get(
    "/api/dead-letters",
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        request.tenantWorkspaceId,
        defaultWorkspaceId,
      );
      const deadLetters = await store.listDeadLetters(
        workspaceId,
        integerQuery(request, "limit", 1, 500, 100),
      );
      response.json({ deadLetters });
    }),
  );
}
