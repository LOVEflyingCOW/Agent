import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runK6 } from "./stress-api/load-runner.mjs";
import {
  endpoints,
  resolveStressProfile,
} from "./stress-api/profiles.mjs";
import {
  getSocketStates,
  readSystemCpu,
} from "./stress-api/process-metrics.mjs";
import {
  testConcurrentWrites,
  testRateLimitBoundary,
  verifyServerStillHealthy,
} from "./stress-api/probes.mjs";
import {
  bootstrapWorkspace,
  createRepositoryFixture,
  delay,
  isProcessAlive,
  k6Command,
  startTandem,
  stopTandem,
} from "./stress-api/runtime.mjs";
import { summarize } from "./stress-api/summary.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const outputDirectory = path.join(projectRoot, "tmp", "stress");
const outputPath = path.join(projectRoot, "tmp", "stress-result.json");
const { profileName, profile } = resolveStressProfile(process.argv.slice(2));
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
    const warmupVus = Math.min(100, Math.max(10, profile.levels[0]));
    const warmup = await runK6({
      endpointName,
      endpoint,
      context: endpointContext,
      serverProcess: instance.child,
      vus: warmupVus,
      durationSeconds: profile.warmupSeconds,
      report,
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
      `[warmup] ${endpointName} vus=${warmupVus} ${warmup.qps} qps`,
    );

    for (const vus of profile.levels) {
      const result = await runK6({
        endpointName,
        endpoint,
        context: endpointContext,
        serverProcess: instance.child,
        vus,
        durationSeconds: profile.durationSeconds,
        report,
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
          .filter(
            (result) => result.status5xx === 0 && result.networkErrors === 0,
          )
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
          report,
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
    report,
  );
  console.error(
    `[contention] ${JSON.stringify(report.contention.statuses)} revision=${report.contention.startingRevision}->${report.contention.finalRevision}`,
  );

  await verifyServerStillHealthy(instance.baseUrl, report);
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
    report,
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

function round(value, digits) {
  const number = Number(value);
  const scale = 10 ** digits;
  return Math.round((Number.isFinite(number) ? number : 0) * scale) / scale;
}

function writeReport(value) {
  writeFileSync(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
