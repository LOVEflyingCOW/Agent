import { randomUUID } from "node:crypto";

const DEFAULT_POLL_INTERVAL_MS = 75;
const DEFAULT_LEASE_SECONDS = 30;
const MAX_POLL_INTERVAL_MS = 2_000;
const MAX_LEASE_SECONDS = 900;

/**
 * @param {TandemRunDurableTaskWorkflowOptions} options
 * @returns {Promise<TandemDurableWorkflow>}
 */
export async function runDurableTaskWorkflow({
  store,
  workspaceId,
  workflowId,
  workerId = `local-${process.pid}-${randomUUID()}`,
  roles = null,
  executeTask,
  signal = null,
  maxConcurrency = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  leaseSeconds = DEFAULT_LEASE_SECONDS,
  onEvent = null,
  onTask = null,
  wait = sleep,
}) {
  if (!store || !workspaceId || !workflowId) {
    throw new Error("The durable task runner is missing workspace state.");
  }
  if (typeof executeTask !== "function") {
    throw new Error(
      "The durable task runner requires an executeTask callback.",
    );
  }

  const workflow = store.getAgentWorkflow(workspaceId, workflowId);
  if (!workflow) throw new Error("Agent workflow not found.");
  const concurrency = clampInteger(
    maxConcurrency ?? workflow.maxConcurrency,
    1,
    workflow.maxConcurrency,
    workflow.maxConcurrency,
  );
  const normalizedPollMs = clampInteger(
    pollIntervalMs,
    10,
    MAX_POLL_INTERVAL_MS,
    DEFAULT_POLL_INTERVAL_MS,
  );
  const normalizedLeaseSeconds = clampInteger(
    leaseSeconds,
    5,
    MAX_LEASE_SECONDS,
    DEFAULT_LEASE_SECONDS,
  );
  const active = new Set();
  let cancelled = false;

  /** @param {string} type @param {unknown} payload */
  const emit = (type, payload) => {
    const event = store.appendAgentWorkflowEvent(workspaceId, workflowId, {
      type,
      payload,
    });
    try {
      onEvent?.(event);
    } catch {
      // A disconnected stream must not roll back durable task state.
    }
    return event;
  };
  /** @param {TandemWorkflowEvent | null | undefined} event */
  const forwardEvent = (event) => {
    if (!event) return;
    try {
      onEvent?.(event);
    } catch {
      // The event is already durable; a disconnected stream is not fatal.
    }
  };
  /** @param {TandemDurableTask} task */
  const notifyTask = (task) => {
    try {
      onTask?.(task);
    } catch {
      // The database remains authoritative if presentation callbacks fail.
    }
  };

  /** @param {TandemTaskClaim} claim */
  const launch = (claim) => {
    const task = claim.task;
    const taskController = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      taskController.abort(
        new Error(
          `Task "${task.key}" exceeded its ${task.timeoutMs} ms deadline.`,
        ),
      );
    }, task.timeoutMs);
    timeout.unref?.();
    const taskSignal = signal
      ? AbortSignal.any([signal, taskController.signal])
      : taskController.signal;
    const heartbeatMs = Math.max(
      1_000,
      Math.floor((normalizedLeaseSeconds * 1_000) / 3),
    );
    let heartbeatInFlight = false;
    let heartbeatFailure = null;
    const heartbeat = setInterval(() => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      try {
        store.heartbeatAgentTaskLease(
          workspaceId,
          workflowId,
          claim.attempt.id,
          claim.attempt.leaseToken,
          { leaseSeconds: normalizedLeaseSeconds },
        );
      } catch (error) {
        heartbeatFailure = error;
        taskController.abort(error);
      } finally {
        heartbeatInFlight = false;
      }
    }, heartbeatMs);
    heartbeat.unref?.();

    const promise = (async () => {
      notifyTask({ ...task, status: "running", attempt: claim.attempt });
      try {
        const output = await executeTask({
          ...task,
          attempt: claim.attempt,
          dependencies: task.dependencies,
          signal: taskSignal,
        });
        if (taskSignal.aborted) throw taskSignal.reason || abortError();
        const completed = store.completeAgentTaskAttempt(
          workspaceId,
          workflowId,
          claim.attempt.id,
          claim.attempt.leaseToken,
          { output: output ?? {} },
        );
        notifyTask(completed.task);
        if (!completed.replayed) forwardEvent(completed.event);
      } catch (error) {
        if (heartbeatFailure !== null) {
          emit("task.lease_rejected", {
            taskId: task.id,
            key: task.key,
            attempt: claim.attempt.number,
            error: errorMessage(heartbeatFailure),
          });
          return;
        }
        const taskCancelled =
          cancelled ||
          signal?.aborted ||
          (error instanceof Error && error.name === "AbortError");
        const failureMessage = taskCancelled
          ? "Task cancelled."
          : timedOut
            ? `Task "${task.key}" exceeded its ${task.timeoutMs} ms deadline.`
            : errorMessage(error);
        try {
          const failed = store.failAgentTaskAttempt(
            workspaceId,
            workflowId,
            claim.attempt.id,
            claim.attempt.leaseToken,
            {
              error: failureMessage,
              cancelled: taskCancelled,
            },
          );
          notifyTask(failed.task);
          forwardEvent(failed.event);
        } catch (fencingError) {
          emit("task.lease_rejected", {
            taskId: task.id,
            key: task.key,
            attempt: claim.attempt.number,
            error: errorMessage(fencingError),
          });
        }
      } finally {
        clearTimeout(timeout);
        clearInterval(heartbeat);
      }
    })().finally(() => {
      active.delete(promise);
    });
    active.add(promise);
  };

  try {
    for (;;) {
      if (signal?.aborted) {
        cancelled = true;
        store.cancelAgentWorkflow(
          workspaceId,
          workflowId,
          errorMessage(signal.reason) || "Workflow cancelled.",
        );
        await settleActive(active);
        throw abortError();
      }

      const expired = store.expireAgentTaskLeases(workspaceId, workflowId);
      for (const lease of expired) {
        forwardEvent(lease.event);
      }
      const blocked = store.failBlockedAgentTasks(workspaceId, workflowId);
      for (const task of blocked) {
        forwardEvent(task.event);
      }

      const current = store.getAgentWorkflow(workspaceId, workflowId);
      if (!current) throw new Error("Agent workflow disappeared.");
      if (current.status === "cancelled") {
        cancelled = true;
        await settleActive(active);
        throw abortError();
      }
      if (current.status === "completed" || current.status === "failed") {
        await settleActive(active);
        return current;
      }
      if (current.status === "interrupted") {
        await settleActive(active);
        return current;
      }

      while (active.size < concurrency) {
        const claim = store.claimReadyAgentTask(workspaceId, workflowId, {
          workerId,
          leaseSeconds: normalizedLeaseSeconds,
          roles,
        });
        if (!claim) break;
        notifyTask({ ...claim.task, status: "running" });
        forwardEvent(claim.event);
        launch(claim);
      }

      const progress = current.progress;
      if (progress.completed === progress.total && progress.running === 0) {
        await settleActive(active);
        const finished = store.finishAgentWorkflowWithEvent(
          workspaceId,
          workflowId,
          {
            status: "completed",
          },
        );
        forwardEvent(finished.event);
        return finished.workflow;
      }
      if (
        progress.running === 0 &&
        progress.queued === 0 &&
        progress.failed > 0
      ) {
        await settleActive(active);
        const finished = store.finishAgentWorkflowWithEvent(
          workspaceId,
          workflowId,
          {
            status: "failed",
            error: "One or more required tasks failed.",
          },
        );
        forwardEvent(finished.event);
        return finished.workflow;
      }
      if (
        progress.running === 0 &&
        progress.queued === 0 &&
        progress.cancelled > 0
      ) {
        store.cancelAgentWorkflow(
          workspaceId,
          workflowId,
          "Workflow cancelled.",
        );
        throw abortError();
      }

      if (active.size) {
        await Promise.race([...active, wait(normalizedPollMs)]);
      } else {
        await wait(normalizedPollMs);
      }
    }
  } finally {
    cancelled = true;
    if (signal?.aborted && active.size) {
      await settleActive(active);
    }
  }
}

/**
 * @param {TandemRunDurableTaskWorkflowOptions} options
 * @returns {Promise<TandemDurableWorkflow>}
 */
export async function resumeDurableTaskWorkflow(options) {
  const { store, workspaceId, workflowId } = options;
  const resumed = store.resumeAgentWorkflow(workspaceId, workflowId);
  return runDurableTaskWorkflow({
    ...options,
    workflowId: resumed.id,
  });
}

/** @param {Set<Promise<void>>} active */
async function settleActive(active) {
  if (!active.size) return;
  await Promise.allSettled([...active]);
}

/** @param {number} milliseconds @returns {Promise<void>} */
function sleep(milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}

/** @param {unknown} value @param {number} minimum @param {number} maximum @param {number} fallback */
function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function abortError() {
  const error = new Error("The durable workflow was cancelled.");
  error.name = "AbortError";
  return error;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : "Unknown task failure.";
}
