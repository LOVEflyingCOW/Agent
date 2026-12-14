export class FixedWindowRateLimiter {
  constructor({ windowMs = 60_000, max = 60, keyGenerator = defaultKey } = {}) {
    this.windowMs = Math.max(1_000, Number(windowMs) || 60_000);
    this.max = Math.max(1, Number(max) || 60);
    this.keyGenerator = keyGenerator;
    this.buckets = new Map();
  }

  middleware() {
    return (req, res, next) => {
      const now = Date.now();
      const key = this.keyGenerator(req);
      let bucket = this.buckets.get(key);
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + this.windowMs };
        this.buckets.set(key, bucket);
      }
      bucket.count += 1;
      const remaining = Math.max(0, this.max - bucket.count);
      const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1_000));
      res.setHeader("RateLimit-Limit", String(this.max));
      res.setHeader("RateLimit-Remaining", String(remaining));
      res.setHeader("RateLimit-Reset", String(resetSeconds));

      if (bucket.count > this.max) {
        res.setHeader("Retry-After", String(resetSeconds));
        res.status(429).json({
          error: {
            code: "rate_limited",
            message: "Too many requests. Try again after the current window.",
          },
          requestId: req.requestId,
        });
        return;
      }
      next();
    };
  }

  cleanup(now = Date.now()) {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }
}

export class MetricsRegistry {
  constructor() {
    this.startedAt = Date.now();
    this.requestCounts = new Map();
    this.requestDurations = [];
    this.sseActive = new Map();
    this.sseTotals = new Map();
    this.sseDurations = [];
    this.admissionAttempts = new Map();
    this.admissionDecisions = new Map();
    this.admissionDurations = [];
    this.workerClaims = new Map();
    this.workerClaimDurations = [];
    this.dbErrors = 0;
    this.rateLimitHits = 0;
    this.providerErrors = 0;
  }

  observeRequest({ method, path, status, durationMs }) {
    const key = `${method}|${sanitizePath(path)}|${status}`;
    this.requestCounts.set(key, (this.requestCounts.get(key) || 0) + 1);
    this.requestDurations.push(Math.max(0, Number(durationMs) || 0));
    if (this.requestDurations.length > 2_000) {
      this.requestDurations.splice(0, this.requestDurations.length - 2_000);
    }
    if (status === 429) this.rateLimitHits += 1;
  }

  observeDatabaseError() {
    this.dbErrors += 1;
  }

  observeProviderError() {
    this.providerErrors += 1;
  }

  startSseStream(res, scope = "unknown") {
    const normalizedScope = normalizeMetricLabel(scope, "unknown");
    const registry = this;
    const startedAt = Date.now();
    let finalized = false;
    let outcome = null;
    registry.sseActive.set(
      normalizedScope,
      (registry.sseActive.get(normalizedScope) || 0) + 1,
    );

    const lifecycle = {
      scope: normalizedScope,
      get outcome() {
        return outcome;
      },
      markOutcome(value) {
        if (!finalized && !outcome) {
          outcome = normalizeSseOutcome(value);
        }
        return outcome;
      },
      markSlowClient() {
        return lifecycle.markOutcome("slow_client");
      },
      finalize(value) {
        if (value) lifecycle.markOutcome(value);
        if (finalized) return outcome;
        finalized = true;
        outcome ||= "completed";
        const active = Math.max(
          0,
          (registry.sseActive.get(normalizedScope) || 1) - 1,
        );
        if (active) {
          registry.sseActive.set(normalizedScope, active);
        } else {
          registry.sseActive.delete(normalizedScope);
        }
        const totalKey = `${normalizedScope}|${outcome}`;
        registry.sseTotals.set(
          totalKey,
          (registry.sseTotals.get(totalKey) || 0) + 1,
        );
        pushBounded(
          registry.sseDurations,
          Math.max(0, Date.now() - startedAt),
          2_000,
        );
        return outcome;
      },
    };

    res.tandemSseLifecycle = lifecycle;
    res.once("finish", () => lifecycle.finalize("completed"));
    res.once("close", () => lifecycle.finalize("cancelled"));
    res.once("error", () => lifecycle.finalize("failed"));
    return lifecycle;
  }

  /**
   * @param {{ scope?: unknown; durationMs?: unknown }} [input]
   */
  observeAdmissionAttempt({ scope, durationMs } = {}) {
    const normalizedScope = normalizeMetricLabel(scope, "unknown");
    this.admissionAttempts.set(
      normalizedScope,
      (this.admissionAttempts.get(normalizedScope) || 0) + 1,
    );
    pushBounded(
      this.admissionDurations,
      Math.max(0, Number(durationMs) || 0),
      2_000,
    );
  }

  observeAdmissionDecision(scope, decision) {
    const normalizedScope = normalizeMetricLabel(scope, "unknown");
    const normalizedDecision =
      decision === "accepted" ? "accepted" : "rejected";
    const key = `${normalizedScope}|${normalizedDecision}`;
    this.admissionDecisions.set(
      key,
      (this.admissionDecisions.get(key) || 0) + 1,
    );
  }

  observeWorkerClaim(outcome, durationMs) {
    const normalizedOutcome = ["claimed", "empty", "error"].includes(outcome)
      ? outcome
      : "error";
    this.workerClaims.set(
      normalizedOutcome,
      (this.workerClaims.get(normalizedOutcome) || 0) + 1,
    );
    pushBounded(
      this.workerClaimDurations,
      Math.max(0, Number(durationMs) || 0),
      2_000,
    );
  }

  snapshot() {
    return {
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1_000),
      requests: Array.from(this.requestCounts, ([key, count]) => ({
        key,
        count,
      })),
      durationMs: durationSnapshot(this.requestDurations),
      dbErrors: this.dbErrors,
      rateLimitHits: this.rateLimitHits,
      providerErrors: this.providerErrors,
      sse: {
        active: mapEntries(this.sseActive),
        totals: mapEntries(this.sseTotals),
        durationMs: durationSnapshot(this.sseDurations),
      },
      admission: {
        attempts: mapEntries(this.admissionAttempts),
        decisions: mapEntries(this.admissionDecisions),
        durationMs: durationSnapshot(this.admissionDurations),
      },
      workerClaims: {
        outcomes: mapEntries(this.workerClaims),
        durationMs: durationSnapshot(this.workerClaimDurations),
      },
    };
  }

  renderPrometheus(runtimeMetrics = null) {
    const snapshot = this.snapshot();
    const lines = [
      "# HELP tandem_uptime_seconds Process uptime in seconds.",
      "# TYPE tandem_uptime_seconds gauge",
      `tandem_uptime_seconds ${snapshot.uptimeSeconds}`,
      "# HELP tandem_http_requests_total HTTP requests by method, route, and status.",
      "# TYPE tandem_http_requests_total counter",
    ];
    for (const item of snapshot.requests) {
      const [method, route, status] = item.key.split("|");
      lines.push(
        `tandem_http_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status="${escapeLabel(status)}"} ${item.count}`,
      );
    }
    lines.push(
      "# HELP tandem_http_request_duration_ms Request duration percentile.",
      "# TYPE tandem_http_request_duration_ms gauge",
      `tandem_http_request_duration_ms{quantile="0.5"} ${snapshot.durationMs.p50}`,
      `tandem_http_request_duration_ms{quantile="0.95"} ${snapshot.durationMs.p95}`,
      `tandem_http_request_duration_ms{quantile="0.99"} ${snapshot.durationMs.p99}`,
      "# HELP tandem_database_errors_total Database operation errors.",
      "# TYPE tandem_database_errors_total counter",
      `tandem_database_errors_total ${snapshot.dbErrors}`,
      "# HELP tandem_rate_limit_hits_total Rate-limited requests.",
      "# TYPE tandem_rate_limit_hits_total counter",
      `tandem_rate_limit_hits_total ${snapshot.rateLimitHits}`,
      "# HELP tandem_provider_errors_total Model provider errors.",
      "# TYPE tandem_provider_errors_total counter",
      `tandem_provider_errors_total ${snapshot.providerErrors}`,
    );
    appendLabeledMetric(
      lines,
      "tandem_sse_streams_active",
      "Active server-sent event streams in this process.",
      "gauge",
      snapshot.sse.active,
      { scope: ["chat", "workflow"] },
    );
    lines.push(
      "# HELP tandem_sse_streams_total Terminal server-sent event streams in this process.",
      "# TYPE tandem_sse_streams_total counter",
    );
    for (const item of snapshot.sse.totals) {
      const [scope, outcome] = item.key.split("|");
      lines.push(
        `tandem_sse_streams_total{scope="${escapeLabel(scope)}",outcome="${escapeLabel(outcome)}"} ${item.count}`,
      );
    }
    appendPercentileMetrics(
      lines,
      "tandem_sse_duration_ms",
      "Server-sent event stream duration in milliseconds for this process.",
      snapshot.sse.durationMs,
    );

    appendLabeledMetric(
      lines,
      "tandem_admission_attempts_total",
      "Streaming admission attempts in this process.",
      "counter",
      snapshot.admission.attempts,
      { scope: ["chat", "workflow"] },
    );
    lines.push(
      "# HELP tandem_admission_decisions_total Streaming admission decisions in this process.",
      "# TYPE tandem_admission_decisions_total counter",
    );
    for (const item of snapshot.admission.decisions) {
      const [scope, decision] = item.key.split("|");
      lines.push(
        `tandem_admission_decisions_total{scope="${escapeLabel(scope)}",decision="${escapeLabel(decision)}"} ${item.count}`,
      );
    }
    appendPercentileMetrics(
      lines,
      "tandem_admission_duration_ms",
      "Streaming admission duration in milliseconds for this process.",
      snapshot.admission.durationMs,
    );

    lines.push(
      "# HELP tandem_worker_claims_total Worker claim outcomes in this process.",
      "# TYPE tandem_worker_claims_total counter",
    );
    for (const outcome of ["claimed", "empty", "error"]) {
      const count =
        snapshot.workerClaims.outcomes.find((item) => item.key === outcome)
          ?.count || 0;
      lines.push(`tandem_worker_claims_total{outcome="${outcome}"} ${count}`);
    }
    appendPercentileMetrics(
      lines,
      "tandem_worker_claim_duration_ms",
      "Worker claim duration in milliseconds for this process.",
      snapshot.workerClaims.durationMs,
    );
    if (runtimeMetrics) appendRuntimeMetrics(lines, runtimeMetrics);
    return `${lines.join("\n")}\n`;
  }
}

export function createStructuredLogger(base = console) {
  const write = (level, event, fields = {}) => {
    const payload = {
      timestamp: new Date().toISOString(),
      level,
      event,
      ...fields,
    };
    const method =
      level === "error" ? base.error : level === "warn" ? base.warn : base.log;
    method?.call(base, JSON.stringify(payload));
  };
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}

function defaultKey(req) {
  return req.auth?.user?.id || req.ip || req.socket?.remoteAddress || "unknown";
}

function sanitizePath(pathname) {
  return String(pathname || "")
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:id")
    .replace(/\/[a-zA-Z0-9_-]{8,80}(?=\/|$)/g, "/:id")
    .slice(0, 180);
}

function appendRuntimeMetrics(lines, runtime) {
  appendStatusMetric(
    lines,
    "tandem_runtime_agent_workflows",
    "Durable agent workflows by status.",
    runtime.agentWorkflows,
  );
  appendStatusMetric(
    lines,
    "tandem_runtime_agent_tasks",
    "Durable agent tasks by status.",
    runtime.agentTasks,
  );
  appendStatusMetric(
    lines,
    "tandem_runtime_task_attempts",
    "Durable task attempts by status.",
    runtime.taskAttempts,
  );
  lines.push(
    "# HELP tandem_runtime_queue_depth Durable ready and retry-delayed task queue depth.",
    "# TYPE tandem_runtime_queue_depth gauge",
    `tandem_runtime_queue_depth{state="ready"} ${Number(runtime.queue?.ready) || 0}`,
    `tandem_runtime_queue_depth{state="retry_delayed"} ${Number(runtime.queue?.retryDelayed) || 0}`,
  );
  appendPercentileMetrics(
    lines,
    "tandem_runtime_task_claim_latency_ms",
    "Duration from task availability to worker claim.",
    runtime.taskClaimLatencyMs,
  );
  lines.push(
    "# HELP tandem_runtime_task_events_total Durable retry and lease-expiry events.",
    "# TYPE tandem_runtime_task_events_total counter",
    `tandem_runtime_task_events_total{type="retry"} ${Number(runtime.taskEvents?.retry) || 0}`,
    `tandem_runtime_task_events_total{type="lease_expired"} ${Number(runtime.taskEvents?.leaseExpired) || 0}`,
    "# HELP tandem_runtime_workers Workers by derived availability state.",
    "# TYPE tandem_runtime_workers gauge",
  );
  for (const status of ["online", "stale", "disabled"]) {
    lines.push(
      `tandem_runtime_workers{status="${status}"} ${Number(runtime.workers?.statuses?.[status]) || 0}`,
    );
  }
  lines.push(
    "# HELP tandem_runtime_worker_running_tasks Running task attempts on active workers.",
    "# TYPE tandem_runtime_worker_running_tasks gauge",
    `tandem_runtime_worker_running_tasks ${Number(runtime.workers?.runningTasks) || 0}`,
    "# HELP tandem_runtime_worker_saturated Online workers at their concurrency limit.",
    "# TYPE tandem_runtime_worker_saturated gauge",
    `tandem_runtime_worker_saturated ${Number(runtime.workers?.saturated) || 0}`,
    "# HELP tandem_runtime_admission_leases Active durable admission leases.",
    "# TYPE tandem_runtime_admission_leases gauge",
  );
  for (const item of runtime.admissionLeases || []) {
    lines.push(
      `tandem_runtime_admission_leases{scope="${escapeLabel(item.scope)}"} ${Number(item.active) || 0}`,
    );
  }
  lines.push(
    "# HELP tandem_runtime_sandbox_runs_total Completed attempts by sandbox outcome.",
    "# TYPE tandem_runtime_sandbox_runs_total counter",
  );
  for (const outcome of ["success", "failure", "unknown"]) {
    lines.push(
      `tandem_runtime_sandbox_runs_total{outcome="${outcome}"} ${Number(runtime.sandboxRuns?.[outcome]) || 0}`,
    );
  }
}

function appendStatusMetric(lines, name, help, values = {}) {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
  for (const [status, count] of Object.entries(values || {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    lines.push(`${name}{status="${escapeLabel(status)}"} ${Number(count) || 0}`);
  }
}

function appendPercentileMetrics(lines, name, help, values = {}) {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
  for (const [quantile, property] of [
    ["0.5", "p50"],
    ["0.95", "p95"],
    ["0.99", "p99"],
  ]) {
    lines.push(
      `${name}{quantile="${quantile}"} ${Number(values?.[property]) || 0}`,
    );
  }
}

function appendLabeledMetric(
  lines,
  name,
  help,
  type,
  entries,
  defaults = {},
) {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  const [labelName, defaultValues = []] = Object.entries(defaults)[0] || [
    "key",
    [],
  ];
  const counts = new Map(
    (entries || []).map((item) => [item.key, Number(item.count) || 0]),
  );
  for (const value of defaultValues) {
    if (!counts.has(value)) counts.set(value, 0);
  }
  for (const [value, count] of Array.from(counts).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    lines.push(`${name}{${labelName}="${escapeLabel(value)}"} ${count}`);
  }
}

function durationSnapshot(values) {
  const durations = [...values].sort((left, right) => left - right);
  return {
    count: durations.length,
    p50: percentile(durations, 50),
    p95: percentile(durations, 95),
    p99: percentile(durations, 99),
  };
}

function percentile(durations, value) {
  if (!durations.length) return 0;
  const index = Math.min(
    durations.length - 1,
    Math.max(0, Math.ceil((value / 100) * durations.length) - 1),
  );
  return Math.round(durations[index] * 100) / 100;
}

function pushBounded(values, value, limit) {
  values.push(value);
  if (values.length > limit) values.splice(0, values.length - limit);
}

function mapEntries(map) {
  return Array.from(map, ([key, count]) => ({ key, count })).sort((left, right) =>
    left.key.localeCompare(right.key),
  );
}

function normalizeMetricLabel(value, fallback) {
  return String(value || fallback)
    .replaceAll(/[^a-zA-Z0-9_.:-]/g, "_")
    .slice(0, 80);
}

function normalizeSseOutcome(value) {
  return ["completed", "failed", "cancelled", "slow_client"].includes(value)
    ? value
    : "failed";
}

function escapeLabel(value) {
  return String(value || "").replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}
