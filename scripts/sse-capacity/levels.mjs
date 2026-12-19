import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import {
  aggregateProcessSamples,
  assessResourcePressure,
  round,
} from "../lib/stress-tools.mjs";
import {
  startProcessTreeSampler,
  stopProcessTreeSampler,
} from "../lib/process-tree-sampler.mjs";
import { consumeTeamStream } from "./sse-client.mjs";
import { workloadChatPayload } from "./runtime.mjs";
import {
  delay,
  intervals,
  processIsAlive,
  stats,
  waitFor,
} from "./utils.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");
const processSamplerScript = path.join(
  projectRoot,
  "scripts",
  "load",
  "process-sampler.ps1",
);

export async function runLevel({
  tandem: target,
  bootstrap: fixture,
  provider,
  profile,
  concurrency,
  report,
}) {
  const healthSampler = startHealthSampler(
    target.baseUrl,
    profile.healthIntervalMs,
  );
  const streamController = new AbortController();
  let resourceAbort = null;
  const processSampler = startProcessTreeSampler({
    scriptPath: processSamplerScript,
    cwd: projectRoot,
    rootPids: [target.child.pid],
    intervalMs: 250,
    discoveryIntervalMs: 500,
    onSample: () => {
      if (resourceAbort) return;
      const resource = aggregateProcessSamples(
        processSampler.samples,
        target.child.pid,
      );
      const pressure = assessResourcePressure(resource, {
        maxProcessCount: profile.maxProcessCount,
        maxAggregateRssMiB: profile.maxAggregateRssMiB,
        maxHandles: profile.maxHandles,
        minAvailableMemoryMiB: profile.minAvailableMemoryMiB,
      });
      if (pressure.pressure) {
        resourceAbort = {
          reasons: pressure.reasons,
          process: resource,
        };
        streamController.abort(new Error(pressure.reasons.join("; ")));
      }
    },
  });
  const samplerReady = await waitFor(
    () => processSampler.samples.length > 0,
    5_000,
  );
  if (samplerReady === null) {
    throw new Error(
      `The process-tree sampler did not start for ${concurrency} streams.`,
    );
  }

  const providerFirstChunkStart = provider.state.firstChunkDurations.length;
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
  const eventLoopUtilizationStart = performance.eventLoopUtilization();
  const harnessCpuStart = process.cpuUsage();
  eventLoopDelay.enable();
  const startedAt = performance.now();
  const streamPromises = [];
  for (let index = 0; index < concurrency; index += 1) {
    if (streamController.signal.aborted) break;
    streamPromises.push(
      consumeTeamStream(target, fixture, profile, {
        conversationId: `level-${concurrency}-${index}`,
        signal: streamController.signal,
        payload: workloadChatPayload(
          profile,
          `level-${concurrency}-${index}`,
        ),
      }),
    );
    if (profile.entryIntervalMs > 0 && index < concurrency - 1) {
      await delay(profile.entryIntervalMs);
    }
  }
  const stagedEntryMs = performance.now() - startedAt;
  const results = await Promise.all(streamPromises);
  const elapsedMs = performance.now() - startedAt;
  eventLoopDelay.disable();
  const eventLoopUtilization = performance.eventLoopUtilization(
    eventLoopUtilizationStart,
  );
  const harnessCpu = process.cpuUsage(harnessCpuStart);
  await waitFor(() => processSampler.samples.length > 1, 2_000);
  const processSamples = await stopProcessTreeSampler(processSampler);
  const health = await healthSampler.stop();
  const tokenIntervals = [];
  const allEventIntervals = [];
  let eventCount = 0;
  let tokenCount = 0;
  const workerPids = new Set();
  const runIds = [];
  const failures = [];

  for (const result of results) {
    if (!result.ok) {
      failures.push({
        error: result.error || "Stream did not complete.",
        finalStatus: result.finalStatus,
        eventCounts: result.eventCounts,
        runId: result.runId,
      });
    }
    if (result.runId) runIds.push(result.runId);
    for (const pid of result.workerPids) workerPids.add(pid);
    eventCount += result.eventTimes.length;
    tokenCount += result.tokenTimes.length;
    tokenIntervals.push(...intervals(result.tokenTimes));
    allEventIntervals.push(...intervals(result.eventTimes));
  }

  const processSummary = aggregateProcessSamples(
    processSamples,
    target.child.pid,
  );
  const survivingWorkerPids = [...workerPids].filter((pid) =>
    processIsAlive(pid),
  );
  const providerFirstChunkMs = stats(
    provider.state.firstChunkDurations.slice(providerFirstChunkStart),
  );
  const completed = results.filter((result) => result.ok).length;
  const level = {
    concurrency,
    launchedStreams: streamPromises.length,
    stagedEntryMs: round(stagedEntryMs, 1),
    elapsedMs: round(elapsedMs, 1),
    completed,
    failed: results.length - completed,
    successRate: round((completed / results.length) * 100, 2),
    streamThroughputPerSecond: round(completed / (elapsedMs / 1_000), 2),
    aggregateEventRate: round(eventCount / (elapsedMs / 1_000), 1),
    aggregateTokenRate: round(tokenCount / (elapsedMs / 1_000), 1),
    eventCount,
    tokenCount,
    observedWorkerCount: workerPids.size,
    survivingWorkerCount: survivingWorkerPids.length,
    survivingWorkerPids: survivingWorkerPids.slice(0, 20),
    providerFirstChunkMs,
    workloadMode: profile.workloadMode,
    harness: {
      eventLoopDelayMs: {
        p50: round(eventLoopDelay.percentile(50) / 1e6, 2),
        p95: round(eventLoopDelay.percentile(95) / 1e6, 2),
        p99: round(eventLoopDelay.percentile(99) / 1e6, 2),
        max: round(eventLoopDelay.max / 1e6, 2),
      },
      eventLoopUtilization: {
        activeMs: round(eventLoopUtilization.active, 2),
        idleMs: round(eventLoopUtilization.idle, 2),
        utilization: round(eventLoopUtilization.utilization * 100, 2),
      },
      cpuCorePercent: round(
        ((harnessCpu.user + harnessCpu.system) / 1_000 / elapsedMs) * 100,
        1,
      ),
      rssMiB: round(process.memoryUsage().rss / 1024 ** 2, 1),
    },
    firstEventMs: stats(results.map((result) => result.firstEventMs)),
    firstTokenMs: stats(results.map((result) => result.firstTokenMs)),
    streamDurationMs: stats(results.map((result) => result.endMs)),
    tokenIntervalMs: stats(tokenIntervals),
    allEventIntervalMs: stats(allEventIntervals),
    healthMs: health,
    process: processSummary,
    resourceAbort,
    failures: failures.slice(0, 10),
    runIds: runIds.slice(0, 20),
  };
  if (!resourceAbort && level.failed > 0) {
    report.failures.push({
      stage: "level",
      concurrency,
      message: `${level.failed} streams failed.`,
      samples: level.failures,
    });
  }
  if (level.survivingWorkerCount > 0) {
    report.failures.push({
      stage: "level_cleanup",
      concurrency,
      message: `${level.survivingWorkerCount} specialist process(es) survived the level.`,
      pids: level.survivingWorkerPids,
    });
  }
  if (resourceAbort) {
    report.observations.push({
      stage: "sse_resource_breaker",
      concurrency,
      message: resourceAbort.reasons.join("; "),
    });
  }
  return level;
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
        if (!response.ok) {
          errors.push(`HTTP ${response.status}`);
        } else {
          latencies.push(performance.now() - startedAt);
        }
      } catch (error) {
        errors.push(String(error?.message || error));
      }
      await delay(intervalMs);
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      return {
        samples: latencies.length,
        errors: errors.length,
        ...stats(latencies),
        errorSamples: errors.slice(0, 5),
      };
    },
  };
}

export function detectDegradation(level, previous, profile) {
  const reasons = [];
  const resourceLimited = Boolean(level.resourceAbort);
  if (!resourceLimited && level.failed > 0) {
    reasons.push(`${level.failed} stream(s) failed`);
  }
  if (
    !resourceLimited &&
    level.firstTokenMs.p99 > profile.maxFirstTokenP99Ms
  ) {
    reasons.push(
      `first-token p99 ${level.firstTokenMs.p99}ms exceeded ${profile.maxFirstTokenP99Ms}ms`,
    );
  }
  if (
    !resourceLimited &&
    level.tokenIntervalMs.p99 > profile.maxTokenIntervalP99Ms
  ) {
    reasons.push(
      `token-interval p99 ${level.tokenIntervalMs.p99}ms exceeded ${profile.maxTokenIntervalP99Ms}ms`,
    );
  }
  if (
    !resourceLimited &&
    level.allEventIntervalMs.p99 > profile.maxEventIntervalP99Ms
  ) {
    reasons.push(
      `all-event interval p99 ${level.allEventIntervalMs.p99}ms exceeded ${profile.maxEventIntervalP99Ms}ms`,
    );
  }
  if (!resourceLimited && level.healthMs.p99 > profile.maxHealthP99Ms) {
    reasons.push(
      `health p99 ${level.healthMs.p99}ms exceeded ${profile.maxHealthP99Ms}ms`,
    );
  }
  if (!resourceLimited && level.healthMs.errors > 0) {
    reasons.push(`${level.healthMs.errors} health probes failed`);
  }
  const eventLoopLimit =
    profile.maxHarnessEventLoopDelayP99Ms || profile.maxHealthP99Ms;
  if (
    !resourceLimited &&
    level.harness.eventLoopDelayMs.p99 > eventLoopLimit
  ) {
    reasons.push(
      `harness event-loop delay p99 ${level.harness.eventLoopDelayMs.p99}ms exceeded ${eventLoopLimit}ms`,
    );
  }
  if (level.resourceAbort) {
    reasons.push(...level.resourceAbort.reasons);
  }
  if (level.survivingWorkerCount > 0) {
    reasons.push(
      `${level.survivingWorkerCount} specialist process(es) survived the level`,
    );
  }
  if (!resourceLimited && previous) {
    const throughputRetention =
      previous.streamThroughputPerSecond > 0
        ? level.streamThroughputPerSecond / previous.streamThroughputPerSecond
        : 1;
    if (throughputRetention < 0.65) {
      reasons.push(
        `stream throughput fell to ${round(throughputRetention * 100, 1)}% of the previous level`,
      );
    }
  }
  return { degraded: reasons.length > 0, reasons };
}
