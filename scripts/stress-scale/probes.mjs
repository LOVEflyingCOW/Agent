import { performance } from "node:perf_hooks";
import { round, stats } from "../lib/stress-tools.mjs";
import { delay, workspaceHeaders, workspaceState } from "./runtime.mjs";

export function detectDegradation(run, previous, configuration) {
  const reasons = [];
  if (run.resourceAbort) reasons.push(...run.resourceAbort.reasons);
  if (run.status5xx > 0) reasons.push(`${run.status5xx} HTTP 5xx responses`);
  if (run.networkErrors > 0) {
    reasons.push(`${run.networkErrors} network errors`);
  }
  if (run.health.p99 > configuration.maxHealthP99Ms) {
    reasons.push(
      `health p99 ${run.health.p99}ms exceeded ${configuration.maxHealthP99Ms}ms`,
    );
  }
  if (run.p99Ms > configuration.maxRequestP99Ms) {
    reasons.push(
      `request p99 ${run.p99Ms}ms exceeded ${configuration.maxRequestP99Ms}ms`,
    );
  }
  if (run.droppedIterations > 0) {
    reasons.push(`${run.droppedIterations} k6 iterations were dropped`);
  }
  if (previous && previous.qps > 0 && run.qps < previous.qps * 0.65) {
    reasons.push(
      `successful throughput fell to ${round((run.qps / previous.qps) * 100, 1)}% of the previous level`,
    );
  }
  return { degraded: reasons.length > 0, reasons };
}

export function startHealthSampler(baseUrl, intervalMs) {
  const latencies = [];
  const errors = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const startedAt = performance.now();
      try {
        const response = await fetch(`${baseUrl}/api/health/live`, {
          signal: AbortSignal.timeout(2_000),
        });
        await response.arrayBuffer();
        if (response.ok) latencies.push(performance.now() - startedAt);
        else errors.push(`HTTP ${response.status}`);
      } catch (error) {
        errors.push(String(error?.message || error));
      }
      if (running) await delay(intervalMs);
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      return {
        ...stats(latencies),
        errors: errors.length,
        errorSamples: errors.slice(0, 5),
      };
    },
  };
}

export async function testConcurrentWrites(baseUrl, fixture, count, report) {
  const headers = {
    ...workspaceHeaders(fixture),
    "Content-Type": "application/json",
  };
  const current = await fetch(`${baseUrl}/api/workspace`, { headers });
  const snapshot = await current.json();
  const body = JSON.stringify({
    state: workspaceState(8),
    revision: snapshot.revision,
  });
  const statuses = {};
  const latencies = [];
  const started = performance.now();
  await Promise.all(
    Array.from({ length: count }, async () => {
      const requestStarted = performance.now();
      const response = await fetch(`${baseUrl}/api/workspace`, {
        method: "PUT",
        headers,
        body,
        signal: AbortSignal.timeout(30_000),
      });
      await response.arrayBuffer();
      latencies.push(performance.now() - requestStarted);
      statuses[response.status] = (statuses[response.status] || 0) + 1;
    }),
  );
  const after = await fetch(`${baseUrl}/api/workspace`, { headers });
  const final = await after.json();
  const result = {
    count,
    startingRevision: snapshot.revision,
    finalRevision: final.revision,
    seconds: round((performance.now() - started) / 1_000, 3),
    p99Ms: round(percentile(latencies, 0.99), 1),
    statuses,
  };
  if (
    result.statuses["200"] !== 1 ||
    result.statuses["409"] !== count - 1 ||
    result.finalRevision !== snapshot.revision + 1
  ) {
    report.failures.push({
      stage: "contention",
      message: `Expected one 200 and ${count - 1} 409 responses; got ${JSON.stringify(statuses)}.`,
    });
  }
  return result;
}

export async function checkHealth(baseUrl) {
  const result = {};
  for (const endpoint of ["live", "ready"]) {
    const startedAt = performance.now();
    try {
      const response = await fetch(`${baseUrl}/api/health/${endpoint}`, {
        signal: AbortSignal.timeout(5_000),
      });
      await response.arrayBuffer();
      result[`${endpoint}Ok`] = response.ok;
      result[`${endpoint}Status`] = response.status;
      result[`${endpoint}Ms`] = round(performance.now() - startedAt, 1);
    } catch (error) {
      result[`${endpoint}Ok`] = false;
      result[`${endpoint}Error`] = String(error?.message || error);
    }
  }
  return result;
}

function percentile(values, target) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * target))
  ];
}
