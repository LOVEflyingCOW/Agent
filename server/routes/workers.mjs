import { randomBytes } from "node:crypto";
import { ApiError } from "../database.mjs";
import { hashToken, requireOwner, setNoStore } from "../auth.mjs";
import { parseRequest, workerRegistrationSchema } from "../validation.mjs";
import { requireWorkspace } from "../app-support.mjs";

export function registerWorkerRoutes(router, context) {
  const { workspaceStore } = context;

  router.get("/workers", requireWorkspace, requireOwner, (req, res) => {
    res.json({
      workers: workspaceStore.listWorkers(req.workspaceAccess.workspaceId),
    });
  });

  router.post(
    "/workers/register",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const input = parseRequest(workerRegistrationSchema, req.body || {});
      const rawToken = randomBytes(32).toString("hex");
      const worker = workspaceStore.createWorker(
        req.workspaceAccess.workspaceId,
        {
          ...input,
          tokenHash: hashToken(rawToken),
        },
      );
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "worker.registered",
        resourceType: "worker",
        resourceId: worker.id,
        metadata: {
          roles: worker.capabilities.roles,
          sandbox: worker.capabilities.sandbox,
        },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.status(201).json({ worker, token: rawToken });
    },
  );

  router.delete(
    "/workers/:workerId/signing-keys/:keyId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const workspaceId = req.workspaceAccess.workspaceId;
      const worker = workspaceStore.getWorkerById(
        workspaceId,
        req.params.workerId,
      );
      if (!worker) throw new ApiError(404, "Worker not found.");
      const revoked = workspaceStore.revokeWorkerSigningKey(
        workspaceId,
        worker.id,
        req.params.keyId,
      );
      if (!revoked) {
        throw new ApiError(404, "Active worker signing key not found.");
      }
      workspaceStore.recordAuditEvent({
        workspaceId,
        actorUserId: req.auth.user.id,
        action: "worker.signing_key_revoked",
        resourceType: "worker_signing_key",
        resourceId: req.params.keyId,
        metadata: { workerId: worker.id },
        requestId: req.requestId,
      });
      setNoStore(res);
      res.json({ revoked: true });
    },
  );

  router.get(
    "/workers/:workerId/signing-keys",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const workspaceId = req.workspaceAccess.workspaceId;
      const worker = workspaceStore.getWorkerById(
        workspaceId,
        req.params.workerId,
      );
      if (!worker) throw new ApiError(404, "Worker not found.");
      setNoStore(res);
      res.json({
        signingKeys: workspaceStore.listWorkerSigningKeys(
          workspaceId,
          worker.id,
        ),
      });
    },
  );

  router.get(
    "/workers/:workerId/attestation",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const workspaceId = req.workspaceAccess.workspaceId;
      const worker = workspaceStore.getWorkerById(
        workspaceId,
        req.params.workerId,
      );
      if (!worker) throw new ApiError(404, "Worker not found.");
      setNoStore(res);
      res.json({
        attestation: workspaceStore.getCurrentWorkerAttestation(
          workspaceId,
          worker.id,
        ),
      });
    },
  );

  router.delete(
    "/workers/:workerId",
    requireWorkspace,
    requireOwner,
    (req, res) => {
      const disabled = workspaceStore.disableWorker(
        req.workspaceAccess.workspaceId,
        req.params.workerId,
      );
      if (!disabled) throw new ApiError(404, "Worker not found.");
      workspaceStore.recordAuditEvent({
        workspaceId: req.workspaceAccess.workspaceId,
        actorUserId: req.auth.user.id,
        action: "worker.disabled",
        resourceType: "worker",
        resourceId: req.params.workerId,
        requestId: req.requestId,
      });
      res.json({ disabled: true });
    },
  );
}
