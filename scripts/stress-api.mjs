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

const projectRoot = path.resolve(import.meta.dirname, "..");
const k6Script = path.join(projectRoot, "scripts", "load", "api-load.js");
const processSamplerScript = path.join(
  projectRoot,
  "scripts",
  "load",
  "process-sampler.ps1",
);
const outputDirectory = path.join(projectRoot, "tmp", "stress");
const outputPath = path.join(projectRoot, "tmp", "stress-result.json");
const cli = parseArguments(process.argv.slice(2));
const profileName = String(
  cli.profile || process.env.STRESS_PROFILE || "quick",
).toLowerCase();

const profiles = {
  quick: {
    durationSeconds: 4,
    warmupSeconds: 2,
    levels: [1, 10, 50, 100, 200, 400, 800],
    endpoints: ["live", "ready", "session", "workspace", "tree"],
    openLoop: false,
  },
  full: {
    durationSeconds: 8,
    warmupSeconds: 2,
    levels: [1, 10, 50, 100, 200, 400, 800, 1_200, 1_600, 2_400, 3_200],
    endpoints: ["live", "ready", "session", "workspace", "tree"],
    openLoop: true,
  },
  burn: {
    durationSeconds: 20,
    warmupSeconds: 3,
    levels: [100, 400, 800, 1_200, 1_600, 2_400, 3_200, 4_800, 6_400],
    endpoints: ["live", "ready", "workspace"],
    openLoop: true,
  },
};

const profile = profiles[profileName];
if (!profile) {
  throw new Error(
    `Unknown profile "${profileName}". Use quick, full, or burn.`,
  );
}

if (cli["duration-seconds"]) {
  profile.durationSeconds = positiveInteger(
    cli["duration-seconds"],
    profile.durationSeconds,
  );
}
if (cli.levels) {
  profile.levels = String(cli.levels)
    .split(",")
    .map((value) => positiveInteger(value, 0))
    .filter(Boolean);
}
if (cli.endpoints) {
  profile.endpoints = String(cli.endpoints)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}
if (cli["open-loop-rates"]) {
  profile.openLoop = true;
  profile.openLoopRates = String(cli["open-loop-rates"])
    .split(",")
    .map((value) => positiveInteger(value, 0))
    .filter(Boolean);
}
if (cli["open-loop-endpoint"]) {
  profile.openLoopEndpoint = String(cli["open-loop-endpoint"]).trim();
}

const endpoints = {
  live: {
    label: "GET /api/health/live",
    path: "/api/health/live",
    authenticated: false,
    workspace: false,
  },
  ready: {
    label: "GET /api/health/ready",
    path: "/api/health/ready",
    authenticated: false,
    workspace: false,
  },
  session: {
    label: "GET /api/auth/session",
    path: "/api/auth/session",
    authenticated: true,
    workspace: false,
  },
  workspace: {
    label: "GET /api/workspace",
    path: "/api/workspace",
    authenticated: true,
    workspace: true,
  },
  tree: {
    label: "GET /api/repository/tree",
    path: "/api/repository/tree",
    authenticated: true,
    workspace: true,
  },
};

for (const endpointName of profile.endpoints) {
  if (!endpoints[endpointName]) {
    throw new Error(`Unknown endpoint "${endpointName}".`);
  }
}

mkdirSync(outputDirectory, { recursive: true });

const report = {
  schemaVersion: 1,
  status: "running",
  startedAt: new Date().toISOString(),
  completedAt: null,
  profile: profileName,
  configuration: profile,
  environment: environmentSnapshot(),
  fixture: null,
  warmups: [],
  closedLoop: [],
  openLoop: [],
  summary: null,
  observations: [],
  contention: null,
  rateLimitBoundary: null,
  cleanup: null,
  failures: [],
};

let instance = null;
let rateLimitInstance = null;

try {
  instance = await startTandem({
    rateLimit: 100_000,
    publicRateLimit: 100_000,
    rateLimitsEnabled: false,
    label: "capacity",
  });
  const bootstrap = await bootstrapWorkspace(instance);
  report.fixture = await createRepositoryFixture(instance, bootstrap);

  const endpointContext = {
    baseUrl: instance.baseUrl,
    cookie: bootstrap.cookie,
    csrf: bootstrap.csrf,
    workspaceId: bootstrap.workspaceId,
  };

  for (const endpointName of profile.endpoints) {
    const endpoint = endpoints[endpointName];
    const warmup = await runK6({
      endpointName,
      endpoint,
      context: endpointContext,
      serverProcess: instance.child,
      vus: Math.min(100, Math.max(10, profile.levels[0])),
      durationSeconds: profile.warmupSeconds,
    });
    report.warmups.push({
      endpoint: endpointName,
      durationSeconds: profile.warmupSeconds,
      requests: warmup.requests,
      qps: warmup.qps,
      p99Ms: warmup.p99Ms,
      status2xx: warmup.status2xx,
      status4xx: warmup.status4xx,
      status5xx: warmup.status5xx,
      networkErrors: warmup.networkErrors,
    });
    console.error(
      `[warmup] ${endpointName} vus=${Math.min(100, Math.max(10, profile.levels[0]))} ${warmup.qps} qps`,
    );

    for (const vus of profile.levels) {
      const result = await runK6({
        endpointName,
        endpoint,
        context: endpointContext,
        serverProcess: instance.child,
        vus,
        durationSeconds: profile.durationSeconds,
      });
      report.closedLoop.push(result);
      console.error(
        `[closed] ${endpointName} vus=${vus} ${result.qps} qps p99=${result.p99Ms}ms 5xx=${result.status5xx} network=${result.networkErrors}`,
      );
      writeReport(report);
    }
  }

  if (profile.openLoop) {
    const peaks = profile.openLoopEndpoint
      ? report.closedLoop.filter(
          (result) => result.endpointName === profile.openLoopEndpoint,
        )
      : report.closedLoop
      .filter((result) => result.status5xx === 0 && result.networkErrors === 0)
      .sort((left, right) => right.qps - left.qps)
      .slice(0, 1);
    for (const peak of peaks) {
      const rates =
        profile.openLoopRates?.length > 0
          ? profile.openLoopRates
          : [
              Math.max(250, Math.round(peak.qps * 0.5)),
              Math.max(500, Math.round(peak.qps * 0.75)),
              Math.max(750, Math.round(peak.qps)),
              Math.max(1_000, Math.round(peak.qps * 1.25)),
            ];
      for (const rate of Array.from(new Set(rates)).sort(
        (left, right) => left - right,
      )) {
        const result = await runK6({
          endpointName: peak.endpointName,
          endpoint: endpoints[peak.endpointName],
          context: endpointContext,
          serverProcess: instance.child,
          vus: Math.max(100, Math.min(1_000, Math.ceil(rate / 10))),
          maxVus: Math.max(1_000, rate * 2),
          rate,
          mode: "open",
          durationSeconds: Math.max(10, profile.durationSeconds),
        });
        report.openLoop.push(result);
        console.error(
          `[open] ${peak.endpointName} target=${rate}/s ${result.qps} qps p99=${result.p99Ms}ms dropped=${result.droppedIterations}`,
        );
        writeReport(report);
      }
    }
  }

  report.contention = await testConcurrentWrites(
    instance.baseUrl,
    bootstrap,
    400,
  );
  console.error(
    `[contention] ${JSON.stringify(report.contention.statuses)} revision=${report.contention.startingRevision}->${report.contention.finalRevision}`,
  );

  await verifyServerStillHealthy(instance.baseUrl);
  await delay(1_000);
  report.cleanup = {
    serverAliveBeforeShutdown: isProcessAlive(instance.child.pid),
    socketsAfterLoad: getSocketStates(instance.child.pid),
  };

  rateLimitInstance = await startTandem({
    rateLimit: 100_000,
    publicRateLimit: 122,
    rateLimitsEnabled: true,
    label: "rate-limit",
  });
  report.rateLimitBoundary = await testRateLimitBoundary(
    rateLimitInstance.baseUrl,
    140,
    120,
  );
  console.error(
    `[rate-limit] ${JSON.stringify(report.rateLimitBoundary.statuses)}`,
  );

  report.summary = summarize(report);
  report.status = report.failures.length ? "failed_assertions" : "passed";
} catch (error) {
  report.status = "failed";
  report.failures.push({
    stage: "runner",
    message: String(error?.stack || error),
  });
  console.error("STRESS_FAILED", error);
  process.exitCode = 1;
} finally {
  report.cleanup = {
    ...report.cleanup,
    capacityServerStopped: await stopTandem(instance),
    rateLimitServerStopped: await stopTandem(rateLimitInstance),
  };
  report.completedAt = new Date().toISOString();
  report.summary = summarize(report);
  writeReport(report);
}

console.log(`STRESS_OK ${outputPath}`);
if (report.status !== "passed") {
  console.error(`STRESS_STATUS ${report.status}`);
  process.exitCode = 1;
}

async function startTandem({
  rateLimit,
  publicRateLimit,
  rateLimitsEnabled = true,
  label,
}) {
  const root = mkdtempSync(path.join(os.tmpdir(), `tandem-${label}-`));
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
      TANDEM_RATE_LIMIT_PER_MINUTE: String(rateLimit),
      TANDEM_PUBLIC_RATE_LIMIT_PER_MINUTE: String(publicRateLimit),
      TANDEM_RATE_LIMIT_DISABLED: rateLimitsEnabled ? "0" : "1",
      TANDEM_LISTEN_BACKLOG: "4096",
      TANDEM_LOG_REQUESTS: "0",
      TANDEM_HOUSEKEEPING_INTERVAL_MS: "86400000",
      TANDEM_SHUTDOWN_TIMEOUT_MS: "3000",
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
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Tandem ${label} exited during startup (${child.exitCode}).\n${logs.join("")}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/api/health/ready`);
      if (response.ok) break;
    } catch {
      // The listener is still starting.
    }
    await delay(100);
  }
  const ready = await fetch(`${baseUrl}/api/health/ready`, {
    signal: AbortSignal.timeout(2_000),
  });
  if (!ready.ok) {
    throw new Error(
      `Tandem ${label} did not become ready (${ready.status}).\n${logs.join("")}`,
    );
  }
  return {
    root,
    dataDirectory,
    baseUrl,
    port,
    child,
    logs,
  };
}

async function stopTandem(target) {
  if (!target) return true;
  if (target.child.exitCode === null) {
    target.child.kill("SIGTERM");
    const timeout = setTimeout(() => {
      if (target.child.exitCode === null) target.child.kill("SIGKILL");
    }, 5_000);
    timeout.unref?.();
    await Promise.race([
      once(target.child, "exit").catch(() => undefined),
      delay(6_000),
    ]);
    clearTimeout(timeout);
  }
  await delay(250);
  try {
    rmSync(target.root, { recursive: true, force: true, maxRetries: 5 });
    return true;
  } catch (error) {
    console.error("Failed to remove stress fixture", error);
    return false;
  }
}

async function bootstrapWorkspace(target) {
  const email = `stress-${Date.now()}-${process.pid}@example.test`;
  const registration = await fetch(`${target.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      displayName: "Stress Owner",
      password: "correct horse battery staple",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (registration.status !== 201) {
    throw new Error(
      `Registration failed: ${registration.status} ${await registration.text()}`,
    );
  }
  const cookies = registration.headers.getSetCookie();
  const session = readCookie(cookies, "tandem_session");
  const csrf = readCookie(cookies, "tandem_csrf");
  if (!session || !csrf) throw new Error("Session cookies are missing.");

  const workspaceId = `stress-${randomHex(24)}`;
  const workspaceResponse = await fetch(`${target.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      Cookie: `tandem_session=${session}`,
      "x-csrf-token": csrf,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: workspaceId,
      name: "Capacity Workspace",
      state: workspaceState(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (workspaceResponse.status !== 201) {
    throw new Error(
      `Workspace creation failed: ${workspaceResponse.status} ${await workspaceResponse.text()}`,
    );
  }
  const workspace = await workspaceResponse.json();
  return {
    email,
    cookie: `tandem_session=${session}`,
    csrf,
    workspaceId,
    repositoryKey: workspace.repositoryKey,
    initialStateBytes: Buffer.byteLength(JSON.stringify(workspace.state)),
  };
}

async function createRepositoryFixture(target, bootstrap) {
  if (!bootstrap.repositoryKey) {
    throw new Error("Workspace response did not include a repository key.");
  }
  const root = path.join(
    target.dataDirectory,
    "repositories",
    bootstrap.repositoryKey,
  );
  mkdirSync(root, { recursive: true });
  let fileCount = 0;
  for (let directory = 0; directory < 24; directory += 1) {
    const directoryPath = path.join(
      root,
      "src",
      `module-${String(directory).padStart(2, "0")}`,
    );
    mkdirSync(directoryPath, { recursive: true });
    for (let file = 0; file < 24; file += 1) {
      const content = [
        `export const module${directory}_${file} = {`,
        `  id: "${directory}-${file}",`,
        `  description: "${"repository fixture content ".repeat(8)}",`,
        "  enabled: true,",
        "};",
        "",
      ].join("\n");
      writeFileSync(
        path.join(
          directoryPath,
          `fixture-${String(file).padStart(2, "0")}.js`,
        ),
        content,
        "utf8",
      );
      fileCount += 1;
    }
  }
  return {
    repositoryKey: bootstrap.repositoryKey,
    repositoryRoot: root,
    fileCount,
    directoryCount: 25,
    approximateBytes: 576 * 400,
    workspaceSnapshotBytes: bootstrap.initialStateBytes,
    expectedTreeTruncated: true,
  };
}

async function runK6({
  endpointName,
  endpoint,
  context,
  serverProcess,
  vus,
  maxVus,
  durationSeconds,
  mode = "closed",
  rate = 0,
}) {
  const runId = `${Date.now()}-${endpointName}-${mode}-${vus}-${rate}`;
  const summaryPath = path.join(outputDirectory, `summary-${runId}.json`);
  const systemBefore = readSystemCpu();
  const processBefore = readProcesses([serverProcess.pid]);
  const started = performance.now();
  const child = spawn(k6Command(), ["run", "--quiet", `--summary-export=${summaryPath}`, k6Script], {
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
  });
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

  const processSampler = startProcessSampler([
    serverProcess.pid,
    child.pid,
  ]);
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
    generatorCpuSecondsBefore: round(
      processAtStart[child.pid]?.cpuSeconds,
      3,
    ),
    generatorCpuSecondsAfter: round(
      processAfter[child.pid]?.cpuSeconds,
      3,
    ),
    processSampleCount: processSamples.length,
    systemCpuPercent: round(
      systemCpuPercent(systemBefore, systemAfter),
      1,
    ),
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

async function testConcurrentWrites(baseUrl, bootstrap, count) {
  const headers = {
    Cookie: bootstrap.cookie,
    "x-csrf-token": bootstrap.csrf,
    "x-workspace-id": bootstrap.workspaceId,
    "Content-Type": "application/json",
  };
  const current = await fetch(`${baseUrl}/api/workspace`, { headers });
  const snapshot = await current.json();
  const body = JSON.stringify({ state: workspaceState(), revision: snapshot.revision });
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

async function testRateLimitBoundary(baseUrl, count, effectiveLimit) {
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

async function verifyServerStillHealthy(baseUrl) {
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

function getSocketStates(pid) {
  const command = [
    `$connections = Get-NetTCPConnection -OwningProcess ${Number(pid)} -ErrorAction SilentlyContinue;`,
    "if (-not $connections) { '{}'; exit 0 };",
    "$connections | Group-Object State | ForEach-Object { [pscustomobject]@{ name = $_.Name; count = $_.Count } } | ConvertTo-Json -Compress",
  ].join(" ");
  const result = spawnSync("powershell", ["-NoProfile", "-Command", command], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return Object.fromEntries(rows.map((row) => [row.name, row.count]));
  } catch {
    return null;
  }
}

function readProcesses(pids) {
  const ids = Array.from(
    new Set(pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)),
  );
  if (!ids.length) return {};
  const command = `Get-Process -Id ${ids.join(",")} -ErrorAction SilentlyContinue | Select-Object Id,CPU,WorkingSet64,HandleCount,ThreadCount | ConvertTo-Json -Compress`;
  const result = spawnSync("powershell", ["-NoProfile", "-Command", command], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (!result.stdout.trim()) return {};
  try {
    const parsed = JSON.parse(result.stdout);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return Object.fromEntries(
      rows.map((row) => [
        String(row.Id),
        normalizeProcessRow(
          {
            pid: row.Id,
            cpuSeconds: row.CPU,
            rssBytes: row.WorkingSet64,
            handles: row.HandleCount,
            threads: row.ThreadCount,
          },
          Date.now(),
        ),
      ]),
    );
  } catch {
    return {};
  }
}

function startProcessSampler(pids) {
  const ids = Array.from(
    new Set(pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)),
  );
  const sampler = {
    child: null,
    samples: [],
    stderr: [],
    stdoutBuffer: "",
    closed: null,
    maxSamples: 4_096,
  };
  if (!ids.length) return sampler;

  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      processSamplerScript,
      "-ProcessIds",
      ids.join(","),
      "-IntervalMs",
      "250",
    ],
    {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  sampler.child = child;
  sampler.closed = once(child, "close").catch(() => [null, null]);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    sampler.stdoutBuffer += String(chunk);
    if (sampler.stdoutBuffer.length > 65_536) {
      sampler.stdoutBuffer = sampler.stdoutBuffer.slice(-32_768);
    }
    const lines = sampler.stdoutBuffer.split(/\r?\n/);
    sampler.stdoutBuffer = lines.pop() || "";
    for (const line of lines) ingestProcessSample(sampler, line);
  });
  child.stderr.on("data", (chunk) => appendBounded(sampler.stderr, chunk));
  return sampler;
}

async function stopProcessSampler(sampler) {
  if (!sampler?.child) return [];
  if (sampler.child.exitCode === null) {
    sampler.child.kill();
    await Promise.race([sampler.closed, delay(2_000)]);
  }
  if (sampler.child.exitCode === null) {
    spawnSync("taskkill", ["/PID", String(sampler.child.pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 5_000,
    });
    await Promise.race([sampler.closed, delay(1_000)]);
  }
  if (sampler.stdoutBuffer.trim()) {
    ingestProcessSample(sampler, sampler.stdoutBuffer);
    sampler.stdoutBuffer = "";
  }
  return sampler.samples.slice();
}

function ingestProcessSample(sampler, line) {
  if (!line.trim()) return;
  let sample;
  try {
    sample = JSON.parse(line);
  } catch {
    return;
  }
  if (!sample || !Array.isArray(sample.processes)) return;
  sampler.samples.push(sample);
  if (sampler.samples.length > sampler.maxSamples) {
    sampler.samples.splice(0, sampler.samples.length - sampler.maxSamples);
  }
}

function firstProcessSamples(samples, ...pids) {
  return selectProcessSamples(samples, pids.flat(), "first");
}

function lastProcessSamples(samples, ...pids) {
  return selectProcessSamples(samples, pids.flat(), "last");
}

function selectProcessSamples(samples, pids, direction) {
  const wanted = new Set(
    pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0),
  );
  const result = {};
  const rows = direction === "first" ? samples : samples.slice().reverse();
  for (const sample of rows) {
    for (const row of sample.processes) {
      const pid = Number(row.pid);
      if (!wanted.has(pid) || result[pid]) continue;
      result[pid] = normalizeProcessRow(row, sample.sampledAt);
    }
    if (Object.keys(result).length === wanted.size) break;
  }
  return result;
}

function normalizeProcessRow(row, sampledAt) {
  return {
    pid: Number(row.pid),
    cpuSeconds: numberOrNull(row.cpuSeconds),
    rssBytes: numberOrNull(row.rssBytes),
    handles: numberOrNull(row.handles),
    threads: numberOrNull(row.threads),
    sampledAt: numberOrNull(sampledAt),
  };
}

function processCpuPercent(before, after, elapsedSeconds, singleCore) {
  const delta = numberOrZero(after?.cpuSeconds) - numberOrZero(before?.cpuSeconds);
  const sampleElapsedSeconds =
    (numberOrZero(after?.sampledAt) - numberOrZero(before?.sampledAt)) / 1_000;
  const intervalSeconds =
    sampleElapsedSeconds > 0 ? sampleElapsedSeconds : elapsedSeconds;
  if (!Number.isFinite(delta) || delta < 0 || intervalSeconds <= 0) return 0;
  const percent = (delta / intervalSeconds) * 100;
  return singleCore ? percent : percent / os.cpus().length;
}

function readSystemCpu() {
  return os.cpus().reduce(
    (totals, cpu) => {
      for (const [kind, value] of Object.entries(cpu.times)) {
        totals[kind] += value;
      }
      return totals;
    },
    { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
  );
}

function systemCpuPercent(before, after) {
  const beforeTotal = Object.values(before).reduce((sum, value) => sum + value, 0);
  const afterTotal = Object.values(after).reduce((sum, value) => sum + value, 0);
  const total = afterTotal - beforeTotal;
  const idle = after.idle - before.idle;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, (1 - idle / total) * 100));
}

function summarize(current) {
  const successful = current.closedLoop.filter(
    (result) => result.status5xx === 0 && result.networkErrors === 0,
  );
  const globalPeak = successful
    .slice()
    .sort((left, right) => right.qps - left.qps)[0] || null;
  const endpointPeaks = {};
  for (const result of successful) {
    const previous = endpointPeaks[result.endpointName];
    if (!previous || result.qps > previous.qps) {
      endpointPeaks[result.endpointName] = result;
    }
  }
  const firstServerSaturation = current.closedLoop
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
    globalPeak: globalPeak
      ? compactResult(globalPeak)
      : null,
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

function workspaceState() {
  const conversations = Array.from({ length: 40 }, (_, conversationIndex) => ({
    id: `conversation-${conversationIndex}`,
    title: `Capacity conversation ${conversationIndex}`,
    projectId: `project-${conversationIndex % 5}`,
    createdAt: "09:00",
    updatedAt: "10:00",
    messages: Array.from({ length: 8 }, (_, messageIndex) => ({
      id: `message-${conversationIndex}-${messageIndex}`,
      role: messageIndex % 2 === 0 ? "user" : "assistant",
      content: `Capacity fixture ${conversationIndex}/${messageIndex}. ${"The workspace snapshot exercises JSON decoding and response serialization. ".repeat(3)}`,
    })),
    tasks: [],
  }));
  return {
    schemaVersion: 1,
    conversations,
    activeConversationId: "conversation-0",
    agents: [],
    workflows: [],
    projects: Array.from({ length: 5 }, (_, index) => ({
      id: `project-${index}`,
      name: `Capacity project ${index}`,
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

function readCookie(setCookies, name) {
  const prefix = `${name}=`;
  const found = setCookies.find((value) => value.startsWith(prefix));
  if (!found) return "";
  return decodeURIComponent(found.slice(prefix.length).split(";", 1)[0]);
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

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseArguments(values) {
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

function positiveInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.trunc(number);
}

function metricCount(metric) {
  return numberOrZero(metric?.count ?? metric?.values?.count);
}

function metricRate(metric) {
  return numberOrZero(
    metric?.rate ?? metric?.value ?? metric?.values?.rate ?? metric?.values?.value,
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

function percentile(values, target) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * target))
  ];
}

function round(value, digits) {
  const scale = 10 ** digits;
  return Math.round(numberOrZero(value) * scale) / scale;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function randomHex(bytes) {
  return Array.from({ length: bytes }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0"),
  ).join("");
}

function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

function tail(value, length) {
  return value.length <= length ? value : value.slice(-length);
}

function environmentSnapshot() {
  return {
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model || "unknown",
    cpuCount: os.cpus().length,
    totalMemoryGiB: round(os.totalmem() / 1024 ** 3, 1),
    loadGenerator: `${k6Command()} (k6)`,
    transport: "loopback 127.0.0.1, HTTP/1.1 keep-alive",
  };
}

function writeReport(value) {
  writeFileSync(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
