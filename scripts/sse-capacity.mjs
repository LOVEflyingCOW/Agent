import { mkdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  classifySseCapacityRunStatus,
  round,
} from "./lib/stress-tools.mjs";
import { resolveSseProfile } from "./sse-capacity/profiles.mjs";
import { startMockProvider } from "./sse-capacity/provider.mjs";
import {
  bootstrapWorkspace,
  startTandem,
  stopMockProvider,
  stopTandem,
  verifyHealth,
  workloadChatPayload,
} from "./sse-capacity/runtime.mjs";
import { consumeTeamStream } from "./sse-capacity/sse-client.mjs";
import {
  detectDegradation,
  runLevel,
} from "./sse-capacity/levels.mjs";
import {
  runAbruptDisconnectWaves,
  runCancellationWaves,
  runSlowReaderProbe,
} from "./sse-capacity/probes.mjs";
import {
  environmentSnapshot,
  summarize,
  writeSseReport,
} from "./sse-capacity/summary.mjs";
import { delay, stats } from "./sse-capacity/utils.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const outputDirectory = path.join(projectRoot, "tmp", "sse-capacity");
const outputPath = path.join(projectRoot, "tmp", "sse-capacity-result.json");
const { profileName, profile } = resolveSseProfile(process.argv.slice(2));
mkdirSync(outputDirectory, { recursive: true });

const report = {
  schemaVersion: 2,
  status: "running",
  startedAt: new Date().toISOString(),
  completedAt: null,
  profile: profileName,
  configuration: profile,
  environment: environmentSnapshot(),
  provider: null,
  levels: [],
  warmup: null,
  cancellationWaves: null,
  abruptDisconnect: null,
  slowReader: null,
  cleanup: null,
  failures: [],
  observations: [],
};

let provider = null;
let tandem = null;
let bootstrap = null;

try {
  provider = await startMockProvider(profile);
  report.provider = {
    baseUrl: provider.baseUrl,
    endpoint: provider.endpoint,
    workloadMode: profile.workloadMode,
    tokenCount: profile.tokenCount,
    tokenIntervalMs: profile.tokenIntervalMs,
    streamOnlyResponseDelayMs: profile.streamOnlyResponseDelayMs || 0,
  };

  tandem = await startTandem(provider.baseUrl, {
    listenBacklog: profile.listenBacklog,
    admissionChatCapacity: Math.max(...profile.levels),
  });
  bootstrap = await bootstrapWorkspace(tandem);
  report.fixture = {
    workspaceId: bootstrap.workspaceId,
    repositoryKey: bootstrap.repositoryKey,
    dataDirectory: tandem.dataDirectory,
  };

  if (profile.warmupStreams > 0) {
    const warmupStarted = performance.now();
    const warmupPayload = workloadChatPayload(profile, "warmup");
    const warmupResults = await Promise.all(
      Array.from({ length: profile.warmupStreams }, (_, index) =>
        consumeTeamStream(tandem, bootstrap, profile, {
          conversationId: `warmup-${index}`,
          payload:
            index === 0
              ? warmupPayload
              : workloadChatPayload(profile, `warmup-${index}`),
        }),
      ),
    );
    report.warmup = {
      streams: warmupResults.length,
      elapsedMs: round(performance.now() - warmupStarted, 1),
      failures: warmupResults.filter((result) => !result.ok).length,
    };
    console.error(
      `[warmup] streams=${warmupResults.length} failures=${report.warmup.failures}`,
    );
  }

  let previous = null;
  for (const concurrency of profile.levels) {
    const level = await runLevel({
      tandem,
      bootstrap,
      provider,
      profile,
      concurrency,
      report,
    });
    level.degradation = detectDegradation(level, previous, profile);
    report.levels.push(level);
    console.error(
      `[sse] streams=${concurrency} completed=${level.completed} ` +
        `firstTokenP99=${level.firstTokenMs.p99}ms ` +
        `tokenIntervalP99=${level.tokenIntervalMs.p99}ms ` +
        `healthP99=${level.healthMs.p99}ms ` +
        `events/s=${level.aggregateEventRate}`,
    );
    if (level.degradation.degraded) {
      report.observations.push({
        stage: "level",
        concurrency,
        message: `Stopped at the first degraded level: ${level.degradation.reasons.join("; ")}`,
      });
      if (profile.stopOnDegradation) break;
    }
    previous = level;
    await delay(profile.cooldownMs);
  }

  report.cancellationWaves = await runCancellationWaves({
    tandem,
    bootstrap,
    profile,
  });
  console.error(
    `[cancel] waves=${report.cancellationWaves.waves.length} ` +
      `probes=${report.cancellationWaves.totalProbes} ` +
      `clean=${report.cancellationWaves.passedProbes}/${report.cancellationWaves.totalProbes}`,
  );

  report.abruptDisconnect = await runAbruptDisconnectWaves({
    tandem,
    bootstrap,
    profile,
  });
  console.error(
    `[disconnect] probes=${report.abruptDisconnect.totalProbes} ` +
      `clean=${report.abruptDisconnect.passedProbes}/${report.abruptDisconnect.totalProbes}`,
  );

  report.slowReader = await runSlowReaderProbe({
    profile,
    provider,
  });
  console.error(
    `[slow-reader] outcome=${report.slowReader.outcome} ` +
      `workerExit=${report.slowReader.workerExitMs}ms ` +
      `rssPeak=${report.slowReader.process?.peakAggregateRssMiB ?? 0}MiB`,
  );

  await verifyHealth(tandem.baseUrl);
  if (!report.cancellationWaves.allPassed) {
    report.failures.push({
      stage: "cancellation",
      message: "At least one cancellation probe did not persist or reap cleanly.",
    });
  }
  if (!report.abruptDisconnect.allPassed) {
    report.failures.push({
      stage: "abrupt_disconnect",
      message: "At least one abrupt disconnect probe left a worker or run behind.",
    });
  }
  if (!report.slowReader.passed) {
    report.failures.push({
      stage: "slow_reader",
      message: "The slow-reader probe did not settle with all observed workers reaped.",
    });
  }
  report.status = classifySseCapacityRunStatus(report);
} catch (error) {
  report.status = "failed";
  report.failures.push({
    stage: "runner",
    message: String(error?.stack || error),
  });
  console.error("SSE_CAPACITY_FAILED", error);
  process.exitCode = 1;
} finally {
  report.cleanup = {
    tandemStopped: await stopTandem(tandem),
    providerStopped: await stopMockProvider(provider),
  };
  if (provider) {
    report.provider.finalState = {
      requests: provider.state.requests,
      streamingRequests: provider.state.streamingRequests,
      streamEvents: provider.state.streamEvents,
      roleCounts: { ...provider.state.roleCounts },
      firstChunkMs: stats(provider.state.firstChunkDurations),
    };
  }
  report.completedAt = new Date().toISOString();
  report.summary = summarize(report);
  writeSseReport(outputPath, report);
}

console.log(`SSE_CAPACITY_OK ${outputPath}`);
if (!["passed", "resource_limited"].includes(report.status)) {
  console.error(`SSE_CAPACITY_STATUS ${report.status}`);
  process.exitCode = 1;
}
