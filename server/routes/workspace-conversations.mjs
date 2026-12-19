import { ApiError } from "../database.mjs";
import { requireOwner, setNoStore, workspaceCreateSchema } from "../auth.mjs";
import { conversationCreateSchema, conversationListQuerySchema, conversationMessagesQuerySchema, conversationUpdateSchema, parseRequest, workspaceSaveSchema } from "../validation.mjs";
import { memberCreateSchema, requireWorkspace } from "../app-support.mjs";

export function registerWorkspaceConversationRoutes(router, context) {
  const { workspaceStore } = context;

  router.get("/workspaces", (req, res) => {
    res.json({
      workspaces: workspaceStore.listWorkspacesForUser(req.auth.user.id),
    });
  });

  router.post("/workspaces", (req, res) => {
    const input = parseRequest(workspaceCreateSchema, req.body || {});
    const workspace = workspaceStore.createWorkspace({
      id: input.id,
      name: input.name,
      state: input.state,
      ownerUserId: req.auth.user.id,
    });
    workspaceStore.recordAuditEvent({
      workspaceId: workspace.id,
      actorUserId: req.auth.user.id,
      action: "workspace.created",
      resourceType: "workspace",
      resourceId: workspace.id,
      metadata: { name: workspace.name },
      requestId: req.requestId,
    });
    setNoStore(res);
    res.status(201).json(workspace);
  });

  router.get("/workspace", requireWorkspace, (req, res) => {
    const workspace = workspaceStore.get(req.workspaceAccess.workspaceId);
    if (!workspace) throw new ApiError(404, "Workspace not found.");
    res.json(workspace);
  });

  router.put("/workspace", requireWorkspace, requireOwner, (req, res) => {
    const input = parseRequest(workspaceSaveSchema, req.body || {});
    const workspace = workspaceStore.save(
      req.workspaceAccess.workspaceId,
      input.state,
      input.revision,
    );
    workspaceStore.recordAuditEvent({
      workspaceId: workspace.id,
      actorUserId: req.auth.user.id,
      action: "workspace.saved",
      resourceType: "workspace",
      resourceId: workspace.id,
      metadata: { revision: workspace.revision },
      requestId: req.requestId,
    });
    setNoStore(res);
    res.json(workspace);
  });

  router.delete("/workspace", requireWorkspace, requireOwner, (req, res) => {
    const workspaceId = req.workspaceAccess.workspaceId;
    const deleted = workspaceStore.delete(workspaceId);
    if (!deleted) throw new ApiError(404, "Workspace not found.");
    workspaceStore.recordAuditEvent({
      workspaceId,
      actorUserId: req.auth.user.id,
      action: "workspace.deleted",
      resourceType: "workspace",
      resourceId: workspaceId,
      requestId: req.requestId,
    });
    res.json({ deleted: true });
  });

  router.get("/workspace/members", requireWorkspace, (req, res) => {
    res.json({
      members: workspaceStore.listWorkspaceMembers(
        req.workspaceAccess.workspaceId,
      ),
    });
  });

  router.post(
    "/workspace/members",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(memberCreateSchema, req.body || {});
      const user = workspaceStore.getUserCredentials(input.email);
      if (!user) throw new ApiError(404, "No account exists for that email.");
      const member = workspaceStore.addWorkspaceMember(
        req.workspaceAccess.workspaceId,
        user.id,
        input.role,
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "workspace.member_added",
        resourceType: "user",
        resourceId: user.id,
        metadata: { role: member.role },
        requestId: req.requestId,
      });
      res.status(201).json({ member });
    },
  );

  router.delete(
    "/workspace/members/:userId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const removed = workspaceStore.removeWorkspaceMember(
        req.workspaceAccess.workspaceId,
        req.params.userId,
      );
      if (!removed) throw new ApiError(404, "Workspace member not found.");
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "workspace.member_removed",
        resourceType: "user",
        resourceId: req.params.userId,
        requestId: req.requestId,
      });
      res.json({ removed: true });
    },
  );

  router.get("/conversations", requireWorkspace, (req, res) => {
    const query = parseRequest(conversationListQuerySchema, req.query || {});
    res.json({
      conversations: workspaceStore.listConversations(
        req.workspaceAccess.workspaceId,
        query,
      ),
    });
  });

  router.post(
    "/conversations",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(conversationCreateSchema, req.body || {});
      const conversation = workspaceStore.ensureConversation(
        req.workspaceAccess.workspaceId,
        {
          conversationId: input.conversationId,
          title: input.title || "New task",
        },
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "conversation.created",
        resourceType: "conversation",
        resourceId: conversation.id,
        requestId: req.requestId,
      });
      res.status(201).json({ conversation });
    },
  );

  router.get(
    "/conversations/:conversationId",
    requireWorkspace,
    (req, res) => {
      const conversation = workspaceStore.getConversation(
        req.workspaceAccess.workspaceId,
        req.params.conversationId,
      );
      if (!conversation) throw new ApiError(404, "Conversation not found.");
      res.json({ conversation });
    },
  );

  router.patch(
    "/conversations/:conversationId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(conversationUpdateSchema, req.body || {});
      const conversation = workspaceStore.updateConversation(
        req.workspaceAccess.workspaceId,
        req.params.conversationId,
        input,
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "conversation.updated",
        resourceType: "conversation",
        resourceId: conversation.id,
        metadata: { fields: Object.keys(input) },
        requestId: req.requestId,
      });
      res.json({ conversation });
    },
  );

  router.get(
    "/conversations/:conversationId/messages",
    requireWorkspace,
    (req, res) => {
      const query = parseRequest(
        conversationMessagesQuerySchema,
        req.query || {},
      );
      res.json(
        workspaceStore.listConversationMessages(
          req.workspaceAccess.workspaceId,
          req.params.conversationId,
          query,
        ),
      );
    },
  );
}
