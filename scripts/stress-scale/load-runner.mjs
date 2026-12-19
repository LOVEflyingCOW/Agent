import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  startProcessTreeSampler,
  stopProcessTreeSampler,
} from "../lib/process-tree-sampler.mjs";
import {
  aggregateProcessSamples,
  assessResourcePressure,
  round,
} from "../lib/stress-tools.mjs";
import { startHealthSampler } from "./probes.mjs";
import {
  appendBounded,
  delay,
  k6Command,
  tail,
} from "./runtime.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");
const mixedLoadScript = path.join(
  projectRoot,
  "scripts",
  "load",
  "mixed-api-load.js",
);
const processSamplerScript = path.join(
  projectRoot,
  "scripts",
  "load",
  "process-sampler.ps1",
);
const outputDirectory = path.join(projectRoot, "tmp", "scale-stress");

export async function runMixedLoad({
  targetRate,
  durationSeconds,
  label,
  tandem,
  bootstrap,
  profile,
  report,
}) {
  const runId = `${Date.now()}-${label}`;
  const summaryPath = path.join(outputDirectory, `summary-${runId}.json`);
  const healthSampler = startHealthSampler(
    tandem.baseUrl,
    profile.healthIntervalMs,
  );
  const startedAt = performance.now();
  const child = spawn(
    k6Command(),
    [
      "run",
      "--quiet",
      `--summary-export=${summaryPath}`,
      mixedLoadScript,
    ],
    {
      cwd: projectRoot,
      env: {
        ...process.env,
        BASE_URL: tandem.baseUrl,
        COOKIE: bootstrap.cookie,
        CSRF: bootstrap.csrf,
        WORKSPACE_ID: bootstrap.workspaceId,
        MODE: "open",
        VUS: String(Math.max(25, Math.ceil(targetRate / 4))),
        MAX_VUS: String(Math.max(1_000, targetRate * 4)),
        RATE: String(targetRate),
        DURATION: `${durationSeconds}s`,
        TIMEOUT: "20s",
        MIX: profile.mix,
        REPRESENTATIVE_PATH: encodeURIComponent(
          report.fixture.representativePath,
        ),
        SEARCH_QUERY: encodeURIComponent(report.fixture.searchNeedle),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const stdout = [];
  const stderr = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => appendBounded(stdout, chunk));
  child.stderr.on("data", (chunk) => appendBounded(stderr, chunk));
  const exitPromise = once(child, "exit").then(([code, signal]) => ({
    code,
    signal,
  }));
  let resourceAbort = null;
  const processSampler = startProcessTreeSampler({
    scriptPath: processSamplerScript,
    cwd: projectRoot,
    rootPids: [tandem.child.pid],
    intervalMs: 250,
    discoveryIntervalMs: 1_000,
    onSample: () => {
      if (resourceAbort) return;
      const current = aggregateProcessSamples(
        processSampler.samples,
        tandem.child.pid,
      );
      const pressure = assessResourcePressure(current, {
        minAvailableMemoryMiB: profile.minAvailableMemoryMiB,
        maxProcessCount: profile.maxProcessCount,
      });
      if (pressure.pressure) {
        resourceAbort = {
          reasons: pressure.reasons,
          observedAtMs: round(performance.now() - startedAt, 1),
          process: current,
        };
        child.kill("SIGKILL");
      }
    },
  });

  const samplerReadyMs = await waitForProcessSamples(processSampler, 1, 5_000);
  if (samplerReadyMs === null) {
    throw new Error(`Process sampler did not produce a sample for ${label}.`);
  }
  const timeout = cancellableDelay((durationSeconds + 60) * 1_000);
  const exit = await Promise.race([exitPromise, timeout]);
  timeout.clear();
  if (!exit) {
    child.kill("SIGKILL");
    throw new Error(`k6 mixed workload timed out for ${label}.`);
  }
  const elapsedSeconds = (performance.now() - startedAt) / 1_000;
  await waitForProcessSamples(processSampler, 2, 3_000);
  const samples = await stopProcessTreeSampler(processSampler);
  const health = await healthSampler.stop();
  const processSummary = aggregateProcessSamples(samples, tandem.child.pid);
  if (exit.code !== 0 && !resourceAbort && !health.errors.length) {
    throw new Error(
      `k6 mixed workload failed for ${label} (${exit.code}).\n${stderr.join("")}\n${stdout.join("")}`,
    );
  }
  if (!readFileExists(summaryPath)) {
    return {
      label,
      targetRate,
      durationSeconds,
      status: resourceAbort ? "resource_aborted" : "failed",
      resourceAbort,
      health,
      process: processSummary,
      qps: 0,
      attemptedQps: 0,
      successRate: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      requests: 0,
      droppedIterations: 0,
      interruptedIterations: 0,
      status5xx: 0,
      networkErrors: 0,
      operationCounts: {},
      operationLatencies: {},
      stderrTail: tail(stderr.join(""), 2_000),
    };
  }

  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  const metrics = summary.metrics || {};
  const requests = metricCount(metrics.http_reqs);
  const successfulRequests = metricCount(metrics.stress_status_2xx);
  const attemptedQps = metricRate(metrics.http_reqs);
  const verifiedSuccessRate = metricRate(metrics.stress_success_rate);
  const qps =
    attemptedQps > 0 && verifiedSuccessRate >= 0
      ? attemptedQps * verifiedSuccessRate
      : elapsedSeconds > 0
        ? successfulRequests / elapsedSeconds
        : 0;
  const result = {
    label,
    targetRate,
    durationSeconds,
    elapsedSeconds: round(elapsedSeconds, 3),
    samplerReadyMs: round(samplerReadyMs, 1),
    status: resourceAbort ? "resource_aborted" : "completed",
    qps: round(qps, 1),
    attemptedQps: round(attemptedQps, 1),
    successRate: round(verifiedSuccessRate * 100, 3),
    verifiedSuccesses: Math.round(requests * verifiedSuccessRate),
    requests,
    p50Ms: round(metricValue(metrics.http_req_duration, "med"), 1),
    p95Ms: round(metricValue(metrics.http_req_duration, "p(95)"), 1),
    p99Ms: round(metricValue(metrics.http_req_duration, "p(99)"), 1),
    maxMs: round(metricValue(metrics.http_req_duration, "max"), 1),
    status2xx: successfulRequests,
    status4xx: metricCount(metrics.stress_status_4xx),
    status5xx: metricCount(metrics.stress_status_5xx),
    networkErrors: metricCount(metrics.stress_network_errors),
    droppedIterations: metricCount(metrics.dropped_iterations),
    interruptedIterations: metricCount(metrics.interrupted_iterations),
    operationCounts: Object.fromEntries(
      ["tree", "file", "search", "quota"].map((operation) => [
        operation,
        metricCount(metrics[`mixed_${operation}_requests`]),
      ]),
    ),
    operationLatencies: Object.fromEntries(
      ["tree", "file", "search", "quota"].map((operation) => [
        operation,
        {
          p50Ms: round(
            metricValue(metrics[`mixed_${operation}_duration`], "med"),
            1,
          ),
          p95Ms: round(
            metricValue(metrics[`mixed_${operation}_duration`], "p(95)"),
            1,
          ),
          p99Ms: round(
            metricValue(metrics[`mixed_${operation}_duration`], "p(99)"),
            1,
          ),
        },
      ]),
    ),
    health,
    process: processSummary,
    resourceAbort,
    k6ExitCode: exit.code,
    k6Signal: exit.signal,
    stderrTail: tail(stderr.join(""), 2_000),
  };
  if (result.status5xx > 0 || result.networkErrors > 0) {
    report.observations.push({
      stage: "mixed_load",
      targetRate,
      message: `${result.status5xx} HTTP 5xx and ${result.networkErrors} network errors.`,
    });
  }
  if (resourceAbort) {
    report.observations.push({
      stage: "resource_breaker",
      targetRate,
      message: resourceAbort.reasons.join("; "),
    });
  }
  return result;
}

function metricCount(metric) {
  return numberOrZero(metric?.count ?? metric?.values?.count);
}

function metricRate(metric) {
  return numberOrZero(
    metric?.rate ??
      metric?.value ??
      metric?.values?.rate ??
      metric?.values?.value,
  );
}

function metricValue(metric, key) {
  return numberOrZero(metric?.[key] ?? metric?.values?.[key]);
}

function numberOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function readFileExists(filePath) {
  try {
    readFileSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function cancellableDelay(milliseconds) {
  let timer = null;
  const promise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), milliseconds);
    timer.unref?.();
  });
  promise.clear = () => {
    if (timer) clearTimeout(timer);
  };
  return promise;
}

async function waitForProcessSamples(sampler, minimum, timeoutMs) {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMs) {
    if (sampler.samples.length >= minimum) {
      return performance.now() - startedAt;
    }
    await delay(25);
  }
  return null;
}
