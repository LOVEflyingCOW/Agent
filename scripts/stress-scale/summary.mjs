export function summarize(current) {
  const completed = current.runs.filter((run) => run.status === "completed");
  const stable = completed.filter((run) => !run.degradation?.degraded);
  const firstDegraded = current.runs.find((run) => run.degradation?.degraded);
  const peak = completed
    .slice()
    .sort((left, right) => right.qps - left.qps)[0];
  const rssValues = completed
    .map((run) => run.process.peakAggregateRssMiB)
    .filter(Number.isFinite);
  const handleValues = completed
    .map((run) => run.process.peakHandles)
    .filter(Number.isFinite);
  return {
    fixtureTextFiles: current.fixture?.expectedQuotaFileCount || 0,
    fixtureBytes: current.fixture?.expectedQuotaBytes || 0,
    runs: current.runs.length,
    completedRuns: completed.length,
    highestStableRate:
      stable.slice().sort((left, right) => right.targetRate - left.targetRate)[0]
        ?.targetRate || null,
    peakObservedQps: peak?.qps || 0,
    firstDegradedRate: firstDegraded?.targetRate || null,
    firstDegradedReasons: firstDegraded?.degradation?.reasons || [],
    peakServerRssMiB: rssValues.length ? Math.max(...rssValues) : 0,
    peakServerHandles: handleValues.length ? Math.max(...handleValues) : 0,
    failureCount: current.failures.length,
    observationCount: current.observations.length,
    note:
      "Mixed repository rates combine tree, file, search, and quota reads; they are not liveness-only QPS.",
  };
}

export function compactRun(run) {
  return {
    targetRate: run.targetRate,
    qps: run.qps,
    successRate: run.successRate,
    p95Ms: run.p95Ms,
    p99Ms: run.p99Ms,
    healthP99Ms: run.health.p99,
    minAvailableMemoryMiB: run.process.minAvailableMemoryMiB,
  };
}
