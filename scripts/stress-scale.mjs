import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { generateScaleRepository } from "./lib/repository-fixture.mjs";
import {
  aggregateProcessSamples,
  assessResourcePressure,
  environmentSnapshot,
  parseArguments,
  parseIntegerList,
  positiveInteger,
  round,
  stats,
} from "./lib/stress-tools.mjs";
import {
  startProcessTreeSampler,
  stopProcessTreeSampler,
} from "./lib/process-tree-sampler.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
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
const outputPath = path.join(projectRoot, "tmp", "scale-stress-result.json");
const cli = parseArguments(process.argv.slice(2));
const profileName = String(
  cli.profile || process.env.SCALE_STRESS_PROFILE || "scale",
).toLowerCase();

const profiles = {
  smoke: {
    description: "Fast fixture and load-harness verification.",
    textFiles: 512,
    repositoryMaxFiles: 1_000,
    repositoryMaxBytesMiB: 64,
    rates: [5, 10],
    warmupRate: 3,
    warmupSeconds: 2,
    durationSeconds: 4,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 200,
    maxHealthP99Ms: 1_500,
    maxRequestP99Ms: 3_000,
    minAvailableMemoryMiB: 512,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 100,
  },
  scale: {
    description: "Mixed repository workload on the full 4,096-file fixture.",
    textFiles: 4_096,
    repositoryMaxFiles: 5_000,
    repositoryMaxBytesMiB: 256,
    rates: [25, 50, 100, 200, 400],
    warmupRate: 10,
    warmupSeconds: 3,
    durationSeconds: 12,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 200,
    maxHealthP99Ms: 1_000,
    maxRequestP99Ms: 2_000,
    minAvailableMemoryMiB: 1_024,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 400,
  },
  soak: {
    description: "Repeated mixed-repository waves for memory and handle trends.",
    textFiles: 4_096,
    repositoryMaxFiles: 5_000,
    repositoryMaxBytesMiB: 256,
    rates: [50, 75, 100],
    warmupRate: 10,
    warmupSeconds: 3,
    durationSeconds: 30,
    waves: 3,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 200,
    maxHealthP99Ms: 1_000,
    maxRequestP99Ms: 2_000,
    minAvailableMemoryMiB: 1_024,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 400,
  },
  breaking: {
    description: "Escalating offered load until the first measured degradation.",
    textFiles: 4_096,
    repositoryMaxFiles: 5_000,
    repositoryMaxBytesMiB: 256,
    rates: [100, 200, 400, 800, 1_200, 1_600],
    warmupRate: 20,
    warmupSeconds: 3,
    durationSeconds: 15,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 150,
    maxHealthP99Ms: 1_000,
    maxRequestP99Ms: 2_000,
    minAvailableMemoryMiB: 1_024,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 400,
  },
  extreme: {
    description:
      "12,288-source-file repository with an 800 requests/second offered-load ceiling.",
    textFiles: 12_288,
    repositoryMaxFiles: 16_000,
    repositoryMaxBytesMiB: 768,
    rates: [10, 25, 50, 100, 200, 400, 800],
    warmupRate: 10,
    warmupSeconds: 3,
    durationSeconds: 12,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 150,
    maxHealthP99Ms: 1_000,
    maxRequestP99Ms: 2_000,
    minAvailableMemoryMiB: 1_024,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 800,
  },
};

if (!profiles[profileName]) {
  throw new Error(
    `Unknown profile "${profileName}". Use smoke, scale, soak, breaking, or extreme.`,
  );
}
const profile = { ...profiles[profileName] };
if (cli.rates) profile.rates = parseIntegerList(cli.rates, { minimum: 1 });
if (cli["duration-seconds"]) {
  profile.durationSeconds = positiveInteger(
    cli["duration-seconds"],
    profile.durationSeconds,
  );
}
if (cli.files) {
  profile.textFiles = positiveInteger(cli.files, profile.textFiles);
}
if (cli["max-files"]) {
  profile.repositoryMaxFiles = positiveInteger(
    cli["max-files"],
    profile.repositoryMaxFiles,
  );
}
if (cli["max-bytes-mib"]) {
  profile.repositoryMaxBytesMiB = positiveInteger(
    cli["max-bytes-mib"],
    profile.repositoryMaxBytesMiB,
  );
}
if (cli.mix) profile.mix = String(cli.mix);
if (cli.waves) profile.waves = positiveInteger(cli.waves, profile.waves || 1);
if (cli["no-stop-on-degradation"] === true) profile.stopOnDegradation = false;

mkdirSync(outputDirectory, { recursive: true });
const report = {
  schemaVersion: 1,
  status: "running",
  startedAt: new Date().toISOString(),
  completedAt: null,
  profile: profileName,
  configuration: profile,
  environment: environmentSnapshot({
    loadGenerator: `${k6Command()} (k6 v2.1.0 configured path)`,
    transport: "loopback 127.0.0.1, HTTP/1.1 keep-alive",
  }),
  fixture: null,
  correctness: null,
  warmup: null,
  runs: [],
  contention: null,
  postLoadHealth: null,
  summary: null,
  observations: [],
  failures: [],
};

let tandem = null;
let bootstrap = null;

try {
  tandem = await startTandem(profile);
  bootstrap = await bootstrapWorkspace(tandem);
  const repositoryRoot = path.join(
    tandem.dataDirectory,
    "repositories",
    bootstrap.repositoryKey,
  );
  const manifest = generateScaleRepository(repositoryRoot, {
    textFileCount: profile.textFiles,
  });
  report.fixture = {
    ...manifest,
    repositoryRoot,
    configuredMaxFiles: profile.repositoryMaxFiles,
    configuredMaxBytes: profile.repositoryMaxBytesMiB * 1024 * 1024,
  };
  console.error(
    `[fixture] text=${manifest.expectedQuotaFileCount} bytes=${manifest.expectedQuotaBytes} dirs=${manifest.directoryCount} depth=${manifest.maxDepth} size=${manifest.approximateMiB}MiB`,
  );

  report.correctness = await runCorrectnessProbes(
    tandem,
    bootstrap,
    manifest,
    profile,
  );
  console.error(
    `[contracts] ${report.correctness.checks.filter((check) => check.passed).length}/${report.correctness.checks.length} passed`,
  );

  const warmup = await runMixedLoad({
    targetRate: profile.warmupRate,
    durationSeconds: profile.warmupSeconds,
    label: "warmup",
  });
  report.warmup = compactRun(warmup);
  console.error(
    `[warmup] target=${profile.warmupRate}/s qps=${warmup.qps} healthP99=${warmup.health.p99}ms`,
  );

  const waves = profile.waves || 1;
  let previous = null;
  let stopped = false;
  for (let wave = 1; wave <= waves && !stopped; wave += 1) {
    for (const rate of profile.rates) {
      const run = await runMixedLoad({
        targetRate: rate,
        durationSeconds: profile.durationSeconds,
        label: `wave-${wave}-rate-${rate}`,
      });
      run.wave = wave;
      run.degradation = detectDegradation(run, previous, profile);
      report.runs.push(run);
      console.error(
        `[mix] wave=${wave} target=${rate}/s qps=${run.qps} p99=${run.p99Ms}ms ` +
          `healthP99=${run.health.p99}ms memory=${run.process.minAvailableMemoryMiB}MiB ` +
          `core=${run.process.aggregateCorePercent}%`,
      );
      writeReport(report);
      if (run.degradation.degraded) {
        report.observations.push({
          stage: "mixed_load",
          wave,
          targetRate: rate,
          message: run.degradation.reasons.join("; "),
        });
        if (profile.stopOnDegradation) {
          stopped = true;
          break;
        }
      }
      previous = run;
    }
  }

  report.contention = await testConcurrentWrites(
    tandem.baseUrl,
    bootstrap,
    profile.contentionWriters,
  );
  console.error(
    `[contention] writers=${profile.contentionWriters} statuses=${JSON.stringify(report.contention.statuses)}`,
  );

  report.postLoadHealth = await checkHealth(tandem.baseUrl);
  if (!report.postLoadHealth.liveOk || !report.postLoadHealth.readyOk) {
    report.failures.push({
      stage: "post_load_health",
      message: `Post-load health failed: ${JSON.stringify(report.postLoadHealth)}`,
    });
  }
  report.status = report.failures.length ? "failed_assertions" : "passed";
} catch (error) {
  report.status = "failed";
  report.failures.push({
    stage: "runner",
    message: String(error?.stack || error),
  });
  console.error("SCALE_STRESS_FAILED", error);
  process.exitCode = 1;
} finally {
  report.cleanup = {
    tandemStopped: await stopTandem(tandem),
  };
  report.completedAt = new Date().toISOString();
  report.summary = summarize(report);
  writeReport(report);
}

console.log(`SCALE_STRESS_OK ${outputPath}`);
if (report.status !== "passed") {
  console.error(`SCALE_STRESS_STATUS ${report.status}`);
  process.exitCode = 1;
}

async function startTandem(configuration) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-scale-stress-"));
  const dataDirectory = path.join(root, "data");
  mkdirSync(dataDirectory, { recursive: true });
  const port = await findFreePort();
  const child = spawn(process.execPath, ["server/index.mjs"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      NODE_ENV: "production",
      TANDEM_MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      TANDEM_MODEL_PROVIDER: "demo",
      TANDEM_FAST_TIMING: "1",
      TANDEM_DATA_DIR: dataDirectory,
      TANDEM_RATE_LIMIT_DISABLED: "1",
      TANDEM_LISTEN_BACKLOG: "8192",
      TANDEM_LOG_REQUESTS: "0",
      TANDEM_HOUSEKEEPING_INTERVAL_MS: "86400000",
      TANDEM_SHUTDOWN_TIMEOUT_MS: "5000",
      TANDEM_REPOSITORY_MAX_FILES: String(configuration.repositoryMaxFiles),
      TANDEM_REPOSITORY_MAX_BYTES: String(
        configuration.repositoryMaxBytesMiB * 1024 * 1024,
      ),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const logs = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => appendBounded(logs, chunk));
  child.stderr.on("data", (chunk) => appendBounded(logs, chunk));

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Tandem exited during startup (${child.exitCode}).\n${logs.join("")}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/api/health/ready`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        return { root, dataDirectory, baseUrl, port, child, logs };
      }
    } catch {
      // The listener is still starting.
    }
    await delay(100);
  }
  throw new Error(
    `Tandem did not become ready within 30 seconds.\n${logs.join("")}`,
  );
}

async function bootstrapWorkspace(target) {
  const email = `scale-${Date.now()}-${process.pid}@example.test`;
  const registration = await fetch(`${target.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      displayName: "Scale Owner",
      password: "correct horse battery staple",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (registration.status !== 201) {
    throw new Error(
      `Registration failed: ${registration.status} ${await registration.text()}`,
    );
  }
  const setCookies = registration.headers.getSetCookie?.() || [];
  const session = readCookie(setCookies, "tandem_session");
  const csrf = readCookie(setCookies, "tandem_csrf");
  if (!session || !csrf) throw new Error("Session cookies are missing.");

  const workspaceId = `scale-${randomHex(24)}`;
  const workspaceResponse = await fetch(`${target.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      Cookie: `tandem_session=${session}`,
      "x-csrf-token": csrf,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: workspaceId,
      name: "Scale Stress Workspace",
      state: workspaceState(),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (workspaceResponse.status !== 201) {
    throw new Error(
      `Workspace creation failed: ${workspaceResponse.status} ${await workspaceResponse.text()}`,
    );
  }
  const workspace = await workspaceResponse.json();
  if (!workspace.repositoryKey) {
    throw new Error("Workspace response did not include a repository key.");
  }
  return {
    email,
    cookie: `tandem_session=${session}`,
    csrf,
    workspaceId,
    repositoryKey: workspace.repositoryKey,
    initialStateBytes: Buffer.byteLength(JSON.stringify(workspace.state)),
  };
}

async function runCorrectnessProbes(target, fixture, manifest, configuration) {
  const headers = workspaceHeaders(fixture);
  const checks = [];
  const request = async (name, url, expectedStatus, validate = null) => {
    const startedAt = performance.now();
    const response = await fetch(`${target.baseUrl}${url}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    const durationMs = round(performance.now() - startedAt, 1);
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // An empty or non-JSON error body is still valid for status assertions.
    }
    const validationError = validate?.(response, body, text) || null;
    const passed =
      response.status === expectedStatus && validationError === null;
    const check = {
      name,
      expectedStatus,
      actualStatus: response.status,
      durationMs,
      passed,
      validationError,
    };
    checks.push(check);
    if (!passed) {
      report.failures.push({
        stage: "correctness",
        message: `${name}: ${JSON.stringify(check)}`,
      });
    }
    return { response, body, text };
  };

  const tree = await request(
    "truncated tree contract",
    "/api/repository/tree",
    200,
    (_response, body) =>
      body?.truncated === true &&
      Array.isArray(body.files) &&
      Array.isArray(body.directories) &&
      body.files.length + body.directories.length <= 800
        ? null
        : "Tree was not bounded and truncated as expected.",
  );
  const representative = encodeURIComponent(manifest.representativePath);
  await request(
    "representative text read",
    `/api/repository/file?path=${representative}`,
    200,
    (_response, body) =>
      body?.path === manifest.representativePath &&
      typeof body.content === "string" &&
      body.content.length > 100
        ? null
        : "Representative file body did not match the fixture.",
  );
  const query = encodeURIComponent(manifest.searchNeedle);
  await request(
    "search marker across mixed repository",
    `/api/repository/search?q=${query}&limit=20`,
    200,
    (_response, body) =>
      body?.results?.some(
        (result) =>
          result.path === manifest.searchPath &&
          result.preview.includes(manifest.searchNeedle),
      )
        ? null
        : "The deterministic search marker was not found.",
  );
  const quota = await request(
    "quota exact file and byte accounting",
    "/api/repository/quota",
    200,
    (_response, body) =>
      body?.fileCount === manifest.expectedQuotaFileCount &&
      body?.totalBytes === manifest.expectedQuotaBytes &&
      body?.maxFiles === configuration.repositoryMaxFiles &&
      body?.exceeded === false
        ? null
        : `Expected files=${manifest.expectedQuotaFileCount}, bytes=${manifest.expectedQuotaBytes}, maxFiles=${configuration.repositoryMaxFiles}; got files=${body?.fileCount}, bytes=${body?.totalBytes}, maxFiles=${body?.maxFiles}.`,
  );
  for (const [name, relativePath, status] of [
    ["protected credential read", manifest.protectedPath, 403],
    ["ignored generated-file read", manifest.ignoredPath, 403],
    ["binary file read", manifest.binaryPath, 415],
    ["oversized text read", manifest.oversizedPath, 413],
  ]) {
    if (!relativePath) continue;
    await request(
      name,
      `/api/repository/file?path=${encodeURIComponent(relativePath)}`,
      status,
    );
  }
  await request(
    "traversal escape rejection",
    `/api/repository/file?path=${encodeURIComponent("../outside.txt")}`,
    400,
  );

  return {
    checks,
    passed: checks.filter((check) => check.passed).length,
    total: checks.length,
    tree: {
      fileEntries: tree.body?.files?.length || 0,
      directoryEntries: tree.body?.directories?.length || 0,
      truncated: tree.body?.truncated === true,
    },
    quota: {
      fileCount: quota.body?.fileCount,
      totalBytes: quota.body?.totalBytes,
      maxFiles: quota.body?.maxFiles,
    },
  };
}

async function runMixedLoad({ targetRate, durationSeconds, label }) {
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
  if (
    exit.code !== 0 &&
    !resourceAbort &&
    !health.errors.length
  ) {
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

function detectDegradation(run, previous, configuration) {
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

function startHealthSampler(baseUrl, intervalMs) {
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

async function testConcurrentWrites(baseUrl, fixture, count) {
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

async function checkHealth(baseUrl) {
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

function summarize(current) {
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

function compactRun(run) {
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

function workspaceHeaders(fixture) {
  return {
    Cookie: fixture.cookie,
    "x-csrf-token": fixture.csrf,
    "x-workspace-id": fixture.workspaceId,
    Accept: "application/json",
  };
}

function workspaceState(conversationCount = 40) {
  return {
    schemaVersion: 1,
    conversations: Array.from(
      { length: conversationCount },
      (_, conversationIndex) => ({
        id: `conversation-${conversationIndex}`,
        title: `Scale conversation ${conversationIndex}`,
        projectId: `project-${conversationIndex % 8}`,
        createdAt: "09:00",
        updatedAt: "10:00",
        messages: Array.from({ length: 8 }, (_, messageIndex) => ({
          id: `message-${conversationIndex}-${messageIndex}`,
          role: messageIndex % 2 === 0 ? "user" : "assistant",
          content: `Scale fixture ${conversationIndex}/${messageIndex}. ${"Workspace serialization under mixed repository load. ".repeat(4)}`,
        })),
        tasks: [],
      }),
    ),
    activeConversationId: "conversation-0",
    agents: [],
    workflows: [],
    projects: Array.from({ length: 8 }, (_, index) => ({
      id: `project-${index}`,
      name: `Scale project ${index}`,
    })),
    library: [],
    settings: {
      memory: true,
      citations: true,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

async function stopTandem(target) {
  if (!target) return true;
  if (target.child.exitCode === null) {
    target.child.kill("SIGTERM");
    await Promise.race([once(target.child, "exit"), delay(6_000)]);
  }
  if (target.child.exitCode === null) {
    spawnSync("taskkill", ["/PID", String(target.child.pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 10_000,
    });
    await Promise.race([once(target.child, "exit"), delay(2_000)]);
  }
  await delay(250);
  try {
    rmSync(target.root, { recursive: true, force: true, maxRetries: 5 });
    return true;
  } catch (error) {
    console.error("Failed to remove scale stress fixture.", error);
    return false;
  }
}

function writeReport(value) {
  writeFileSync(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readFileExists(filePath) {
  try {
    readFileSync(filePath);
    return true;
  } catch {
    return false;
  }
}

async function findFreePort() {
  const server = net.createServer();
  server.unref();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  await once(server, "close");
  return port;
}

function k6Command() {
  if (process.env.K6_PATH) return process.env.K6_PATH;
  if (process.platform === "win32") {
    return "C:\\Program Files\\k6\\k6.exe";
  }
  return "k6";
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

function percentile(values, target) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * target))
  ];
}

function randomHex(bytes) {
  return Array.from({ length: bytes }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0"),
  ).join("");
}

function readCookie(setCookies, name) {
  const prefix = `${name}=`;
  const found = setCookies.find((value) => value.startsWith(prefix));
  if (!found) return "";
  return decodeURIComponent(found.slice(prefix.length).split(";", 1)[0]);
}

function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

function tail(value, length) {
  return value.length <= length ? value : value.slice(-length);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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
