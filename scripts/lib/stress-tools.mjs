import os from "node:os";

export const DEFAULT_PERCENTILES = [0.5, 0.95, 0.99];

export function parseArguments(values) {
  const result = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value.startsWith("--")) continue;
    const [rawKey, inlineValue] = value.slice(2).split("=", 2);
    if (inlineValue !== undefined) {
      result[rawKey] = inlineValue;
      continue;
    }
    const next = values[index + 1];
    if (next && !next.startsWith("--")) {
      result[rawKey] = next;
      index += 1;
    } else {
      result[rawKey] = true;
    }
  }
  return result;
}

export function positiveInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.trunc(number);
}

export function parseIntegerList(value, options = {}) {
  if (value === undefined || value === null || value === "") return [];
  const minimum = options.minimum ?? 1;
  const maximum = options.maximum ?? Number.MAX_SAFE_INTEGER;
  const entries = String(value)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of entries) {
    const number = Number(entry);
    if (
      !Number.isInteger(number) ||
      number < minimum ||
      number > maximum
    ) {
      throw new RangeError(
        `Level ${entry} must be an integer between ${minimum} and ${maximum}.`,
      );
    }
  }
  return validateAscendingLevels(
    entries.map((entry) => Number(entry)),
    options,
  );
}

export function validateAscendingLevels(values, options = {}) {
  if (!Array.isArray(values)) {
    throw new TypeError("Levels must be an array.");
  }
  const minimum = options.minimum ?? 1;
  const maximum = options.maximum ?? Number.MAX_SAFE_INTEGER;
  const unique = [...new Set(values)];
  for (const value of unique) {
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
      throw new RangeError(
        `Level ${value} must be an integer between ${minimum} and ${maximum}.`,
      );
    }
  }
  return unique.sort((left, right) => left - right);
}

export function stats(values, percentiles = DEFAULT_PERCENTILES) {
  const clean = values
    .map(Number)
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  if (!clean.length) {
    return {
      samples: 0,
      min: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      max: 0,
      mean: 0,
    };
  }
  const result = {
    samples: clean.length,
    min: round(clean[0], 1),
    p50: round(percentile(clean, 0.5), 1),
    p95: round(percentile(clean, 0.95), 1),
    p99: round(percentile(clean, 0.99), 1),
    max: round(clean[clean.length - 1], 1),
    mean: round(
      clean.reduce((sum, value) => sum + value, 0) / clean.length,
      1,
    ),
  };
  for (const target of percentiles) {
    if (target === 0.5 || target === 0.95 || target === 0.99) continue;
    result[`p${Math.round(target * 100)}`] = round(percentile(clean, target), 1);
  }
  return result;
}

export function percentile(sortedOrUnsorted, target) {
  if (!sortedOrUnsorted.length) return 0;
  const sorted = sortedOrUnsorted
    .map(Number)
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  if (!sorted.length) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * target) - 1),
  );
  return sorted[index];
}

export function intervals(values) {
  const result = [];
  for (let index = 1; index < values.length; index += 1) {
    const delta = Number(values[index]) - Number(values[index - 1]);
    if (Number.isFinite(delta)) result.push(delta);
  }
  return result;
}

export function round(value, digits = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  const scale = 10 ** digits;
  return Math.round(number * scale) / scale;
}

export function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function environmentSnapshot(extra = {}) {
  return {
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model || "unknown",
    logicalCpuCount: os.cpus().length,
    totalMemoryGiB: round(os.totalmem() / 1024 ** 3, 1),
    freeMemoryGiBAtStart: round(os.freemem() / 1024 ** 3, 1),
    ...extra,
  };
}

export function assessResourcePressure(
  resource,
  limits = {},
  thresholds = {},
) {
  const reasons = [];
  if (
    Number.isFinite(limits.maxProcessCount) &&
    resource.peakProcessCount > limits.maxProcessCount
  ) {
    reasons.push(
      `process tree peaked at ${resource.peakProcessCount}, above ${limits.maxProcessCount}`,
    );
  }
  if (
    Number.isFinite(limits.maxAggregateRssMiB) &&
    resource.peakAggregateRssMiB > limits.maxAggregateRssMiB
  ) {
    reasons.push(
      `aggregate RSS peaked at ${resource.peakAggregateRssMiB} MiB, above ${limits.maxAggregateRssMiB} MiB`,
    );
  }
  if (
    Number.isFinite(limits.maxHandles) &&
    resource.peakHandles > limits.maxHandles
  ) {
    reasons.push(
      `handle count peaked at ${resource.peakHandles}, above ${limits.maxHandles}`,
    );
  }
  if (
    Number.isFinite(limits.minAvailableMemoryMiB) &&
    Number.isFinite(resource.minAvailableMemoryMiB) &&
    resource.minAvailableMemoryMiB < limits.minAvailableMemoryMiB
  ) {
    reasons.push(
      `available memory fell to ${resource.minAvailableMemoryMiB} MiB, below ${limits.minAvailableMemoryMiB} MiB`,
    );
  }
  if (
    Number.isFinite(thresholds.maxHealthP99Ms) &&
    resource.healthP99Ms > thresholds.maxHealthP99Ms
  ) {
    reasons.push(
      `health p99 ${resource.healthP99Ms}ms exceeded ${thresholds.maxHealthP99Ms}ms`,
    );
  }
  if (
    Number.isFinite(thresholds.maxFirstTokenP99Ms) &&
    resource.firstTokenP99Ms > thresholds.maxFirstTokenP99Ms
  ) {
    reasons.push(
      `first-token p99 ${resource.firstTokenP99Ms}ms exceeded ${thresholds.maxFirstTokenP99Ms}ms`,
    );
  }
  if (
    Number.isFinite(thresholds.maxEventIntervalP99Ms) &&
    resource.eventIntervalP99Ms > thresholds.maxEventIntervalP99Ms
  ) {
    reasons.push(
      `event-interval p99 ${resource.eventIntervalP99Ms}ms exceeded ${thresholds.maxEventIntervalP99Ms}ms`,
    );
  }
  if (
    Number.isFinite(thresholds.maxStreamFailures) &&
    resource.streamFailures > thresholds.maxStreamFailures
  ) {
    reasons.push(
      `stream failures ${resource.streamFailures} exceeded ${thresholds.maxStreamFailures}`,
    );
  }
  return { pressure: reasons.length > 0, reasons };
}

export function classifyStressRunStatus({ failures = [], levels = [] } = {}) {
  if (failures.length > 0) return "failed_assertions";
  if (levels.some((level) => level?.degradation?.degraded === true)) {
    return "degraded";
  }
  return "passed";
}

export function classifyDagCapacityRunStatus({
  failures = [],
  levels = [],
} = {}) {
  if (failures.length > 0) return "failed_assertions";
  if (levels.some((level) => level?.resourceAbort)) return "resource_limited";
  if (levels.some((level) => level?.degradation?.degraded === true)) {
    return "degraded";
  }
  return "passed";
}

export function classifySseCapacityRunStatus({
  failures = [],
  levels = [],
} = {}) {
  if (failures.length > 0) return "failed_assertions";
  if (levels.some((level) => level?.resourceAbort)) return "resource_limited";
  if (levels.some((level) => level?.degradation?.degraded === true)) {
    return "degraded";
  }
  return "passed";
}

export function summarizeDagCapacityLevels(levels = []) {
  const completedLevels = levels.filter(
    (level) =>
      level?.launchedDags > 0 &&
      level.completed === level.launchedDags &&
      !level.resourceAbort,
  );
  const firstDegraded =
    levels.find((level) => level?.degradation?.degraded) || null;
  const firstResourceLimited =
    levels.find((level) => level?.resourceAbort) || null;

  return {
    highestSuccessfulDagConcurrency: completedLevels.at(-1)?.dagCount || 0,
    highestCompletedDags: maxMetric(levels, (level) => level?.completed),
    highestDagConcurrency: maxMetric(levels, (level) => level?.dagCount),
    highestObservedWorkers: maxMetric(
      levels,
      (level) => level?.observedWorkerCount,
    ),
    highestFirstTokenP99Ms: maxMetric(
      levels,
      (level) => level?.firstTokenMs?.p99,
    ),
    highestHealthP99Ms: maxMetric(levels, (level) => level?.healthMs?.p99),
    highestDagWallP99Ms: maxMetric(
      levels,
      (level) => level?.dagWallMs?.p99,
    ),
    highestOverlapP50Ms: maxMetric(levels, (level) => level?.overlapMs?.p50),
    firstDegradedDagConcurrency: firstDegraded?.dagCount || null,
    firstResourceLimitedDagConcurrency: firstResourceLimited?.dagCount || null,
  };
}

export function summarizeSseCapacityLevels(levels = []) {
  const completedLevels = levels.filter(
    (level) =>
      level?.launchedStreams > 0 &&
      level.completed === level.launchedStreams &&
      !level.resourceAbort,
  );
  const firstDegraded =
    levels.find((level) => level?.degradation?.degraded) || null;
  const firstResourceLimited =
    levels.find((level) => level?.resourceAbort) || null;

  return {
    highestSuccessfulConcurrency:
      completedLevels.at(-1)?.concurrency || 0,
    highestCompleted: maxMetric(levels, (level) => level?.completed),
    highestConcurrency: maxMetric(levels, (level) => level?.concurrency),
    highestFirstTokenP99Ms: maxMetric(
      completedLevels,
      (level) => level?.firstTokenMs?.p99,
    ),
    highestTokenIntervalP99Ms: maxMetric(
      completedLevels,
      (level) => level?.tokenIntervalMs?.p99,
    ),
    highestAllEventIntervalP99Ms: maxMetric(
      completedLevels,
      (level) => level?.allEventIntervalMs?.p99,
    ),
    highestHealthP99Ms: maxMetric(
      completedLevels,
      (level) => level?.healthMs?.p99,
    ),
    highestAggregateEventRate: maxMetric(
      completedLevels,
      (level) => level?.aggregateEventRate,
    ),
    highestHarnessEventLoopDelayP99Ms: maxMetric(
      completedLevels,
      (level) => level?.harness?.eventLoopDelayMs?.p99,
    ),
    highestHarnessEventLoopUtilization: maxMetric(
      completedLevels,
      (level) => level?.harness?.eventLoopUtilization?.utilization,
    ),
    degradedLevelCount: levels.filter(
      (level) => level?.degradation?.degraded === true,
    ).length,
    firstDegradedConcurrency: firstDegraded?.concurrency || null,
    firstDegradedReasons: firstDegraded?.degradation?.reasons || [],
    firstResourceLimitedConcurrency: firstResourceLimited?.concurrency || null,
  };
}

function maxMetric(levels, select) {
  const values = levels
    .map((level) => Number(select(level)))
    .filter(Number.isFinite);
  return values.length ? Math.max(...values) : 0;
}

export function aggregateProcessSamples(samples, rootPid) {
  const rootPids = new Set(
    (Array.isArray(rootPid) ? rootPid : [rootPid])
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0),
  );
  const rows = samples
    .map((sample) => ({
      sampledAt: Number(sample.sampledAt),
      processes: Array.isArray(sample.processes) ? sample.processes : [],
      availableMemoryBytes: numberOrNull(sample.availableMemoryBytes),
    }))
    .filter((sample) => Number.isFinite(sample.sampledAt));
  const normalized = rows.map((sample) => {
    const processes = sample.processes
      .map((row) => ({
        pid: Number(row.pid),
        parentPid: numberOrNull(row.parentPid),
        cpuSeconds: Number(row.cpuSeconds),
        rssBytes: Number(row.rssBytes),
        handles: Number(row.handles),
        threads: Number(row.threads),
      }))
      .filter((row) => Number.isInteger(row.pid) && row.pid > 0);
    return {
      sampledAt: sample.sampledAt,
      processes,
      cpuSeconds: sum(processes, "cpuSeconds"),
      rssBytes: sum(processes, "rssBytes"),
      handles: sum(processes, "handles"),
      threads: sum(processes, "threads"),
      processCount: processes.length,
      workerProcessCount: Math.max(
        0,
        processes.filter((row) => !rootPids.has(row.pid)).length,
      ),
      availableMemoryBytes: sample.availableMemoryBytes,
    };
  });
  if (!normalized.length) {
    return {
      samples: 0,
      peakProcessCount: 0,
      peakWorkerProcessCount: 0,
      peakAggregateRssMiB: 0,
      peakHandles: 0,
      peakThreads: 0,
      aggregateCpuPercent: 0,
      aggregateCorePercent: 0,
      minAvailableMemoryMiB: null,
    };
  }
  const first = normalized[0];
  const last = normalized[normalized.length - 1];
  const elapsedSeconds = Math.max(
    0.001,
    (last.sampledAt - first.sampledAt) / 1_000,
  );
  const cpuSeconds = Math.max(0, last.cpuSeconds - first.cpuSeconds);
  const availableMemorySamples = normalized
    .map((row) => row.availableMemoryBytes)
    .filter(Number.isFinite);
  return {
    samples: normalized.length,
    peakProcessCount: Math.max(...normalized.map((row) => row.processCount)),
    peakWorkerProcessCount: Math.max(
      ...normalized.map((row) => row.workerProcessCount),
    ),
    meanProcessCount: round(
      normalized.reduce((total, row) => total + row.processCount, 0) /
        normalized.length,
      1,
    ),
    peakAggregateRssMiB: round(
      Math.max(...normalized.map((row) => row.rssBytes)) / 1024 ** 2,
      1,
    ),
    endAggregateRssMiB: round(last.rssBytes / 1024 ** 2, 1),
    peakHandles: Math.max(...normalized.map((row) => row.handles)),
    endHandles: last.handles,
    peakThreads: Math.max(...normalized.map((row) => row.threads)),
    aggregateCorePercent: round((cpuSeconds / elapsedSeconds) * 100, 1),
    aggregateCpuPercent: round(
      (cpuSeconds / elapsedSeconds / os.cpus().length) * 100,
      2,
    ),
    minAvailableMemoryMiB: availableMemorySamples.length
      ? round(Math.min(...availableMemorySamples) / 1024 ** 2, 1)
      : null,
  };
}

function sum(rows, key) {
  return rows.reduce((total, row) => {
    const value = Number(row[key]);
    return total + (Number.isFinite(value) ? value : 0);
  }, 0);
}
