const DEFAULT_BUCKETS = [
  5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000,
  60_000,
];

export class RuntimeMetrics {
  /**
   * @param {{
   *   service: string;
   *   instanceId?: string | number;
   *   now?: () => number;
   * }} options
   */
  constructor({ service, instanceId = process.pid, now = Date.now }) {
    this.service = sanitizeLabelValue(service);
    this.instanceId = sanitizeLabelValue(instanceId);
    this.now = now;
    this.startedAt = now();
    this.counters = new Map();
    this.gauges = new Map();
    this.histograms = new Map();
  }

  increment(name, labels = {}, value = 1) {
    if (!Number.isFinite(value) || value < 0) return;
    const counterName = normalizeCounterName(name);
    const key = metricKey(counterName, labels);
    const current = this.counters.get(key);
    this.counters.set(key, {
      name: counterName,
      labels: normalizeLabels(labels),
      value: (current?.value || 0) + value,
    });
  }

  setGauge(name, labels, value) {
    if (!Number.isFinite(value)) return;
    const key = metricKey(name, labels);
    this.gauges.set(key, {
      name: normalizeMetricName(name),
      labels: normalizeLabels(labels),
      value,
    });
  }

  incrementGauge(name, labels = {}, value = 1) {
    if (!Number.isFinite(value)) return;
    const key = metricKey(name, labels);
    const current = this.gauges.get(key);
    this.gauges.set(key, {
      name: normalizeMetricName(name),
      labels: normalizeLabels(labels),
      value: Number(current?.value || 0) + value,
    });
  }

  decrementGauge(name, labels = {}, value = 1) {
    this.incrementGauge(name, labels, -Math.abs(value));
  }

  observe(name, labels, value) {
    if (!Number.isFinite(value) || value < 0) return;
    const key = metricKey(name, labels);
    const current = this.histograms.get(key) || {
      name: normalizeMetricName(name),
      labels: normalizeLabels(labels),
      buckets: DEFAULT_BUCKETS.map((bucket) => ({ bucket, count: 0 })),
      count: 0,
      sum: 0,
    };
    current.count += 1;
    current.sum += value;
    for (const bucket of current.buckets) {
      if (value <= bucket.bucket) bucket.count += 1;
    }
    this.histograms.set(key, current);
  }

  snapshot() {
    return {
      service: this.service,
      instanceId: this.instanceId,
      uptimeSeconds: Math.max(0, (this.now() - this.startedAt) / 1_000),
      counters: [...this.counters.values()].map((item) => ({ ...item })),
      gauges: [...this.gauges.values()].map((item) => ({ ...item })),
      histograms: [...this.histograms.values()].map((item) => ({
        ...item,
        buckets: item.buckets.map((bucket) => ({ ...bucket })),
      })),
    };
  }

  render() {
    const lines = [];
    const baseLabels = {
      service: this.service,
      instance: this.instanceId,
    };
    lines.push(
      "# HELP tandem_uptime_seconds Runtime process uptime.",
      "# TYPE tandem_uptime_seconds gauge",
      renderSample(
        "tandem_uptime_seconds",
        baseLabels,
        Math.max(0, (this.now() - this.startedAt) / 1_000),
      ),
    );
    for (const item of this.counters.values()) {
      lines.push(
        `# TYPE ${item.name}_total counter`,
        renderSample(`${item.name}_total`, { ...baseLabels, ...item.labels }, item.value),
      );
    }
    for (const item of this.gauges.values()) {
      lines.push(
        `# TYPE ${item.name} gauge`,
        renderSample(item.name, { ...baseLabels, ...item.labels }, item.value),
      );
    }
    for (const item of this.histograms.values()) {
      lines.push(`# TYPE ${item.name} histogram`);
      for (const bucket of item.buckets) {
        lines.push(
          renderSample(
            `${item.name}_bucket`,
            {
              ...baseLabels,
              ...item.labels,
              le: String(bucket.bucket),
            },
            bucket.count,
          ),
        );
      }
      lines.push(
        renderSample(
          `${item.name}_bucket`,
          { ...baseLabels, ...item.labels, le: "+Inf" },
          item.count,
        ),
        renderSample(
          `${item.name}_sum`,
          { ...baseLabels, ...item.labels },
          item.sum,
        ),
        renderSample(
          `${item.name}_count`,
          { ...baseLabels, ...item.labels },
          item.count,
        ),
      );
    }
    return `${lines.join("\n")}\n`;
  }
}

function metricKey(name, labels) {
  return `${normalizeMetricName(name)}\0${JSON.stringify(normalizeLabels(labels))}`;
}

function normalizeMetricName(value) {
  const name = String(value || "")
    .trim()
    .replaceAll(/[^a-zA-Z0-9_:]/g, "_");
  if (!name || !/^[a-zA-Z_:]/.test(name)) {
    throw new Error("The metric name is invalid.");
  }
  return name;
}

function normalizeCounterName(value) {
  return normalizeMetricName(value).replace(/_total$/, "");
}

function normalizeLabels(labels) {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return {};
  return Object.fromEntries(
    Object.entries(labels)
      .filter(([key]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => [key, sanitizeLabelValue(value)]),
  );
}

function sanitizeLabelValue(value) {
  return String(value ?? "").replaceAll(/\r?\n/g, " ").slice(0, 300);
}

function renderSample(name, labels, value) {
  const pairs = Object.entries(labels)
    .map(([key, label]) => `${key}="${escapeLabel(label)}"`)
    .join(",");
  return `${name}{${pairs}} ${Number(value)}`;
}

function escapeLabel(value) {
  return String(value)
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll('"', '\\"');
}
