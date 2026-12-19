import {
  publicRuntimeMetadata,
  resolveProviderConfig,
} from "../../provider.mjs";
import {
  parseRequest,
  workerClaimSchema,
  workerCompletionSchema,
  workerFailureSchema,
  workerLeaseSchema,
} from "../../validation.mjs";
import { publicWorker } from "./security.mjs";
import { asyncRoute, integerQuery, requestId } from "./support.mjs";

export function registerWorkerRoutes(app, context) {
  const { store } = context;

  app.get("/api/worker/me", (request, response) => {
    response.json({
      worker: publicWorker(request.worker),
      runtime: publicRuntimeMetadata(resolveProviderConfig()),
    });
  });

  app.post(
    "/api/worker/heartbeat",
    asyncRoute(async (request, response) => {
      const worker = await store.heartbeatWorker(
        request.worker.id,
        request.worker.workspaceId,
      );
      response.json({ worker: publicWorker(worker) });
    }),
  );

  app.post(
    "/api/worker/tasks/claim",
    asyncRoute(async (request, response) => {
      const input = parseRequest(workerClaimSchema, request.body ?? {});
      const claim = await store.claimReadyTask({
        workspaceId: request.worker.workspaceId,
        workflowId: input.workflowId,
        workerId: request.worker.id,
        roles: request.worker.roles,
        leaseSeconds: input.leaseSeconds || 30,
        traceId: requestId(request),
      });
      if (!claim) {
        response.status(204).end();
        return;
      }
      response.status(200).json(claim);
    }),
  );

  app.post(
    "/api/worker/attempts/:attemptId/heartbeat",
    asyncRoute(async (request, response) => {
      const input = parseRequest(workerLeaseSchema, request.body ?? {});
      const heartbeat = await store.heartbeatAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: input.workflowId,
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: input.leaseToken,
        leaseSeconds: input.leaseSeconds || 30,
      });
      response.json(heartbeat);
    }),
  );

  app.post(
    "/api/worker/attempts/:attemptId/complete",
    asyncRoute(async (request, response) => {
      const input = parseRequest(workerCompletionSchema, request.body ?? {});
      const complete = await store.completeAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: input.workflowId,
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: input.leaseToken,
        output: input.output,
        traceId: requestId(request),
      });
      response.json(complete);
    }),
  );

  app.post(
    "/api/worker/attempts/:attemptId/fail",
    asyncRoute(async (request, response) => {
      const input = parseRequest(workerFailureSchema, request.body ?? {});
      const failed = await store.failAttempt({
        workspaceId: request.worker.workspaceId,
        workflowId: input.workflowId,
        attemptId: request.params.attemptId,
        workerId: request.worker.id,
        leaseToken: input.leaseToken,
        error: input.error,
        cancelled: input.cancelled === true,
        traceId: requestId(request),
      });
      response.json(failed);
    }),
  );

  app.get(
    "/api/worker/workflows/:workflowId/events",
    asyncRoute(async (request, response) => {
      const events = await store.listEventsAfter(
        request.worker.workspaceId,
        request.params.workflowId,
        integerQuery(request, "after", 0, Number.MAX_SAFE_INTEGER, 0),
        integerQuery(request, "limit", 1, 2_000, 500),
      );
      response.json({ events });
    }),
  );
}
