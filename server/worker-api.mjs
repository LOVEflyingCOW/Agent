import express from "express";
import { randomBytes } from "node:crypto";
import {
  ATTESTATION_PROTOCOL_VERSION,
  AttestationClaimError,
  nonceHash,
  nonceMatches,
  normalizeEd25519PublicKey,
  validateAttestationClaims,
  verifyAttestationSignature,
} from "./attestation.mjs";
import { hashToken, setNoStore } from "./auth.mjs";
import { ApiError } from "./database.mjs";
import {
  parseRequest,
  workerAttestationChallengeSchema,
  workerAttestationSchema,
  workerClaimSchema,
  workerCompletionSchema,
  workerFailureSchema,
  workerHeartbeatSchema,
  workerLeaseSchema,
  workerSigningKeySchema,
  workflowEventQuerySchema,
} from "./validation.mjs";

/**
 * @param {{
 *   workspaceStore: any;
 *   env?: NodeJS.ProcessEnv;
 *   metrics?: import("./security.mjs").MetricsRegistry | null;
 *   now?: () => Date;
 * }} options
 */
export function createWorkerApiRouter({
  workspaceStore,
  env = process.env,
  metrics = null,
  now = () => new Date(),
}) {
  if (!workspaceStore) {
    throw new Error("The worker API requires a workspace store.");
  }

  const challengeTtlMs = clampInteger(
    env.TANDEM_WORKER_ATTESTATION_CHALLENGE_TTL_MS,
    30_000,
    5 * 60_000,
    120_000,
  );
  const router = express.Router();
  router.use((req, res, next) => {
    const token = readBearerToken(req);
    const worker = token
      ? workspaceStore.getWorkerByTokenHashGlobal(hashToken(token))
      : null;
    if (!worker) {
      next(new ApiError(401, "A valid worker bearer token is required."));
      return;
    }
    req.worker = worker;
    setNoStore(res);
    next();
  });

  router.get("/me", (req, res) => {
    res.json({ worker: req.worker });
  });

  router.post("/heartbeat", (req, res) => {
    const input = parseRequest(workerHeartbeatSchema, req.body || {});
    const worker = workspaceStore.heartbeatWorker(
      req.worker.workspaceId,
      req.worker.id,
      input,
    );
    res.json({ worker });
  });

  router.post("/signing-key", (req, res) => {
    const input = parseRequest(workerSigningKeySchema, req.body || {});
    let key;
    try {
      key = normalizeEd25519PublicKey(input.publicKeyPem);
    } catch (error) {
      throw new ApiError(400, errorMessage(error));
    }
    const signingKey = workspaceStore.registerWorkerSigningKey(
      req.worker.workspaceId,
      req.worker.id,
      key,
    );
    res.status(201).json({ signingKey });
  });

  router.get("/attestation", (req, res) => {
    res.json({
      attestation: workspaceStore.getCurrentWorkerAttestation(
        req.worker.workspaceId,
        req.worker.id,
        now(),
      ),
    });
  });

  router.post("/attestation/challenges", (req, res) => {
    const input = parseRequest(
      workerAttestationChallengeSchema,
      req.body || {},
    );
    const nonce = randomBytes(32).toString("base64url");
    const createdAt = now();
    const challenge = workspaceStore.createWorkerAttestationChallenge(
      req.worker.workspaceId,
      req.worker.id,
      {
        keyId: input.keyId,
        nonce,
        nonceHash: nonceHash(nonce),
        protocolVersion: ATTESTATION_PROTOCOL_VERSION,
        createdAt,
        expiresAt: new Date(createdAt.getTime() + challengeTtlMs),
      },
    );
    res.status(201).json({ challenge });
  });

  router.post("/attestation", (req, res) => {
    const input = parseRequest(workerAttestationSchema, req.body || {});
    const challenge = workspaceStore.getWorkerAttestationChallenge(
      req.worker.workspaceId,
      req.worker.id,
      input.challengeId,
    );
    const requestTime = now();
    if (
      !challenge ||
      challenge.consumedAt ||
      challenge.keyId !== input.keyId ||
      challenge.protocolVersion !== ATTESTATION_PROTOCOL_VERSION ||
      new Date(challenge.expiresAt).getTime() <= requestTime.getTime()
    ) {
      throw new ApiError(
        409,
        "The attestation challenge is expired, consumed, or does not match.",
        { code: "attestation_challenge_rejected" },
      );
    }
    if (!nonceMatches(input.claims.nonce, challenge.nonceHash)) {
      throw new ApiError(
        409,
        "The attestation nonce does not match the issued challenge.",
        { code: "attestation_nonce_mismatch" },
      );
    }
    try {
      validateAttestationClaims(
        input.claims,
        {
          workspaceId: req.worker.workspaceId,
          workerId: req.worker.id,
          keyId: input.keyId,
          challengeId: challenge.id,
          challengeExpiresAt: challenge.expiresAt,
        },
        requestTime,
      );
    } catch (error) {
      if (error instanceof AttestationClaimError) {
        throw new ApiError(400, error.message, {
          code: "attestation_claim_invalid",
        });
      }
      throw error;
    }
    const signingKey = workspaceStore.getActiveWorkerSigningKey(
      req.worker.workspaceId,
      req.worker.id,
      input.keyId,
    );
    if (!signingKey) {
      throw new ApiError(403, "The worker signing key is inactive.", {
        code: "worker_signing_key_revoked",
      });
    }
    if (
      !verifyAttestationSignature(
        signingKey.publicKeyPem,
        input.claims,
        input.signature,
      )
    ) {
      throw new ApiError(400, "The attestation signature is invalid.", {
        code: "attestation_signature_invalid",
      });
    }
    const attestation = workspaceStore.recordWorkerAttestation(
      req.worker.workspaceId,
      req.worker.id,
      input,
    );
    res.status(201).json({ attestation });
  });

  router.post("/tasks/claim", (req, res) => {
    const startedAt = process.hrtime.bigint();
    let outcome = "error";
    try {
      const input = parseRequest(workerClaimSchema, req.body || {});
      const capabilities = req.worker.capabilities || {};
      const workerRoles = Array.isArray(capabilities.roles)
        ? capabilities.roles
        : [];
      const roles = input.roles || workerRoles;
      if (!roles.length) {
        throw new ApiError(403, "The worker has no executable roles.");
      }
      if (roles.some((role) => !workerRoles.includes(role))) {
        throw new ApiError(
          403,
          "The worker cannot claim outside its registered roles.",
        );
      }
      if (capabilities.sandbox === "container") {
        const attestation = workspaceStore.getCurrentWorkerAttestation(
          req.worker.workspaceId,
          req.worker.id,
          now(),
        );
        if (!attestation) {
          throw new ApiError(
            403,
            "A current container-sandbox attestation is required before claiming tasks.",
            { code: "worker_attestation_required" },
          );
        }
      }
      const claim = input.workflowId
        ? workspaceStore.claimReadyAgentTask(
            req.worker.workspaceId,
            input.workflowId,
            {
              workerId: req.worker.id,
              roles,
              leaseSeconds: input.leaseSeconds || req.worker.leaseSeconds,
            },
          )
        : workspaceStore.claimNextReadyAgentTask(
            req.worker.workspaceId,
            {
              workerId: req.worker.id,
              roles,
              leaseSeconds: input.leaseSeconds || req.worker.leaseSeconds,
            },
          );
      if (!claim) {
        outcome = "empty";
        res.status(204).end();
        return;
      }
      outcome = "claimed";
      res.status(201).json(claim);
    } finally {
      metrics?.observeWorkerClaim(
        outcome,
        Number(process.hrtime.bigint() - startedAt) / 1e6,
      );
    }
  });

  router.get("/workflows/:workflowId/events", (req, res) => {
    const workflow = workspaceStore.getAgentWorkflow(
      req.worker.workspaceId,
      req.params.workflowId,
    );
    if (!workflow) throw new ApiError(404, "Agent workflow not found.");
    const query = parseRequest(workflowEventQuerySchema, req.query || {});
    res.json({
      workflowId: workflow.id,
      events: workspaceStore.listAgentWorkflowEvents(
        req.worker.workspaceId,
        workflow.id,
        query.after || 0,
        query.limit || 500,
      ),
    });
  });

  router.post("/attempts/:attemptId/heartbeat", (req, res) => {
    const input = parseRequest(workerLeaseSchema, req.body || {});
    requireAttemptOwner(
      workspaceStore,
      req.worker,
      input.workflowId,
      req.params.attemptId,
    );
    const attempt = workspaceStore.heartbeatAgentTaskLease(
      req.worker.workspaceId,
      input.workflowId,
      req.params.attemptId,
      input.leaseToken,
      {
        leaseSeconds: input.leaseSeconds || req.worker.leaseSeconds,
        workerId: req.worker.id,
      },
    );
    res.json({ attempt });
  });

  router.post("/attempts/:attemptId/complete", (req, res) => {
    const input = parseRequest(workerCompletionSchema, req.body || {});
    requireAttemptOwner(
      workspaceStore,
      req.worker,
      input.workflowId,
      req.params.attemptId,
    );
    const completed = workspaceStore.completeAgentTaskAttempt(
      req.worker.workspaceId,
      input.workflowId,
      req.params.attemptId,
      input.leaseToken,
      {
        output: input.output,
        workerId: req.worker.id,
      },
    );
    const workflow = workspaceStore.reconcileAgentWorkflowStatus(
      req.worker.workspaceId,
      input.workflowId,
    );
    res.json({
      ...completed,
      workflow: {
        id: workflow.id,
        status: workflow.status,
        progress: workflow.progress,
      },
    });
  });

  router.post("/attempts/:attemptId/fail", (req, res) => {
    const input = parseRequest(workerFailureSchema, req.body || {});
    requireAttemptOwner(
      workspaceStore,
      req.worker,
      input.workflowId,
      req.params.attemptId,
    );
    const failed = workspaceStore.failAgentTaskAttempt(
      req.worker.workspaceId,
      input.workflowId,
      req.params.attemptId,
      input.leaseToken,
      {
        error: input.error,
        cancelled: input.cancelled === true,
        workerId: req.worker.id,
      },
    );
    const workflow = workspaceStore.reconcileAgentWorkflowStatus(
      req.worker.workspaceId,
      input.workflowId,
    );
    res.json({
      ...failed,
      workflow: {
        id: workflow.id,
        status: workflow.status,
        progress: workflow.progress,
      },
    });
  });

  return router;
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function errorMessage(error) {
  return error instanceof Error && error.message
    ? error.message.slice(0, 1_000)
    : "The request failed.";
}

function readBearerToken(req) {
  const authorization = String(req.get("authorization") || "");
  const match = authorization.match(/^Bearer\s+([A-Za-z0-9._~+/=-]{32,256})$/i);
  return match ? match[1] : "";
}

function requireAttemptOwner(
  workspaceStore,
  worker,
  workflowId,
  attemptId,
) {
  const attempt = workspaceStore.getTaskAttempt(
    worker.workspaceId,
    workflowId,
    attemptId,
  );
  if (!attempt || attempt.workerId !== worker.id) {
    throw new ApiError(404, "Task attempt not found.");
  }
  return attempt;
}
