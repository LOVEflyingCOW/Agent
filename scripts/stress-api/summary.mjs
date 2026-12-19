export function summarize(current) {
  const successful = current.closedLoop.filter(
    (result) => result.status5xx === 0 && result.networkErrors === 0,
  );
  const globalPeak =
    successful.slice().sort((left, right) => right.qps - left.qps)[0] || null;
  const endpointPeaks = {};
  for (const result of successful) {
    const previous = endpointPeaks[result.endpointName];
    if (!previous || result.qps > previous.qps) {
      endpointPeaks[result.endpointName] = result;
    }
  }
  const firstServerSaturation =
    current.closedLoop
      .filter(
        (result) =>
          result.serverCorePercent >= 90 ||
          result.p99Ms >= 500 ||
          result.status5xx > 0 ||
          result.networkErrors > 0,
      )
      .sort((left, right) => {
        if (left.endpointName !== right.endpointName) {
          return left.endpointName.localeCompare(right.endpointName);
        }
        return (left.vus || left.rate || 0) - (right.vus || right.rate || 0);
      })[0] || null;
  return {
    globalPeak: globalPeak ? compactResult(globalPeak) : null,
    endpointPeaks: Object.fromEntries(
      Object.entries(endpointPeaks).map(([endpoint, result]) => [
        endpoint,
        compactResult(result),
      ]),
    ),
    firstObservedSaturation: firstServerSaturation
      ? compactResult(firstServerSaturation)
      : null,
    failureCount: current.failures.length,
    observationCount: current.observations.length,
  };
}

function compactResult(result) {
  return {
    endpoint: result.endpointName,
    mode: result.mode,
    vus: result.vus,
    targetRate: result.rate,
    qps: result.qps,
    attemptedQps: result.attemptedQps,
    successRate: result.successRate,
    p50Ms: result.p50Ms,
    p95Ms: result.p95Ms,
    p99Ms: result.p99Ms,
    maxMs: result.maxMs,
    serverCorePercent: result.serverCorePercent,
    generatorCpuPercent: result.generatorCpuPercent,
    systemCpuPercent: result.systemCpuPercent,
    status2xx: result.status2xx,
    status4xx: result.status4xx,
    status5xx: result.status5xx,
    statusCodes: result.statusCodes,
    networkErrors: result.networkErrors,
    droppedIterations: result.droppedIterations,
  };
}
