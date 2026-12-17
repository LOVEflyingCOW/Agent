import { randomUUID } from "node:crypto";
import { RuntimeMetrics } from "./metrics.mjs";

export class WorkerAgent {
  /**
   * @param {{
   *   controlUrl?: string;
   *   workerToken?: string;
   *   internalToken?: string;
   *   repositoryUrl?: string;
   *   sandboxUrl?: string;
   *   capacity?: number;
   *   roles?: string[];
   *   leaseSeconds?: number;
   *   heartbeatIntervalMs?: number;
   *   pollMinMs?: number;
   *   pollMaxMs?: number;
   *   shutdownTimeoutMs?: number;
   *   fetchImpl?: typeof fetch;
   *   logger?: Pick<Console, "log" | "error">;
   *   metrics?: RuntimeMetrics;
   *   instanceId?: string | number;
   * }} [options]
   */
  constructor(options = {}) {
    this.controlUrl = trimBaseUrl(options.controlUrl);
    this.workerToken = String(options.workerToken || "");
    this.internalToken = String(options.internalToken || "");
    this.repositoryUrl = trimBaseUrl(options.repositoryUrl || "");
    this.sandboxUrl = trimBaseUrl(options.sandboxUrl || "");
    this.capacity = clampInteger(options.capacity, 1, 64, 1);
    this.roles = normalizeRoles(options.roles);
    this.leaseSeconds = clampInteger(options.leaseSeconds, 10, 900, 30);
    this.heartbeatIntervalMs = clampInteger(
      options.heartbeatIntervalMs,
      1_000,
      60_000,
      5_000,
    );
    this.pollMinMs = clampInteger(options.pollMinMs, 50, 10_000, 0);
    this.pollMaxMs = clampInteger(
      options.pollMaxMs,
      Math.max(100, this.pollMinMs),
      30_000,
      1_000,
    );
    this.shutdownTimeoutMs = clampInteger(
      options.shutdownTimeoutMs,
      1_000,
      120_000,
      15_000,
    );
    this.fetchImpl = options.fetchImpl || fetch;
    this.logger = options.logger || console;
    this.metrics =
      options.metrics ||
      new RuntimeMetrics({
        service: "tandem-worker",
        instanceId: options.instanceId || `${process.pid}`,
      });
    this.identity = /** @type {any} */ (null);
    this.running = false;
    this.draining = false;
    this.heartbeatTimer = null;
    this.slots = [];
    this.activeAttempts = new Map();
    this.pollIndex = 0;
  }

  async start() {
    if (this.running) return;
    if (!this.controlUrl || !this.workerToken) {
      throw new Error("A worker control URL and bearer token are required.");
    }
    this.running = true;
    this.draining = false;
    this.identity = await this.requestJson("/api/worker/me");
    if (!this.roles.length) {
      this.roles = normalizeRoles(this.identity.worker?.roles);
    }
    if (!this.roles.length) {
      throw new Error("The worker has no executable roles.");
    }
    this.metrics.setGauge("tandem_worker_capacity", {}, this.capacity);
    this.metrics.setGauge("tandem_worker_active_attempts", {}, 0);
    this.metrics.increment("tandem_worker_starts_total");
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatWorker();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
    this.slots = Array.from({ length: this.capacity }, (_, index) =>
      this.runSlot(index),
    );
    this.logger.log?.("Distributed worker started", {
      workerId: this.identity.worker?.id,
      workspaceId: this.identity.worker?.workspaceId,
      roles: this.roles,
      capacity: this.capacity,
    });
  }

  async stop() {
    if (!this.running) return;
    this.draining = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.metrics.increment("tandem_worker_drains_total");
    const grace = new Promise((resolve) => {
      const deadline = Date.now() + this.shutdownTimeoutMs;
      const check = () => {
        if (!this.activeAttempts.size || Date.now() >= deadline) {
          resolve(undefined);
        } else {
          setTimeout(check, 25).unref?.();
        }
      };
      check();
    });
    await grace;
    if (this.activeAttempts.size) {
      this.metrics.increment(
        "tandem_worker_forced_drains_total",
        {},
        this.activeAttempts.size,
      );
      for (const active of this.activeAttempts.values()) {
        active.controller.abort(abortError("The worker is draining."));
      }
    }
    await Promise.allSettled(this.slots);
    this.slots = [];
    this.running = false;
    this.draining = false;
  }

  async runSlot(index) {
    let emptyPolls = 0;
    while (this.running && !this.draining) {
      try {
        const claim = await this.claimTask();
        if (!claim) {
          emptyPolls += 1;
          await sleep(this.pollDelay(emptyPolls, index));
          continue;
        }
        emptyPolls = 0;
        await this.executeClaim(claim);
      } catch (error) {
        this.metrics.increment("tandem_worker_loop_errors_total");
        this.logger.error?.("Worker slot failed", {
          slot: index,
          error: errorMessage(error),
        });
        await sleep(this.pollDelay(emptyPolls + 1, index));
      }
    }
  }

  async claimTask() {
    const startedAt = performance.now();
    const response = await this.fetchWithTimeout(
      `${this.controlUrl}/api/worker/tasks/claim`,
      {
        method: "POST",
        headers: this.workerHeaders(),
        body: JSON.stringify({
          roles: this.roles,
          leaseSeconds: this.leaseSeconds,
        }),
      },
      20_000,
    );
    this.metrics.observe(
      "tandem_worker_claim_request_ms",
      {},
      performance.now() - startedAt,
    );
    if (response.status === 204) return null;
    if (!response.ok) {
      throw await responseError(response, "Worker task claim failed.");
    }
    this.metrics.increment("tandem_worker_claims_total");
    return response.json();
  }

  async executeClaim(claim) {
    const controller = new AbortController();
    const active = {
      claim,
      controller,
      startedAt: performance.now(),
      leaseLost: false,
      heartbeatFailed: false,
    };
    this.activeAttempts.set(claim.attempt.id, active);
    this.metrics.incrementGauge("tandem_worker_active_attempts");
    this.metrics.observe(
      "tandem_worker_queue_wait_ms",
      {},
      Math.max(0, Date.now() - Date.parse(claim.event?.createdAt || new Date())),
    );
    const heartbeat = setInterval(() => {
      void this.heartbeatAttempt(active);
    }, this.heartbeatIntervalMs);
    heartbeat.unref?.();
    try {
      const output = await this.executeTask(claim, controller.signal);
      if (active.leaseLost) return;
      const response = await this.fetchWithTimeout(
        `${this.controlUrl}/api/worker/attempts/${claim.attempt.id}/complete`,
        {
          method: "POST",
          headers: this.workerHeaders(),
          body: JSON.stringify({
            workflowId: claim.workflowId,
            leaseToken: claim.attempt.leaseToken,
            output,
          }),
        },
        20_000,
      );
      if (!response.ok) {
        throw await responseError(response, "Worker completion was rejected.");
      }
      this.metrics.increment("tandem_worker_completions_total");
    } catch (error) {
      const cancelled =
        controller.signal.aborted ||
        errorName(error) === "AbortError" ||
        active.leaseLost;
      if (!active.leaseLost || controller.signal.aborted) {
        await this.failAttempt(claim, error, cancelled);
      }
      if (!cancelled) {
        this.metrics.increment("tandem_worker_task_failures_total");
        this.logger.error?.("Worker task failed", {
          workflowId: claim.workflowId,
          attemptId: claim.attempt.id,
          error: errorMessage(error),
        });
      }
    } finally {
      clearInterval(heartbeat);
      this.activeAttempts.delete(claim.attempt.id);
      this.metrics.decrementGauge("tandem_worker_active_attempts");
      this.metrics.observe(
        "tandem_worker_task_duration_ms",
        { role: claim.task.role },
        performance.now() - active.startedAt,
      );
    }
  }

  async executeTask(claim, signal) {
    const input = claim.task.input || {};
    const type = String(input.type || "deterministic").trim().toLowerCase();
    if (type === "model") {
      return this.executeModelTask(claim, signal);
    }
    if (type === "sandbox") {
      return this.executeSandboxTask(claim, signal);
    }
    if (type === "repository") {
      return this.executeRepositoryTask(claim, signal);
    }
    if (type !== "deterministic") {
      throw new Error(`Unsupported task input type: ${type}`);
    }
    const delayMs = clampInteger(input.delayMs, 0, 30_000, 10);
    await abortableSleep(delayMs, signal);
    return {
      type: "deterministic",
      taskKey: claim.task.key,
      role: claim.task.role,
      title: claim.task.title,
      dependencies: claim.task.dependencies.map((dependency) => ({
        key: dependency.key,
        output: dependency.output,
        error: dependency.error,
      })),
      input,
      completedBy: this.identity?.worker?.id || "worker",
      completedAt: new Date().toISOString(),
    };
  }

  async executeModelTask(claim, signal) {
    const input = claim.task.input || {};
    const messages =
      Array.isArray(input.messages) && input.messages.length
        ? input.messages
        : [
            {
              role: "system",
              content:
                "You are one specialist in a durable multi-agent workflow. Return the task result only.",
            },
            {
              role: "user",
              content: JSON.stringify({
                title: claim.task.title,
                role: claim.task.role,
                taskInput: input,
                dependencies: claim.task.dependencies,
              }),
            },
          ];
    const startedAt = performance.now();
    const response = await this.fetchWithTimeout(
      `${this.controlUrl}/internal/model/chat`,
      {
        method: "POST",
        headers: {
          ...this.workerHeaders(),
          "x-workspace-id": claim.workspaceId,
          "x-request-id": randomUUID(),
        },
        body: JSON.stringify({
          workerId: claim.attempt.workerId,
          workflowId: claim.workflowId,
          taskId: claim.task.id,
          attemptId: claim.attempt.id,
          leaseToken: claim.attempt.leaseToken,
          leaseSeconds: this.leaseSeconds,
          messages,
        }),
      },
      Math.min(claim.task.timeoutMs || 180_000, 600_000),
      signal,
    );
    if (!response.ok) {
      throw await responseError(response, "The model gateway rejected the task.");
    }
    const result = /** @type {any} */ (await response.json());
    this.metrics.observe(
      "tandem_worker_model_request_ms",
      { role: claim.task.role },
      performance.now() - startedAt,
    );
    return {
      type: "model",
      content: result.message?.content || "",
      usage: result.usage || null,
      provider: result.provider || null,
      finishReason: result.finishReason || null,
      effect: result.effect || null,
    };
  }

  async executeSandboxTask(claim, signal) {
    if (!this.sandboxUrl || !this.internalToken) {
      throw new Error("The worker is not configured for a sandbox broker.");
    }
    const input = claim.task.input || {};
    const response = await this.fetchWithTimeout(
      `${this.sandboxUrl}/internal/sandbox/jobs`,
      {
        method: "POST",
        headers: this.internalHeaders({
          "x-request-id": randomUUID(),
        }),
        body: JSON.stringify({
          workspaceId: claim.workspaceId,
          workerId: claim.attempt.workerId,
          workflowId: claim.workflowId,
          attemptId: claim.attempt.id,
          leaseToken: claim.attempt.leaseToken,
          leaseSeconds: this.leaseSeconds,
          operationKey:
            input.operationKey ||
            `sandbox:${claim.workflowId}:${claim.task.id}`,
          imageDigest: input.imageDigest,
          command: input.command,
          snapshotId: input.snapshotId,
          timeoutMs: input.timeoutMs || claim.task.timeoutMs,
          memory: input.memory,
          cpus: input.cpus,
          pidsLimit: input.pidsLimit,
          input: input.input,
        }),
      },
      Math.min(claim.task.timeoutMs || 180_000, 600_000) + 30_000,
      signal,
    );
    if (!response.ok) {
      throw await responseError(response, "The sandbox broker rejected the task.");
    }
    const result = /** @type {any} */ (await response.json());
    return { type: "sandbox", job: result.job };
  }

  async executeRepositoryTask(claim, signal) {
    if (!this.repositoryUrl || !this.internalToken) {
      throw new Error("The worker is not configured for repository authority.");
    }
    const input = claim.task.input || {};
    const response = await this.fetchWithTimeout(
      `${this.repositoryUrl}/internal/repositories/changesets`,
      {
        method: "POST",
        headers: this.internalHeaders({
          "x-request-id": randomUUID(),
        }),
        body: JSON.stringify({
          workspaceId: claim.workspaceId,
          workerId: claim.attempt.workerId,
          workflowId: claim.workflowId,
          attemptId: claim.attempt.id,
          leaseToken: claim.attempt.leaseToken,
          leaseSeconds: this.leaseSeconds,
          operationKey:
            input.operationKey ||
            `repository:${claim.workflowId}:${claim.task.id}`,
          baselineHash: input.baselineHash,
          files: input.files,
        }),
      },
      180_000,
      signal,
    );
    if (!response.ok) {
      throw await responseError(response, "Repository authority rejected the task.");
    }
    const result = /** @type {any} */ (await response.json());
    return {
      type: "repository",
      changeset: result.changeset,
      replayed: result.replayed === true,
    };
  }

  async heartbeatWorker() {
    try {
      const response = await this.fetchWithTimeout(
        `${this.controlUrl}/api/worker/heartbeat`,
        {
          method: "POST",
          headers: this.workerHeaders(),
          body: "{}",
        },
        10_000,
      );
      if (!response.ok) {
        this.metrics.increment("tandem_worker_heartbeat_failures_total");
      }
    } catch {
      this.metrics.increment("tandem_worker_heartbeat_failures_total");
    }
  }

  async heartbeatAttempt(active) {
    const { claim } = active;
    try {
      const response = await this.fetchWithTimeout(
        `${this.controlUrl}/api/worker/attempts/${claim.attempt.id}/heartbeat`,
        {
          method: "POST",
          headers: this.workerHeaders(),
          body: JSON.stringify({
            workflowId: claim.workflowId,
            leaseToken: claim.attempt.leaseToken,
            leaseSeconds: this.leaseSeconds,
          }),
        },
        10_000,
      );
      if (response.status === 409) {
        active.leaseLost = true;
        active.controller.abort(abortError("The task lease was lost."));
        this.metrics.increment("tandem_worker_lease_losses_total");
        return;
      }
      if (!response.ok) {
        active.heartbeatFailed = true;
        this.metrics.increment("tandem_worker_attempt_heartbeat_failures_total");
        return;
      }
      const result = /** @type {any} */ (await response.json());
      if (result.cancelRequested) {
        active.controller.abort(abortError("The workflow was cancelled."));
        this.metrics.increment("tandem_worker_cancellations_observed_total");
      }
    } catch {
      active.heartbeatFailed = true;
      this.metrics.increment("tandem_worker_attempt_heartbeat_failures_total");
    }
  }

  async failAttempt(claim, error, cancelled) {
    try {
      const response = await this.fetchWithTimeout(
        `${this.controlUrl}/api/worker/attempts/${claim.attempt.id}/fail`,
        {
          method: "POST",
          headers: this.workerHeaders(),
          body: JSON.stringify({
            workflowId: claim.workflowId,
            leaseToken: claim.attempt.leaseToken,
            cancelled,
            error: truncate(errorMessage(error), 8_000),
          }),
        },
        15_000,
      );
      if (!response.ok && response.status !== 409) {
        throw await responseError(response, "Worker failure report was rejected.");
      }
    } catch (reportError) {
      this.metrics.increment("tandem_worker_failure_report_errors_total");
      this.logger.error?.("Worker could not report task failure", {
        attemptId: claim.attempt.id,
        error: errorMessage(reportError),
      });
    }
  }

  workerHeaders() {
    return {
      Authorization: `Bearer ${this.workerToken}`,
      "Content-Type": "application/json",
    };
  }

  internalHeaders(extra = {}) {
    return {
      Authorization: `Bearer ${this.internalToken}`,
      "Content-Type": "application/json",
      ...extra,
    };
  }

  async requestJson(pathname) {
    const response = await this.fetchWithTimeout(
      `${this.controlUrl}${pathname}`,
      { headers: this.workerHeaders() },
      20_000,
    );
    if (!response.ok) {
      throw await responseError(response, "Worker identity request failed.");
    }
    return response.json();
  }

  /**
   * @param {string} url
   * @param {RequestInit} options
   * @param {number} timeoutMs
   * @param {AbortSignal | null} [externalSignal]
   * @returns {Promise<Response>}
   */
  async fetchWithTimeout(url, options, timeoutMs, externalSignal = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Request exceeded ${timeoutMs} ms.`));
    }, timeoutMs);
    timer.unref?.();
    const abort = () => controller.abort(externalSignal?.reason);
    if (externalSignal?.aborted) abort();
    else externalSignal?.addEventListener("abort", abort, { once: true });
    try {
      return await this.fetchImpl(url, {
        ...options,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", abort);
    }
  }

  pollDelay(emptyPolls, slotIndex) {
    if (this.pollMinMs === 0) {
      return Math.min(
        this.pollMaxMs,
        10 * 2 ** Math.min(emptyPolls, 7) + ((slotIndex + this.pollIndex++) % 7) * 7,
      );
    }
    return Math.min(this.pollMaxMs, this.pollMinMs * 2 ** Math.min(emptyPolls, 5));
  }
}

/**
 * @param {Response} response
 * @param {string} fallback
 * @returns {Promise<Error & { status: number }>}
 */
async function responseError(response, fallback) {
  let detail = "";
  try {
    const body = /** @type {any} */ (await response.json());
    detail = body?.error || "";
  } catch {
    detail = await response.text().catch(() => "");
  }
  return /** @type {Error & { status: number }} */ (
    Object.assign(
      new Error(
        `${fallback} HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      ),
      { status: response.status },
    )
  );
}

function normalizeRoles(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((role) => String(role).trim()).filter(Boolean))];
}

function trimBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function abortError(message) {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function abortableSleep(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError("The task was cancelled."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(undefined);
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError("The task was cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sleep(milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), milliseconds);
    timer.unref?.();
  });
}

function truncate(value, maximum) {
  const text = String(value || "");
  return text.length <= maximum ? text : text.slice(0, maximum);
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "Unknown error");
}

function errorName(error) {
  return error && typeof error === "object" && "name" in error
    ? String(error.name)
    : "";
}
