import path from "node:path";
import {
  classifyDagCapacityRunStatus,
  environmentSnapshot,
  stats,
} from "./lib/stress-tools.mjs";
import {
  detectDegradation,
  runLevel,
} from "./dag-capacity/levels.mjs";
import { resolveDagProfile } from "./dag-capacity/profiles.mjs";
import { startMockProvider } from "./dag-capacity/provider.mjs";
import {
  bootstrapWorkspace,
  startTandem,
  stopProvider,
  stopTandem,
} from "./dag-capacity/runtime.mjs";
import {
  summarize,
  writeDagReport,
} from "./dag-capacity/summary.mjs";
import { delay } from "./dag-capacity/utils.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const outputPath = path.join(projectRoot, "tmp", "dag-capacity-result.json");
const { profileName, profile } = resolveDagProfile(process.argv.slice(2));

const report = {
  schemaVersion: 1,
  status: "running",
  startedAt: new Date().toISOString(),
  completedAt: null,
  profile: profileName,
  configuration: profile,
  environment: environmentSnapshot({
    topology:
      "One Tandem API process, one mock provider process, and one OS child process per active specialist",
    transport: "loopback 127.0.0.1, HTTP/1.1",
  }),
  fixture: null,
  provider: null,
  levels: [],
  cleanup: null,
  failures: [],
  observations: [],
  summary: null,
};

let provider = null;
let tandem = null;
let bootstrap = null;

try {
  provider = await startMockProvider(profile);
  report.provider = {
    baseUrl: provider.baseUrl,
    endpoint: provider.endpoint,
    roleDelayMs: profile.roleDelayMs,
    firstTokenDelayMs: profile.firstTokenDelayMs,
    tokenCount: profile.tokenCount,
    tokenIntervalMs: profile.tokenIntervalMs,
  };

  tandem = await startTandem(provider.baseUrl);
  bootstrap = await bootstrapWorkspace(tandem);
  report.fixture = {
    workspaceId: bootstrap.workspaceId,
    repositoryKey: bootstrap.repositoryKey,
    dataDirectory: tandem.dataDirectory,
  };

  let previous = null;
  for (const levelIndex of profile.levels.keys()) {
    const dagCount = profile.levels[levelIndex];
    const level = await runLevel({
      tandem,
      bootstrap,
      provider,
      profile,
      dagCount,
      levelIndex,
      report,
    });
    level.degradation = detectDegradation(level, previous, profile);
    report.levels.push(level);
    console.error(
      `[dag] dags=${dagCount} completed=${level.completed}/${level.launchedDags} ` +
        `firstTokenP99=${level.firstTokenMs.p99}ms ` +
        `healthP99=${level.healthMs.p99}ms ` +
        `overlapP50=${level.overlapMs.p50}ms ` +
        `workers=${level.observedWorkerCount} ` +
        `wallP99=${level.dagWallMs.p99}ms`,
    );
    if (level.degradation.degraded) {
      report.observations.push({
        stage: "level",
        dagCount,
        message: `Stopped at the first degraded level: ${level.degradation.reasons.join("; ")}`,
      });
      if (profile.stopOnDegradation) break;
    }
    previous = level;
    await delay(profile.cooldownMs);
  }

  report.status = classifyDagCapacityRunStatus(report);
} catch (error) {
  report.status = "failed";
  report.failures.push({
    stage: "runner",
    message: String(error?.stack || error),
  });
  console.error("DAG_CAPACITY_FAILED", error);
  process.exitCode = 1;
} finally {
  report.cleanup = {
    tandemStopped: await stopTandem(tandem),
    providerStopped: await stopProvider(provider),
  };
  if (provider) {
    report.provider.finalState = {
      requests: provider.state.requests,
      roleCounts: { ...provider.state.roleCounts },
      roleMaxActive: { ...provider.state.roleMaxActive },
      streamingRequests: provider.state.streamingRequests,
      streamEvents: provider.state.streamEvents,
      firstTokenMs: stats(provider.state.firstTokenDurations),
    };
  }
  report.completedAt = new Date().toISOString();
  report.summary = summarize(report);
  writeDagReport(outputPath, report);
}

console.log(`DAG_CAPACITY_OK ${outputPath}`);
if (!["passed", "resource_limited"].includes(report.status)) {
  console.error(`DAG_CAPACITY_STATUS ${report.status}`);
  process.exitCode = 1;
}
