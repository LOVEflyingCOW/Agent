import { performance } from "node:perf_hooks";
import { workspaceState } from "./fixtures.mjs";

export async function testConcurrentWrites(baseUrl, bootstrap, count, report) {
  const headers = {
    Cookie: bootstrap.cookie,
    "x-csrf-token": bootstrap.csrf,
    "x-workspace-id": bootstrap.workspaceId,
    "Content-Type": "application/json",
  };
  const current = await fetch(`${baseUrl}/api/workspace`, { headers });
  const snapshot = await current.json();
  const body = JSON.stringify({
    state: workspaceState(),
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
        signal: AbortSignal.timeout(15_000),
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

export async function testRateLimitBoundary(
  baseUrl,
  count,
  effectiveLimit,
  report,
) {
  const statuses = {};
  await Promise.all(
    Array.from({ length: count }, async () => {
      const response = await fetch(`${baseUrl}/api/health/live`, {
        signal: AbortSignal.timeout(10_000),
      });
      await response.arrayBuffer();
      statuses[response.status] = (statuses[response.status] || 0) + 1;
    }),
  );
  const result = {
    requestCount: count,
    effectiveLimit,
    configuredLimit: effectiveLimit + 2,
    statuses,
  };
  if (
    result.statuses["200"] !== effectiveLimit ||
    result.statuses["429"] !== count - effectiveLimit
  ) {
    report.failures.push({
      stage: "rate_limit",
      message: `Expected ${effectiveLimit} accepted and ${count - effectiveLimit} rejected requests; got ${JSON.stringify(statuses)}.`,
    });
  }
  return result;
}

export async function verifyServerStillHealthy(baseUrl, report) {
  const live = await fetch(`${baseUrl}/api/health/live`, {
    signal: AbortSignal.timeout(5_000),
  });
  const ready = await fetch(`${baseUrl}/api/health/ready`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!live.ok || !ready.ok) {
    report.failures.push({
      stage: "post_load_health",
      message: `Post-load health failed: live=${live.status}, ready=${ready.status}.`,
    });
  }
}

function percentile(values, target) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * target))
  ];
}

function round(value, digits) {
  const scale = 10 ** digits;
  const number = Number(value);
  return Math.round((Number.isFinite(number) ? number : 0) * scale) / scale;
}
