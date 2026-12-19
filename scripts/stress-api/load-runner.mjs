import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  firstProcessSamples,
  lastProcessSamples,
  processCpuPercent,
  readProcesses,
  readSystemCpu,
  startProcessSampler,
  stopProcessSampler,
  systemCpuPercent,
} from "./process-metrics.mjs";
import { delay, k6Command } from "./runtime.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");
const k6Script = path.join(projectRoot, "scripts", "load", "api-load.js");
const outputDirectory = path.join(projectRoot, "tmp", "stress");

export async function runK6({
  endpointName,
  endpoint,
  context,
  serverProcess,
  vus,
  maxVus,
  durationSeconds,
  mode = "closed",
  rate = 0,
  report,
}) {
  const runId = `${Date.now()}-${endpointName}-${mode}-${vus}-${rate}`;
  const summaryPath = path.join(outputDirectory, `summary-${runId}.json`);
  const systemBefore = readSystemCpu();
  const processBefore = readProcesses([serverProcess.pid]);
  const started = performance.now();
  const child = spawn(
    k6Command(),
    [
      "run",
      "--quiet",
      `--summary-export=${summaryPath}`,
      k6Script,
    ],
    {
      cwd: projectRoot,
      env: {
        ...process.env,
        BASE_URL: context.baseUrl,
        PATH: endpoint.path,
        ENDPOINT: endpointName,
        COOKIE: endpoint.authenticated ? context.cookie : "",
        CSRF: endpoint.authenticated ? context.csrf : "",
        WORKSPACE_ID: endpoint.workspace ? context.workspaceId : "",
        VUS: String(vus),
        MAX_VUS: String(maxVus || Math.max(vus * 2, 1_000)),
        RATE: String(rate || 1),
        MODE: mode,
        DURATION: `${durationSeconds}s`,
        TIMEOUT: "15s",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const exitPromise = once(child, "exit").then(([code, signal]) => ({
    code,
    signal,
  }));
  const stdout = [];
  const stderr = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => appendBounded(stdout, chunk));
  child.stderr.on("data", (chunk) => appendBounded(stderr, chunk));

  const processSampler = startProcessSampler([serverProcess.pid, child.pid]);
  await delay(100);
  const exit = await Promise.race([
    exitPromise,
    delay((durationSeconds + 45) * 1_000).then(() => null),
  ]);
  if (!exit) {
    child.kill("SIGKILL");
    throw new Error(`k6 timed out for ${endpointName} at vus=${vus}.`);
  }
  if (exit.code !== 0) {
    throw new Error(
      `k6 failed for ${endpointName} at vus=${vus} (${exit.code}).\n${stderr.join("")}\n${stdout.join("")}`,
    );
  }
  const elapsedSeconds = (performance.now() - started) / 1_000;
  const processSamples = await stopProcessSampler(processSampler);
  const processAtStart = firstProcessSamples(
    processSamples,
    serverProcess.pid,
    child.pid,
  );
  const processAfter = lastProcessSamples(
    processSamples,
    serverProcess.pid,
    child.pid,
  );
  const systemAfter = readSystemCpu();
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  const metrics = summary.metrics || {};
  const requests = metricCount(metrics.http_reqs);
  const successfulRequests = metricCount(metrics.stress_status_2xx);
  const attemptedQps = metricRate(metrics.http_reqs);
  const successfulQps =
    metricRate(metrics.stress_status_2xx) ||
    (elapsedSeconds > 0 ? successfulRequests / elapsedSeconds : 0);
  const result = {
    endpointName,
    label: endpoint.label,
    serverPid: serverProcess.pid,
    mode,
    vus: mode === "closed" ? vus : null,
    rate: mode === "open" ? rate : null,
    durationSeconds,
    elapsedSeconds: round(elapsedSeconds, 3),
    requests,
    qps: round(successfulQps, 1),
    attemptedQps: round(attemptedQps, 1),
    p50Ms: round(metricValue(metrics.http_req_duration, "med"), 1),
    p95Ms: round(metricValue(metrics.http_req_duration, "p(95)"), 1),
    p99Ms: round(metricValue(metrics.http_req_duration, "p(99)"), 1),
    maxMs: round(metricValue(metrics.http_req_duration, "max"), 1),
    status2xx: successfulRequests,
    status3xx: metricCount(metrics.stress_status_3xx),
    status4xx: metricCount(metrics.stress_status_4xx),
    status5xx: metricCount(metrics.stress_status_5xx),
    statusCodes: Object.fromEntries(
      [
        "200",
        "201",
        "204",
        "400",
        "401",
        "403",
        "404",
        "409",
        "429",
        "500",
        "503",
      ]
        .map((code) => [code, metricCount(metrics[`stress_status_${code}`])])
        .filter(([, count]) => count > 0),
    ),
    networkErrors: metricCount(metrics.stress_network_errors),
    successRate: round(metricRate(metrics.stress_success_rate) * 100, 3),
    droppedIterations: metricCount(metrics.dropped_iterations),
    interruptedIterations: metricCount(metrics.interrupted_iterations),
    serverCpuPercent: round(
      processCpuPercent(
        processAtStart[serverProcess.pid],
        processAfter[serverProcess.pid],
        elapsedSeconds,
        false,
      ),
      1,
    ),
    serverCorePercent: round(
      processCpuPercent(
        processAtStart[serverProcess.pid],
        processAfter[serverProcess.pid],
        elapsedSeconds,
        true,
      ),
      1,
    ),
    generatorCpuPercent: round(
      processCpuPercent(
        processAtStart[child.pid],
        processAfter[child.pid],
        elapsedSeconds,
        false,
      ),
      1,
    ),
    serverCpuSecondsBefore: round(
      processAtStart[serverProcess.pid]?.cpuSeconds,
      3,
    ),
    serverCpuSecondsAfter: round(
      processAfter[serverProcess.pid]?.cpuSeconds,
      3,
    ),
    generatorCpuSecondsBefore: round(processAtStart[child.pid]?.cpuSeconds, 3),
    generatorCpuSecondsAfter: round(processAfter[child.pid]?.cpuSeconds, 3),
    processSampleCount: processSamples.length,
    systemCpuPercent: round(systemCpuPercent(systemBefore, systemAfter), 1),
    serverRssDeltaMiB: round(
      (numberOrZero(processAfter[serverProcess.pid]?.rssBytes) -
        numberOrZero(processBefore[serverProcess.pid]?.rssBytes)) /
        1024 ** 2,
      1,
    ),
    serverHandlesAfter: numberOrNull(
      processAfter[serverProcess.pid]?.handles,
    ),
    serverThreadsAfter: numberOrNull(
      processAfter[serverProcess.pid]?.threads,
    ),
    k6ExitCode: exit.code,
    stderrTail: tail(stderr.join(""), 2_000),
  };

  if (result.status5xx > 0) {
    report.observations.push({
      stage: "load",
      endpoint: endpointName,
      vus,
      message: `${result.status5xx} responses returned 5xx.`,
    });
  }
  if (result.networkErrors > 0) {
    report.observations.push({
      stage: "load",
      endpoint: endpointName,
      vus,
      message: `${result.networkErrors} requests failed at the network layer.`,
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

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, digits) {
  const scale = 10 ** digits;
  return Math.round(numberOrZero(value) * scale) / scale;
}

function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

function tail(value, length) {
  return value.length <= length ? value : value.slice(-length);
}
