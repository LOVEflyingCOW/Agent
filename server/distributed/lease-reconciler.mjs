export class LeaseReconciler {
  /**
   * @param {{
   *   store: any;
   *   metrics?: any;
   *   intervalMs?: number;
   *   workspaceLimit?: number;
   *   attemptBatchSize?: number;
   *   logger?: Pick<Console, "error" | "warn">;
   * }} options
   */
  constructor({
    store,
    metrics = null,
    intervalMs = 15_000,
    workspaceLimit = 100,
    attemptBatchSize = 100,
    logger = console,
  }) {
    if (!store) {
      throw new Error("The lease reconciler requires a workflow store.");
    }
    this.store = store;
    this.metrics = metrics;
    this.intervalMs = clampInteger(intervalMs, 250, 300_000, 15_000);
    this.workspaceLimit = clampInteger(workspaceLimit, 1, 500, 100);
    this.attemptBatchSize = clampInteger(attemptBatchSize, 1, 500, 100);
    this.logger = logger;
    this.timer = null;
    this.sweeping = false;
    this.started = false;
    this.active = true;
    this.lastResult = null;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.active = true;
    this.timer = setInterval(() => {
      void this.sweep("scheduled");
    }, this.intervalMs);
    this.timer.unref?.();
    void this.sweep("startup");
  }

  async stop() {
    this.started = false;
    this.active = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.sweeping) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async sweep(source = "manual") {
    if (!this.active || this.sweeping) return this.lastResult;
    this.sweeping = true;
    const startedAt = performance.now();
    const result = {
      source,
      workspacesScanned: 0,
      workspacesReclaimed: 0,
      attemptsReclaimed: 0,
      failures: 0,
    };
    try {
      const workspaceIds =
        await this.store.listWorkspaceIdsWithExpiredAttempts(
          this.workspaceLimit,
        );
      result.workspacesScanned = workspaceIds.length;
      for (const workspaceId of workspaceIds) {
        try {
          const reclaimed = await this.store.reclaimExpiredAttempts(
            workspaceId,
            this.attemptBatchSize,
          );
          const count = Array.isArray(reclaimed) ? reclaimed.length : 0;
          if (count > 0) {
            result.workspacesReclaimed += 1;
            result.attemptsReclaimed += count;
          }
        } catch (error) {
          result.failures += 1;
          this.metrics?.increment(
            "tandem_lease_reconcile_workspace_failures_total",
          );
          this.logger.error?.(
            `Lease reconciliation failed for workspace ${workspaceId}`,
            error,
          );
        }
      }
      this.metrics?.increment(
        "tandem_lease_reconcile_sweeps_total",
      );
      this.metrics?.increment(
        "tandem_lease_reconcile_workspaces_total",
        {},
        result.workspacesReclaimed,
      );
      this.metrics?.increment(
        "tandem_lease_reconcile_attempts_total",
        {},
        result.attemptsReclaimed,
      );
      if (result.failures > 0) {
        this.metrics?.increment(
          "tandem_lease_reconcile_failed_sweeps_total",
        );
      }
    } catch (error) {
      result.failures += 1;
      this.metrics?.increment(
        "tandem_lease_reconcile_scan_failures_total",
      );
      this.logger.error?.("Lease reconciliation scan failed", error);
    } finally {
      const durationMs = performance.now() - startedAt;
      this.metrics?.observe(
        "tandem_lease_reconcile_duration_ms",
        {},
        durationMs,
      );
      this.metrics?.setGauge(
        "tandem_lease_reconcile_last_success_timestamp_seconds",
        {},
        result.failures === 0 ? Date.now() / 1_000 : 0,
      );
      this.lastResult = result;
      this.sweeping = false;
    }
    return result;
  }
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
