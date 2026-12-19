import { performance } from "node:perf_hooks";
import {
  aggregateProcessSamples,
  assessResourcePressure,
  intervals,
  round,
  stats,
} from "../lib/stress-tools.mjs";
import {
  startProcessTreeSampler,
  stopProcessTreeSampler,
} from "../lib/process-tree-sampler.mjs";
import { countBy, maxActiveByRole } from "./analysis.mjs";
import { verifyPersistence } from "./persistence.mjs";
import {
  processSamplerScript,
  projectRoot,
} from "./runtime.mjs";
import { compactResult, consumeDagStream } from "./stream.mjs";
import {
  delay,
  processIsAlive,
  randomHex,
  waitFor,
} from "./utils.mjs";

export async function runLevel({
  tandem: target,
  bootstrap: fixture,
  provider: mockProvider,
  profile: configuration,
  dagCount,
  levelIndex,
  report,
}) {
  const levelStartedAt = performance.now();
  const healthSampler = startHealthSampler(
    target.baseUrl,
    configuration.healthIntervalMs,
  );
  const controller = new AbortController();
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
        maxProcessCount: configuration.maxProcessCount,
        maxAggregateRssMiB: configuration.maxAggregateRssMiB,
        maxHandles: configuration.maxHandles,
        minAvailableMemoryMiB: configuration.minAvailableMemoryMiB,
      });
      if (pressure.pressure) {
        resourceAbort = {
          reasons: pressure.reasons,
          process: resource,
        };
        controller.abort(new Error(pressure.reasons.join("; ")));
      }
    },
  });
  const samplerReady = await waitFor(
    () => processSampler.samples.length > 0,
    5_000,
  );
  if (samplerReady === null) {
    throw new Error("The process-tree sampler did not start.");
  }

  const providerStartIndex = mockProvider.state.intervals.length;
  const launchedAt = performance.now();
  const streams = [];
  for (let index = 0; index < dagCount; index += 1) {
    if (controller.signal.aborted) break;
    const dagId = `l${levelIndex + 1}-d${String(index + 1).padStart(3, "0")}-${randomHex(3)}`;
    streams.push(
      consumeDagStream(target, fixture, configuration, {
        dagId,
        signal: controller.signal,
      }),
    );
    if (configuration.entryIntervalMs > 0 && index < dagCount - 1) {
      await delay(configuration.entryIntervalMs);
    }
  }
  const stagedEntryMs = performance.now() - launchedAt;
  const results = await Promise.all(streams);
  const elapsedMs = performance.now() - launchedAt;
  const providerIntervals = mockProvider.state.intervals.slice(providerStartIndex);
  const allWorkerPids = new Set(
    results.flatMap((result) =>
      result.agentEvents
        .filter((event) => Number.isInteger(event.pid) && event.pid > 0)
        .map((event) => event.pid),
    ),
  );
  const cleanupStartedAt = performance.now();
  const cleanupWait = allWorkerPids.size
    ? await waitFor(
        () => [...allWorkerPids].every((pid) => !processIsAlive(pid)),
        configuration.cleanupTimeoutMs,
        cleanupStartedAt,
      )
    : 0;
  const survivingWorkerPids = [...allWorkerPids].filter(processIsAlive);
  const processSamples = await stopProcessTreeSampler(processSampler);
  const health = await healthSampler.stop();
  const diagnostics = results.map((result) =>
    compactResult(result, providerIntervals),
  );
  const persisted = await verifyPersistence(
    target,
    fixture,
    results,
    configuration,
  );
  const processSummary = aggregateProcessSamples(
    processSamples,
    target.child.pid,
  );
  const completed = results.filter((result) => result.ok).length;
  const overlapValues = diagnostics
    .map((diagnostic) => diagnostic.specialistOverlapMs)
    .filter((value) => Number.isFinite(value));
  const taskFailures = diagnostics.filter(
    (diagnostic) =>
      diagnostic.completedRoles.length !== 4 ||
      diagnostic.distinctWorkerPids.length < 4 ||
      !diagnostic.providerRolesComplete ||
      diagnostic.specialistOverlapMs < configuration.minimumOverlapMs,
  );
  const persistenceFailures = persisted.failures;
  const failures = [
    ...results
      .filter((result) => !result.ok)
      .map((result) => ({
        dagId: result.dagId,
        error: result.error || "DAG did not complete.",
        finalStatus: result.finalStatus,
        eventCounts: result.eventCounts,
        runId: result.runId,
        workflowId: result.workflowId,
      })),
    ...taskFailures.map((diagnostic) => ({
      dagId: diagnostic.dagId,
      error: "DAG fan-out or process isolation assertion failed.",
      completedRoles: diagnostic.completedRoles,
      distinctWorkerPids: diagnostic.distinctWorkerPids,
      providerRoles: diagnostic.providerRoles,
      specialistOverlapMs: diagnostic.specialistOverlapMs,
    })),
    ...persistenceFailures,
  ];

  if (!resourceAbort && completed !== results.length) {
    report.failures.push({
      stage: "dag_level",
      dagCount,
      message: `${results.length - completed} DAG stream(s) failed.`,
      samples: failures.slice(0, 10),
    });
  }
  if (!resourceAbort && taskFailures.length) {
    report.failures.push({
      stage: "dag_fanout",
      dagCount,
      message: `${taskFailures.length} DAG(s) did not prove four persisted specialists with real fan-out.`,
      samples: taskFailures.slice(0, 10),
    });
  }
  if (persistenceFailures.length) {
    report.failures.push({
      stage: "dag_persistence",
      dagCount,
      message: `${persistenceFailures.length} DAG(s) did not match the durable workflow contract.`,
      samples: persistenceFailures.slice(0, 10),
    });
  }
  if (survivingWorkerPids.length) {
    report.failures.push({
      stage: "dag_cleanup",
      dagCount,
      message: `${survivingWorkerPids.length} specialist process(es) survived the level.`,
      pids: survivingWorkerPids.slice(0, 20),
    });
  }
  if (resourceAbort) {
    report.observations.push({
      stage: "dag_resource_breaker",
      dagCount,
      message: resourceAbort.reasons.join("; "),
    });
  }

  return {
    dagCount,
    launchedDags: streams.length,
    stagedEntryMs: round(stagedEntryMs, 1),
    elapsedMs: round(elapsedMs, 1),
    completed,
    failed: results.length - completed,
    successRate: round((completed / Math.max(1, results.length)) * 100, 2),
    expectedSpecialistExecutions: results.length * 4,
    observedWorkerCount: allWorkerPids.size,
    survivingWorkerCount: survivingWorkerPids.length,
    survivingWorkerPids: survivingWorkerPids.slice(0, 20),
    cleanupMs:
      cleanupWait === null ? null : round(performance.now() - cleanupStartedAt, 1),
    firstEventMs: stats(results.map((result) => result.firstEventMs)),
    firstTokenMs: stats(results.map((result) => result.firstTokenMs)),
    dagWallMs: stats(results.map((result) => result.endMs)),
    eventIntervalMs: stats(
      results.flatMap((result) => intervals(result.eventTimes)),
    ),
    tokenIntervalMs: stats(
      results.flatMap((result) => intervals(result.tokenTimes)),
    ),
    healthMs: health,
    overlapMs: stats(overlapValues),
    minimumObservedOverlapMs: overlapValues.length
      ? round(Math.min(...overlapValues), 1)
      : 0,
    provider: {
      requests: providerIntervals.length,
      roleCounts: countBy(providerIntervals, "role"),
      maxActiveByRole: maxActiveByRole(providerIntervals),
    },
    persistence: {
      verifiedDags: persisted.verified,
      expectedDags: results.length,
      persistedSpecialistExecutions: persisted.specialistExecutions,
      persistedCompletedTasks: persisted.completedTasks,
    },
    process: processSummary,
    resourceAbort,
    diagnostics: diagnostics.slice(0, 12),
    failures: failures.slice(0, 12),
    elapsedTotalMs: round(performance.now() - levelStartedAt, 1),
  };
}

export function detectDegradation(level, previous, configuration) {
  const reasons = [];
  const resourceLimited = Boolean(level.resourceAbort);
  if (!resourceLimited && level.failed > 0) {
    reasons.push(`${level.failed} DAG stream(s) failed`);
  }
  if (
    !resourceLimited &&
    (level.persistence.verifiedDags !== level.launchedDags ||
      level.persistence.persistedSpecialistExecutions !==
        level.launchedDags * 4)
  ) {
    reasons.push("persisted workflow or specialist count did not match");
  }
  if (
    !resourceLimited &&
    level.minimumObservedOverlapMs < configuration.minimumOverlapMs
  ) {
    reasons.push(
      `minimum Coder/Reviewer overlap ${level.minimumObservedOverlapMs}ms was below ${configuration.minimumOverlapMs}ms`,
    );
  }
  if (level.firstEventMs.p99 > configuration.maxFirstEventP99Ms) {
    reasons.push(
      `first-event p99 ${level.firstEventMs.p99}ms exceeded ${configuration.maxFirstEventP99Ms}ms`,
    );
  }
  if (level.firstTokenMs.p99 > configuration.maxFirstTokenP99Ms) {
    reasons.push(
      `first-token p99 ${level.firstTokenMs.p99}ms exceeded ${configuration.maxFirstTokenP99Ms}ms`,
    );
  }
  if (level.healthMs.p99 > configuration.maxHealthP99Ms) {
    reasons.push(
      `health p99 ${level.healthMs.p99}ms exceeded ${configuration.maxHealthP99Ms}ms`,
    );
  }
  if (level.dagWallMs.p99 > configuration.maxDagWallP99Ms) {
    reasons.push(
      `DAG wall p99 ${level.dagWallMs.p99}ms exceeded ${configuration.maxDagWallP99Ms}ms`,
    );
  }
  if (level.healthMs.errors > 0) {
    reasons.push(`${level.healthMs.errors} health probes failed`);
  }
  if (level.survivingWorkerCount > 0) {
    reasons.push(
      `${level.survivingWorkerCount} specialist process(es) survived`,
    );
  }
  if (level.resourceAbort) reasons.push(...level.resourceAbort.reasons);
  if (previous) {
    const wallRetention =
      previous.dagWallMs.p99 > 0
        ? level.dagWallMs.p99 / previous.dagWallMs.p99
        : 1;
    if (wallRetention > 4 && level.dagCount >= previous.dagCount * 2) {
      reasons.push(
        `DAG wall p99 grew ${round(wallRetention, 2)}x at the next level`,
      );
    }
  }
  return {
    degraded: reasons.length > 0,
    reasons,
    previous: previous?.dagCount ?? null,
  };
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
