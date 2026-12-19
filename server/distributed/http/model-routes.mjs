import {
  publicRuntimeMetadata,
  resolveProviderConfig,
} from "../../provider.mjs";
import { executeModelEffect } from "../model-effect.mjs";
import {
  createWorkerOrInternalAuth,
  normalizeMessages,
  resolveWorkspace,
} from "./security.mjs";
import {
  asyncRoute,
  errorMessage,
  headerText,
  httpError,
  integerBody,
  requestId,
  requiredBody,
} from "./support.mjs";

export function registerModelRoutes(app, context) {
  const { store, internalToken, providerConfig } = context;

  app.post(
    "/internal/model/chat",
    createWorkerOrInternalAuth({ store, token: internalToken }),
    asyncRoute(async (request, response) => {
      const workspaceId = resolveWorkspace(
        request,
        headerText(request, "x-workspace-id", 120),
        "",
      );
      const workerId =
        request.worker?.id || requiredBody(request, "workerId");
      const workflowId = requiredBody(request, "workflowId");
      const attemptId = requiredBody(request, "attemptId");
      const leaseToken = requiredBody(request, "leaseToken");
      if (
        request.worker &&
        request.worker.workspaceId !== workspaceId
      ) {
        throw httpError(403, "The model request workspace does not match the worker.");
      }
      await store.heartbeatAttempt({
        workspaceId,
        workflowId,
        attemptId,
        workerId,
        leaseToken,
        leaseSeconds: integerBody(request, "leaseSeconds", 5, 900, 30),
      });
      const provider = resolveProviderConfig();
      const messages = normalizeMessages(request.body?.messages);
      const taskId = requiredBody(request, "taskId");
      const attempt = await store.getTaskAttempt(
        workspaceId,
        workflowId,
        attemptId,
      );
      if (!attempt || attempt.workerId !== workerId) {
        throw httpError(409, "The model request attempt does not match.");
      }
      if (attempt.taskId !== taskId) {
        throw httpError(409, "The model request task does not match the attempt.");
      }
      const audit = await store.createModelAudit({
        workspaceId,
        workerId,
        workflowId,
        attemptId,
        provider: provider.provider,
        model: provider.model,
        traceId: requestId(request),
        inputChars: messages.reduce(
          (total, message) => total + message.content.length,
          0,
        ),
      });
      const controller = new AbortController();
      request.once("close", () => controller.abort());
      try {
        const effect = await executeModelEffect({
          store,
          workspaceId,
          workflowId,
          taskId,
          provider: providerConfig || provider,
          messages,
          signal: controller.signal,
        });
        const result = effect.response;
        const content = String(result?.message?.content || "");
        await store.completeModelAudit({
          workspaceId,
          id: audit.id,
          outputChars: content.length,
          usage: result.usage,
        });
        response.json({
          provider: {
            ...(result.provider || publicRuntimeMetadata(provider)),
            gatewayInstanceId:
              String(
                process.env.TANDEM_DISTRIBUTED_INSTANCE_ID || "",
              ).trim() || null,
          },
          message: result.message,
          usage: result.usage || null,
          finishReason: result.finishReason || null,
          effect: {
            ...effect.effect,
            replayed: effect.replayed,
          },
        });
      } catch (error) {
        await store.completeModelAudit({
          workspaceId,
          id: audit.id,
          status: "failed",
          error: errorMessage(error),
        }).catch(() => {});
        throw error;
      }
    }),
  );
}
