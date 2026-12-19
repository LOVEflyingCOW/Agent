import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generateScaleRepository } from "./lib/repository-fixture.mjs";
import { environmentSnapshot } from "./lib/stress-tools.mjs";
import { runCorrectnessProbes } from "./stress-scale/correctness.mjs";
import { runMixedLoad } from "./stress-scale/load-runner.mjs";
import {
  checkHealth,
  detectDegradation,
  testConcurrentWrites,
} from "./stress-scale/probes.mjs";
import { resolveScaleProfile } from "./stress-scale/profiles.mjs";
import {
  bootstrapWorkspace,
  k6Command,
  startTandem,
  stopTandem,
} from "./stress-scale/runtime.mjs";
import {
  compactRun,
  summarize,
} from "./stress-scale/summary.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const outputDirectory = path.join(projectRoot, "tmp", "scale-stress");
const outputPath = path.join(projectRoot, "tmp", "scale-stress-result.json");
const { profileName, profile } = resolveScaleProfile(process.argv.slice(2));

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
    report,
  );
  console.error(
    `[contracts] ${report.correctness.checks.filter((check) => check.passed).length}/${report.correctness.checks.length} passed`,
  );

  const warmup = await runMixedLoad({
    targetRate: profile.warmupRate,
    durationSeconds: profile.warmupSeconds,
    label: "warmup",
    tandem,
    bootstrap,
    profile,
    report,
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
        tandem,
        bootstrap,
        profile,
        report,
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
    report,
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

function writeReport(value) {
  writeFileSync(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
