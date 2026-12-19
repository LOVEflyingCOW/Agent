import { ApiError } from "../database.mjs";
import {
  isRasterAttachment,
  parseAttachments,
} from "../attachment-parser.mjs";
import { createAndRunPlanner } from "../planner.mjs";
import { getWorkspaceProviderState, resolveEffectiveProviderConfig } from "../provider-state.mjs";
import { requireOwner } from "../auth.mjs";
import { demoChatStream, liveChatStream } from "../runtime.mjs";
import { multiAgentChatStream, multiAgentDagChatStream, resumeDurableAgentWorkflow } from "../multi-agent-orchestrator.mjs";
import { writeSseEvent } from "../sse.mjs";
import { chatSchema, agentWorkflowCancelSchema, agentWorkflowResumeSchema, listQuerySchema, parseRequest, workflowEventQuerySchema } from "../validation.mjs";
import { requireWorkspace, prepareSse, acquireStreamingAdmission, bindDisconnect, registerActiveRun, recordUsage, conversationTitle, conversationAttachmentMetadata, persistAssistantConversationMessage, tokenCount, handleStreamingError } from "../app-support.mjs";

export function registerChatWorkflowRoutes(router, context) {
  const { env, workspaceStore, repositoryManager, providerConfig, metrics, activeRuns, workerRegistry, logger } = context;

  router.post(
    "/chat",
    requireWorkspace,
    requireOwner,
    async (req, res, next) => {
      let admission = null;
      let conversation = null;
      let userMessage = null;
      let startedRunId = null;
      let usageTotals = { inputTokens: 0, outputTokens: 0 };
      let streamError = null;
      try {
        const body = parseRequest(chatSchema, req.body || {});
        const workspaceId = req.workspaceAccess.workspaceId;
        const effectiveProviderConfig = resolveEffectiveProviderConfig(
          providerConfig,
          workspaceStore.getWorkspaceProviderState(workspaceId),
        );
        const parsedAttachmentInput = await parseAttachments(
          body.attachments || [],
        );
        const rasterAttachmentCount =
          parsedAttachmentInput.attachments.filter((attachment) =>
            isRasterAttachment(attachment),
          ).length;
        if (rasterAttachmentCount > 0 && !effectiveProviderConfig.supportsVision) {
          throw new ApiError(
            415,
            `${effectiveProviderConfig.providerLabel || effectiveProviderConfig.provider || "The configured provider"} cannot inspect attached images because the effective model does not support vision. Choose a vision-capable model or remove the image attachments.`,
            {
              code: "vision_model_required",
              provider: effectiveProviderConfig.provider || null,
              model: effectiveProviderConfig.model || null,
              imageCount: rasterAttachmentCount,
            },
          );
        }
        conversation = workspaceStore.ensureConversation(workspaceId, {
          conversationId: body.conversationId,
          title: conversationTitle(
            body.message,
            parsedAttachmentInput.attachments,
          ),
        });
        admission = acquireStreamingAdmission(
          res,
          workspaceStore,
          env,
          "chat",
          logger,
          metrics,
        );
        const history = workspaceStore.getConversationHistory(
          workspaceId,
          conversation.id,
          24,
        );
        const memory =
          body.settings?.memory !== false
            ? workspaceStore.getConversationMemory(
                workspaceId,
                conversation.id,
                body.message || parsedAttachmentInput.text,
                { recentLimit: 24 },
              )
            : [];
        userMessage = workspaceStore.appendConversationMessage(
          workspaceId,
          conversation.id,
          {
            role: "user",
            content: body.message,
            status: "complete",
            attachments: conversationAttachmentMetadata(
              parsedAttachmentInput.attachments,
            ),
          },
        );
        const runtimeBody = {
          ...body,
          attachments: parsedAttachmentInput.attachments,
          conversationId: conversation.id,
          history,
          memory,
        };
        metrics.startSseStream(res, "chat");
        res.setHeader("X-Conversation-Id", conversation.id);
        prepareSse(res);
        const controller = new AbortController();
        const runContext = {
          controller,
          workspaceId,
          userId: req.auth.user.id,
          kind: "chat",
        };
        bindDisconnect(req, res, controller);
        const runtime = {
          env,
          signal: controller.signal,
          requestId: req.requestId,
          workspaceStore,
          workspaceId,
          userId: req.auth.user.id,
          repository: repositoryManager.getForWorkspace(
            workspaceId,
          ),
          providerConfig: effectiveProviderConfig,
          plannerRunId: null,
          logger,
          fetchImpl: context.fetchImpl,
          timeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
          modelTimeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
          specialistTimeoutMs: env.TANDEM_SPECIALIST_TIMEOUT_MS,
          readyTimeoutMs: env.TANDEM_WORKER_READY_TIMEOUT_MS,
          maxModelRounds: env.TANDEM_MAX_MODEL_ROUNDS,
          maxToolCalls: env.TANDEM_MAX_TOOL_CALLS,
          workerRegistry,
          onRunStarted: (run) => {
            startedRunId = run.id;
            registerActiveRun(activeRuns, run.id, {
              ...runContext,
              userId: req.auth.user.id,
            });
          },
          onRunFinished: (runId) => activeRuns.delete(runId),
          onUsage: (usage) => {
            usageTotals.inputTokens += tokenCount(
              usage?.inputTokens ?? usage?.prompt_tokens,
            );
            usageTotals.outputTokens += tokenCount(
              usage?.outputTokens ?? usage?.completion_tokens,
            );
            recordUsage(
              workspaceStore,
              workspaceId,
              req.auth.user.id,
              usage,
            );
          },
        };
        if (
          effectiveProviderConfig.configured &&
          effectiveProviderConfig.mode === "live" &&
          runtimeBody.options?.agentMode === "dag" &&
          !runtimeBody.options?.taskGraph
        ) {
          const planned = await createAndRunPlanner({
            workspaceStore,
            workspaceId,
            conversationId: conversation.id,
            prompt: body.message || parsedAttachmentInput.text,
            history,
            memory,
            attachmentContext: parsedAttachmentInput.text,
            providerConfig: effectiveProviderConfig,
            fetchImpl: context.fetchImpl,
            signal: controller.signal,
            timeoutMs: env.TANDEM_PLANNER_TIMEOUT_MS,
          });
          runtimeBody.options = {
            ...runtimeBody.options,
            taskGraph: planned.graph,
          };
          runtime.plannerRunId = planned.plannerRun.id;
          writeSseEvent(res, "planner", {
            plannerRunId: planned.plannerRun.id,
            status: planned.plannerRun.status,
            source: planned.plannerRun.source,
            taskCount: planned.graph.nodes.length,
          });
        }
        if (
          effectiveProviderConfig.configured &&
          effectiveProviderConfig.mode === "live"
        ) {
          if (runtimeBody.options?.taskGraph) {
            await multiAgentDagChatStream(runtimeBody, res, runtime);
          } else if (runtimeBody.options?.agentMode === "team") {
            await multiAgentChatStream(runtimeBody, res, runtime);
          } else {
            await liveChatStream(runtimeBody, res, runtime);
          }
        } else {
          await demoChatStream(runtimeBody, res, runtime);
        }
      } catch (error) {
        streamError = error;
        handleStreamingError(req, res, metrics, error, next);
      } finally {
        if (conversation && userMessage) {
          persistAssistantConversationMessage({
            workspaceStore,
            workspaceId: req.workspaceAccess.workspaceId,
            conversationId: conversation.id,
            run: startedRunId
              ? workspaceStore.getAgentRun(
                  req.workspaceAccess.workspaceId,
                  startedRunId,
                )
              : null,
            usage: usageTotals,
            error: streamError,
            logger,
          });
        }
        admission?.release();
      }
    },
  );

  router.get("/agent-workflows", requireWorkspace, (req, res) => {
    const query = parseRequest(listQuerySchema, req.query || {});
    res.json({
      workflows: workspaceStore.listAgentWorkflows(
        req.workspaceAccess.workspaceId,
        query.limit,
      ),
    });
  });

  router.get("/agent-workflows/:id", requireWorkspace, (req, res) => {
    const workflow = workspaceStore.getAgentWorkflow(
      req.workspaceAccess.workspaceId,
      req.params.id,
    );
    if (!workflow) throw new ApiError(404, "Agent workflow not found.");
    res.json(workflow);
  });

  router.get("/agent-workflows/:id/events", requireWorkspace, (req, res) => {
    const workspaceId = req.workspaceAccess.workspaceId;
    const workflow = workspaceStore.getAgentWorkflow(
      workspaceId,
      req.params.id,
    );
    if (!workflow) throw new ApiError(404, "Agent workflow not found.");
    const query = parseRequest(workflowEventQuerySchema, req.query || {});
    res.json({
      workflowId: workflow.id,
      after: query.after || 0,
      events: workspaceStore.listAgentWorkflowEvents(
        workspaceId,
        workflow.id,
        query.after || 0,
        query.limit || 500,
      ),
    });
  });

  router.post(
    "/agent-workflows/:id/resume",
    requireWorkspace,
    requireOwner,
    async (req, res, next) => {
      let admission = null;
      try {
        const input = parseRequest(agentWorkflowResumeSchema, req.body || {});
        const workspaceId = req.workspaceAccess.workspaceId;
        const effectiveProviderConfig = resolveEffectiveProviderConfig(
          providerConfig,
          workspaceStore.getWorkspaceProviderState(workspaceId),
        );
        if (
          !effectiveProviderConfig.configured ||
          effectiveProviderConfig.mode !== "live"
        ) {
          throw new ApiError(
            503,
            "A configured live model provider is required to resume a DAG workflow.",
          );
        }
        const workflow = workspaceStore.getAgentWorkflow(
          workspaceId,
          req.params.id,
        );
        if (!workflow) throw new ApiError(404, "Agent workflow not found.");
        if (input.agentRunId && workflow.agentRunId !== input.agentRunId) {
          throw new ApiError(
            409,
            "The supplied agent run does not belong to this workflow.",
          );
        }
        admission = acquireStreamingAdmission(
          res,
          workspaceStore,
          env,
          "workflow",
          logger,
          metrics,
        );
        const resumed = workspaceStore.resumeAgentWorkflow(
          workspaceId,
          req.params.id,
        );
        const run = workspaceStore.getAgentRun(workspaceId, resumed.agentRunId);
        if (!run)
          throw new ApiError(404, "The workflow agent run was not found.");

        metrics.startSseStream(res, "workflow");
        prepareSse(res);
        const controller = new AbortController();
        bindDisconnect(req, res, controller);
        await resumeDurableAgentWorkflow(resumed.id, res, {
          env,
          signal: controller.signal,
          requestId: req.requestId,
          workspaceStore,
          workspaceId,
          userId: req.auth.user.id,
          repository: repositoryManager.getForWorkspace(workspaceId),
          providerConfig: effectiveProviderConfig,
          logger,
          fetchImpl: context.fetchImpl,
          timeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
          modelTimeoutMs: env.TANDEM_MODEL_TIMEOUT_MS,
          specialistTimeoutMs: env.TANDEM_SPECIALIST_TIMEOUT_MS,
          readyTimeoutMs: env.TANDEM_WORKER_READY_TIMEOUT_MS,
          maxModelRounds: env.TANDEM_MAX_MODEL_ROUNDS,
          maxToolCalls: env.TANDEM_MAX_TOOL_CALLS,
          workerRegistry,
          alreadyResumed: true,
          replayAfter: input.after || 0,
          onRunStarted: (workflowRun) =>
            registerActiveRun(activeRuns, workflowRun.id, {
              controller,
              workspaceId,
              userId: req.auth.user.id,
              kind: "agent-workflow",
            }),
          onRunFinished: (runId) => activeRuns.delete(runId),
          onUsage: (usage) =>
            recordUsage(workspaceStore, workspaceId, req.auth.user.id, usage),
        });
        workspaceStore.recordAuditEvent({
          workspaceId,
          actorUserId: req.auth.user.id,
          action: "agent_workflow.resumed",
          resourceType: "agent_workflow",
          resourceId: resumed.id,
          metadata: { after: input.after || 0 },
          requestId: req.requestId,
        });
      } catch (error) {
        handleStreamingError(req, res, metrics, error, next);
      } finally {
        admission?.release();
      }
    },
  );

  router.post(
    "/agent-workflows/:id/cancel",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(agentWorkflowCancelSchema, req.body || {});
      const workspaceId = req.workspaceAccess.workspaceId;
      const workflow = workspaceStore.cancelAgentWorkflow(
        workspaceId,
        req.params.id,
        input.reason || "Workflow cancelled.",
      );
      const active = workflow.agentRunId
        ? activeRuns.get(workflow.agentRunId)
        : null;
      if (
        active &&
        active.workspaceId === workspaceId &&
        !active.controller.signal.aborted
      ) {
        active.controller.abort();
      }
      workspaceStore.recordAuditEvent({
        workspaceId,
        actorUserId: req.auth.user.id,
        action: "agent_workflow.cancel_requested",
        resourceType: "agent_workflow",
        resourceId: workflow.id,
        metadata: { status: workflow.status },
        requestId: req.requestId,
      });
      res.json({ workflow });
    },
  );
}
