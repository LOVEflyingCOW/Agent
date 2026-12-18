import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  aggregateProcessSamples,
  assessResourcePressure,
  classifyDagCapacityRunStatus,
  environmentSnapshot,
  parseArguments,
  parseIntegerList,
  positiveInteger,
  round,
  stats,
  summarizeDagCapacityLevels,
} from "./lib/stress-tools.mjs";
import {
  startProcessTreeSampler,
  stopProcessTreeSampler,
} from "./lib/process-tree-sampler.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const processSamplerScript = path.join(
  projectRoot,
  "scripts",
  "load",
  "process-sampler.ps1",
);
const outputPath = path.join(projectRoot, "tmp", "dag-capacity-result.json");
const cli = parseArguments(process.argv.slice(2));
const profileName = String(
  cli.profile || process.env.DAG_CAPACITY_PROFILE || "quick",
).toLowerCase();

const profiles = {
  quick: {
    levels: [1, 2, 4],
    entryIntervalMs: 15,
    roleDelayMs: 600,
    firstTokenDelayMs: 35,
    tokenCount: 12,
    tokenIntervalMs: 8,
    requestTimeoutMs: 90_000,
    healthIntervalMs: 100,
    cooldownMs: 1_000,
    cleanupTimeoutMs: 15_000,
    maxFirstEventP99Ms: 10_000,
    maxFirstTokenP99Ms: 30_000,
    maxHealthP99Ms: 2_000,
    maxDagWallP99Ms: 60_000,
    maxProcessCount: 384,
    maxAggregateRssMiB: 8_000,
    maxHandles: 200_000,
    minAvailableMemoryMiB: 512,
    minimumOverlapMs: 100,
    stopOnDegradation: true,
  },
  scale: {
    levels: [4, 8, 12, 16, 24, 32],
    entryIntervalMs: 10,
    roleDelayMs: 900,
    firstTokenDelayMs: 35,
    tokenCount: 24,
    tokenIntervalMs: 8,
    requestTimeoutMs: 120_000,
    healthIntervalMs: 100,
    cooldownMs: 1_500,
    cleanupTimeoutMs: 20_000,
    maxFirstEventP99Ms: 20_000,
    maxFirstTokenP99Ms: 40_000,
    maxHealthP99Ms: 2_000,
    maxDagWallP99Ms: 90_000,
    maxProcessCount: 640,
    maxAggregateRssMiB: 12_000,
    maxHandles: 300_000,
    minAvailableMemoryMiB: 512,
    minimumOverlapMs: 200,
    stopOnDegradation: true,
  },
  extreme: {
    levels: [8, 16, 24, 32, 48, 64],
    entryIntervalMs: 8,
    roleDelayMs: 1_200,
    firstTokenDelayMs: 35,
    tokenCount: 32,
    tokenIntervalMs: 8,
    requestTimeoutMs: 180_000,
    healthIntervalMs: 100,
    cooldownMs: 2_000,
    cleanupTimeoutMs: 30_000,
    maxFirstEventP99Ms: 30_000,
    maxFirstTokenP99Ms: 60_000,
    maxHealthP99Ms: 2_500,
    maxDagWallP99Ms: 150_000,
    maxProcessCount: 1_024,
    maxAggregateRssMiB: 14_000,
    maxHandles: 500_000,
    minAvailableMemoryMiB: 512,
    minimumOverlapMs: 250,
    stopOnDegradation: true,
  },
};

if (!profiles[profileName]) {
  throw new Error(
    `Unknown profile "${profileName}". Use quick, scale, or extreme.`,
  );
}

const profile = { ...profiles[profileName] };
if (cli.levels) {
  profile.levels = parseIntegerList(cli.levels, { minimum: 1, maximum: 128 });
}
if (cli["entry-interval-ms"]) {
  profile.entryIntervalMs = positiveInteger(
    cli["entry-interval-ms"],
    profile.entryIntervalMs,
  );
}
if (cli["role-delay-ms"]) {
  profile.roleDelayMs = positiveInteger(
    cli["role-delay-ms"],
    profile.roleDelayMs,
  );
}
if (cli["token-count"]) {
  profile.tokenCount = positiveInteger(cli["token-count"], profile.tokenCount);
}
if (cli["token-interval-ms"]) {
  profile.tokenIntervalMs = positiveInteger(
    cli["token-interval-ms"],
    profile.tokenIntervalMs,
  );
}
if (cli["no-stop-on-degradation"] === true) {
  profile.stopOnDegradation = false;
}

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
  writeReport(report);
}

console.log(`DAG_CAPACITY_OK ${outputPath}`);
if (!["passed", "resource_limited"].includes(report.status)) {
  console.error(`DAG_CAPACITY_STATUS ${report.status}`);
  process.exitCode = 1;
}

async function runLevel({
  tandem: target,
  bootstrap: fixture,
  provider: mockProvider,
  profile: configuration,
  dagCount,
  levelIndex,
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

async function consumeDagStream(
  target,
  fixture,
  configuration,
  { dagId, signal },
) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("DAG request deadline exceeded.")),
    configuration.requestTimeoutMs,
  );
  timeout.unref?.();
  const combinedSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const startedAt = performance.now();
  const result = {
    dagId,
    ok: false,
    httpStatus: null,
    contentType: null,
    firstEventMs: null,
    firstTokenMs: null,
    endMs: null,
    eventTimes: [],
    tokenTimes: [],
    eventCounts: {},
    agentEvents: [],
    taskTimings: {},
    runId: null,
    workflowId: null,
    finalStatus: null,
    error: null,
  };

  try {
    const body = dagPayload(dagId);
    const response = await fetch(`${target.baseUrl}/api/chat`, {
      method: "POST",
      headers: chatHeaders(fixture),
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
    result.httpStatus = response.status;
    result.contentType = response.headers.get("content-type");
    if (!response.ok) {
      const errorBody = (await response.text()).slice(0, 4_000);
      throw new Error(`Chat returned ${response.status}: ${errorBody}`);
    }
    if (!response.body?.getReader) {
      throw new Error("Chat response did not expose a streaming body.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let terminal = false;
    while (!terminal) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      buffer = buffer.replaceAll("\r\n", "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = parseSseBlock(block);
        if (event) {
          const now = performance.now();
          if (result.firstEventMs === null) {
            result.firstEventMs = now - startedAt;
          }
          result.eventTimes.push(now);
          result.eventCounts[event.event] =
            (result.eventCounts[event.event] || 0) + 1;
          if (event.event === "meta") {
            result.runId = event.data?.runId || result.runId;
            result.workflowId = event.data?.workflowId || result.workflowId;
          }
          if (event.event === "token" && result.firstTokenMs === null) {
            result.firstTokenMs = now - startedAt;
            result.tokenTimes.push(now);
          } else if (event.event === "token") {
            result.tokenTimes.push(now);
          }
          if (event.event === "agent") {
            captureAgentEvent(result, event.data, now);
          }
          if (event.event === "done") {
            result.finalStatus = event.data?.status || null;
            terminal = true;
          }
          if (event.event === "error") {
            result.error = String(
              event.data?.message || event.data?.error || "Streaming error.",
            );
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    reader.releaseLock();
    result.endMs = performance.now() - startedAt;
    if (!terminal && !result.error) {
      result.error = "SSE ended before a terminal done event.";
    }
    result.ok = result.finalStatus === "completed";
    return result;
  } catch (error) {
    result.error = String(error?.message || error);
    result.endMs = performance.now() - startedAt;
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

function captureAgentEvent(result, data, now) {
  const role = String(data?.role || "unknown");
  const taskKey = String(data?.taskKey || data?.id || role);
  const status = String(data?.status || "unknown");
  const pid = Number.isInteger(data?.pid) ? data.pid : null;
  result.agentEvents.push({
    role,
    taskKey,
    status,
    pid,
    atMs: round(now, 1),
  });
  const timing = result.taskTimings[taskKey] || {
    role,
    startAt: null,
    endAt: null,
    pid: null,
  };
  if (status === "working" || status === "running") {
    timing.startAt ??= now;
    if (pid) timing.pid = pid;
  }
  if (status === "completed" || status === "done") {
    timing.endAt = now;
    if (pid) timing.pid = pid;
  }
  result.taskTimings[taskKey] = timing;
}

function compactResult(result, providerIntervals) {
  const completedRoles = Object.values(result.taskTimings)
    .filter((timing) => timing.endAt !== null)
    .map((timing) => timing.role);
  const workerPids = result.agentEvents
    .filter((event) => Number.isInteger(event.pid))
    .map((event) => event.pid);
  const providerForDag = providerIntervals.filter(
    (record) => record.dagId === result.dagId,
  );
  return {
    dagId: result.dagId,
    ok: result.ok,
    runId: result.runId,
    workflowId: result.workflowId,
    finalStatus: result.finalStatus,
    firstEventMs:
      result.firstEventMs === null ? null : round(result.firstEventMs, 1),
    firstTokenMs:
      result.firstTokenMs === null ? null : round(result.firstTokenMs, 1),
    wallMs: result.endMs === null ? null : round(result.endMs, 1),
    eventCounts: result.eventCounts,
    completedRoles,
    distinctWorkerPids: [...new Set(workerPids)],
    providerRoles: [...new Set(providerForDag.map((record) => record.role))],
    providerRolesComplete:
      ["researcher", "coder", "reviewer", "synthesizer"].every((role) =>
        providerForDag.some((record) => record.role === role),
      ),
    specialistOverlapMs: round(
      roleOverlap(providerForDag, "coder", "reviewer"),
      1,
    ),
    error: result.error,
  };
}

async function verifyPersistence(
  target,
  fixture,
  results,
  configuration,
) {
  const failures = [];
  let verified = 0;
  let specialistExecutions = 0;
  let completedTasks = 0;
  for (const result of results) {
    if (!result.ok) continue;
    if (!result.runId || !result.workflowId) {
      failures.push({
        dagId: result.dagId,
        error: "Stream did not emit both runId and workflowId.",
      });
      continue;
    }
    try {
      const run = await fetchJsonEventually(
        `${target.baseUrl}/api/agent-runs/${result.runId}`,
        chatHeaders(fixture),
        (body) => body?.status === "completed",
        configuration.cleanupTimeoutMs,
        (body) => isTerminalStatus(body?.status),
      );
      const workflow = await fetchJsonEventually(
        `${target.baseUrl}/api/agent-workflows/${result.workflowId}`,
        chatHeaders(fixture),
        (body) => body?.status === "completed",
        configuration.cleanupTimeoutMs,
        (body) => isTerminalStatus(body?.status),
      );
      if (run.status !== "completed" || workflow.status !== "completed") {
        failures.push({
          dagId: result.dagId,
          error: "Persisted run or workflow reached a terminal failure state.",
          runStatus: run.status,
          workflowStatus: workflow.status,
        });
        continue;
      }
      const workflowEvents = await fetchJsonEventually(
        `${target.baseUrl}/api/agent-workflows/${result.workflowId}/events`,
        chatHeaders(fixture),
        (body) =>
          Array.isArray(body?.events) &&
          body.events.filter((event) => event.type === "task.completed").length >=
            4,
        configuration.cleanupTimeoutMs,
      );
      const runSpecialists = Array.isArray(run.specialistExecutions)
        ? run.specialistExecutions
        : [];
      const tasks = Array.isArray(workflow.tasks) ? workflow.tasks : [];
      const taskCompleted = tasks.filter((task) => task.status === "completed");
      const completedEvents = workflowEvents.events.filter(
        (event) => event.type === "task.completed",
      );
      const roles = new Set(runSpecialists.map((execution) => execution.role));
      const persistedPids = new Set(
        runSpecialists
          .map((execution) => Number(execution.pid))
          .filter((pid) => Number.isInteger(pid) && pid > 0),
      );
      const valid =
        run.status === "completed" &&
        workflow.status === "completed" &&
        runSpecialists.length === 4 &&
        persistedPids.size === 4 &&
        ["researcher", "coder", "reviewer", "synthesizer"].every((role) =>
          roles.has(role),
        ) &&
        taskCompleted.length === 4 &&
        completedEvents.length >= 4;
      if (!valid) {
        failures.push({
          dagId: result.dagId,
          error: "Persisted workflow contract did not match.",
          runStatus: run.status,
          workflowStatus: workflow.status,
          specialistCount: runSpecialists.length,
          specialistRoles: [...roles],
          distinctPids: persistedPids.size,
          completedTasks: taskCompleted.length,
          completedEvents: completedEvents.length,
        });
        continue;
      }
      verified += 1;
      specialistExecutions += runSpecialists.length;
      completedTasks += taskCompleted.length;
    } catch (error) {
      failures.push({
        dagId: result.dagId,
        error: String(error?.message || error),
        runId: result.runId,
        workflowId: result.workflowId,
      });
    }
  }
  return { verified, specialistExecutions, completedTasks, failures };
}

async function fetchJsonEventually(
  url,
  headers,
  predicate,
  timeoutMs,
  terminalPredicate = () => false,
) {
  const deadline = Date.now() + timeoutMs;
  let lastBody = null;
  while (Date.now() < deadline) {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      lastBody = await response.json();
      if (predicate(lastBody)) return lastBody;
      if (terminalPredicate(lastBody)) return lastBody;
    }
    await delay(50);
  }
  throw new Error(
    `Timed out waiting for persisted state at ${url}: ${JSON.stringify(lastBody).slice(0, 1_000)}`,
  );
}

function isTerminalStatus(status) {
  return ["completed", "failed", "cancelled", "error"].includes(status);
}

function detectDegradation(level, previous, configuration) {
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
  return { degraded: reasons.length > 0, reasons, previous: previous?.dagCount ?? null };
}

async function startMockProvider(configuration) {
  const state = {
    requests: 0,
    streamingRequests: 0,
    streamEvents: 0,
    roleCounts: {},
    roleActive: {},
    roleMaxActive: {},
    intervals: [],
    firstTokenDurations: [],
  };
  const server = http.createServer((req, res) => {
    void handleMockRequest(req, res, configuration, state);
  });
  server.keepAliveTimeout = 15_000;
  server.requestTimeout = configuration.requestTimeoutMs;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address !== "object") {
    throw new Error("The mock provider did not expose a TCP address.");
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    endpoint: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    state,
  };
}

async function handleMockRequest(req, res, configuration, state) {
  if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Not found." } }));
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Invalid JSON body." } }));
    return;
  }

  state.requests += 1;
  const role = detectRole(body);
  const text = requestText(body);
  const dagId =
    text.match(/TANDEM_BENCHMARK_DAG\s+([A-Za-z0-9._:-]+)/)?.[1] ||
    `unscoped-${state.requests}`;
  state.roleCounts[role] = (state.roleCounts[role] || 0) + 1;
  state.roleActive[role] = (state.roleActive[role] || 0) + 1;
  state.roleMaxActive[role] = Math.max(
    state.roleMaxActive[role] || 0,
    state.roleActive[role],
  );
  const interval = {
    dagId,
    role,
    startedAt: performance.now(),
    endedAt: null,
  };
  state.intervals.push(interval);
  const finishInterval = () => {
    if (interval.endedAt !== null) return;
    interval.endedAt = performance.now();
    state.roleActive[role] = Math.max(0, (state.roleActive[role] || 1) - 1);
  };

  if (body.stream === true && role === "synthesizer") {
    state.streamingRequests += 1;
    await delay(configuration.firstTokenDelayMs);
    if (res.destroyed || res.writableEnded) {
      finishInterval();
      return;
    }
    streamSynthesizerResponse(
      res,
      configuration,
      state,
      finishInterval,
      interval.startedAt,
    );
    return;
  }

  await delay(configuration.roleDelayMs);
  if (res.destroyed || res.writableEnded) {
    finishInterval();
    return;
  }
  const content = roleContent(role);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: `dag-mock-${state.requests}`,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: Math.max(1, Math.ceil(content.length / 4)),
        total_tokens: 100 + Math.max(1, Math.ceil(content.length / 4)),
      },
    }),
  );
  finishInterval();
}

function streamSynthesizerResponse(
  res,
  configuration,
  state,
  finishInterval,
  startedAt,
) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  let index = 0;
  let closed = false;
  let timer = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    finishInterval();
  };
  const finish = () => {
    if (closed || res.writableEnded) return;
    cleanup();
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  };
  const sendNext = () => {
    if (closed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }
    if (index === 0) {
      state.firstTokenDurations.push(performance.now() - startedAt);
    }
    if (index >= configuration.tokenCount) {
      finish();
      return;
    }
    const text = `dag-token-${String(index).padStart(3, "0")} `;
    index += 1;
    state.streamEvents += 1;
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: text }, finish_reason: null }],
      })}\n\n`,
    );
    if (index >= configuration.tokenCount) finish();
  };
  res.on("close", cleanup);
  sendNext();
  timer = setInterval(sendNext, configuration.tokenIntervalMs);
}

async function startTandem(providerBaseUrl) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-dag-capacity-"));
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
      TANDEM_MODEL_PROVIDER: "compatible",
      TANDEM_MODEL: "dag-capacity-model",
      TANDEM_MODEL_BASE_URL: providerBaseUrl,
      TANDEM_DATA_DIR: dataDirectory,
      TANDEM_RATE_LIMIT_DISABLED: "1",
      TANDEM_LISTEN_BACKLOG: "4096",
      TANDEM_LOG_REQUESTS: "0",
      TANDEM_HOUSEKEEPING_INTERVAL_MS: "86400000",
      TANDEM_SHUTDOWN_TIMEOUT_MS: "5000",
      TANDEM_MODEL_TIMEOUT_MS: "60000",
      TANDEM_SPECIALIST_TIMEOUT_MS: "120000",
      TANDEM_WORKER_READY_TIMEOUT_MS: "10000",
      TANDEM_MAX_MODEL_ROUNDS: "3",
      TANDEM_MAX_TOOL_CALLS: "4",
      TANDEM_TASK_GRAPH_MAX_NODES: "32",
      TANDEM_TASK_GRAPH_MAX_CONCURRENCY: "4",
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
  const email = `dag-${Date.now()}-${process.pid}@example.test`;
  const registration = await fetch(`${target.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      displayName: "DAG Capacity Owner",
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
  if (!session || !csrf) {
    throw new Error("Session cookies are missing from registration.");
  }
  const workspaceId = `dag-${randomHex(24)}`;
  const workspaceResponse = await fetch(`${target.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      Cookie: `tandem_session=${session}`,
      "x-csrf-token": csrf,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: workspaceId,
      name: "DAG Capacity Workspace",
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
    cookie: `tandem_session=${session}`,
    csrf,
    workspaceId,
    repositoryKey: workspace.repositoryKey,
  };
}

function dagPayload(dagId) {
  return {
    conversationId: `dag-conversation-${dagId}`,
    message:
      `TANDEM_BENCHMARK_DAG ${dagId} Build, review, and synthesize a measured plan for a high-concurrency agent workflow.`,
    attachments: [],
    history: [],
    knowledge: [],
    options: {
      agentMode: "team",
      contextMode: "workspace",
      taskGraph: {
        key: `dag-capacity-${dagId}`,
        name: `DAG capacity ${dagId}`,
        maxConcurrency: 4,
        nodes: [
          { key: "research", role: "researcher", title: "Research" },
          {
            key: "implement",
            role: "coder",
            title: "Implement",
            dependsOn: ["research"],
          },
          {
            key: "review",
            role: "reviewer",
            title: "Review",
            dependsOn: ["research"],
          },
          {
            key: "synthesize",
            role: "synthesizer",
            title: "Synthesize",
            dependsOn: ["implement", "review"],
          },
        ],
      },
    },
    settings: {
      memory: false,
      citations: false,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

function chatHeaders(bootstrap) {
  return {
    Cookie: bootstrap.cookie,
    "x-csrf-token": bootstrap.csrf,
    "x-workspace-id": bootstrap.workspaceId,
    "Content-Type": "application/json",
  };
}

function workspaceState() {
  return {
    schemaVersion: 1,
    conversations: [
      {
        id: "conversation-benchmark",
        title: "DAG capacity fixture",
        projectId: "project-benchmark",
        createdAt: "09:00",
        updatedAt: "09:00",
        messages: [],
        tasks: [],
      },
    ],
    activeConversationId: "conversation-benchmark",
    agents: [],
    workflows: [],
    projects: [{ id: "project-benchmark", name: "DAG capacity fixture" }],
    library: [],
    settings: {
      memory: false,
      citations: false,
      requireApproval: true,
      allowNetwork: false,
    },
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

function roleOverlap(records, firstRole, secondRole) {
  const first = records.find((record) => record.role === firstRole);
  const second = records.find((record) => record.role === secondRole);
  if (
    !first ||
    !second ||
    first.endedAt === null ||
    second.endedAt === null
  ) {
    return 0;
  }
  return Math.max(
    0,
    Math.min(first.endedAt, second.endedAt) -
      Math.max(first.startedAt, second.startedAt),
  );
}

function maxActiveByRole(records) {
  const active = {};
  const result = {};
  const sorted = records
    .flatMap((record) => [
      { role: record.role, at: record.startedAt, delta: 1 },
      { role: record.role, at: record.endedAt ?? Number.POSITIVE_INFINITY, delta: -1 },
    ])
    .sort((left, right) => left.at - right.at || right.delta - left.delta);
  for (const event of sorted) {
    active[event.role] = Math.max(0, (active[event.role] || 0) + event.delta);
    result[event.role] = Math.max(result[event.role] || 0, active[event.role]);
  }
  return result;
}

function countBy(records, key) {
  return records.reduce((result, record) => {
    const value = String(record[key] || "unknown");
    result[value] = (result[value] || 0) + 1;
    return result;
  }, {});
}

function summarize(current) {
  const levels = current.levels;
  return {
    levelsRun: levels.length,
    ...summarizeDagCapacityLevels(levels),
    persistedSpecialistExecutions: levels.reduce(
      (sum, level) => sum + level.persistence.persistedSpecialistExecutions,
      0,
    ),
    persistedCompletedTasks: levels.reduce(
      (sum, level) => sum + level.persistence.persistedCompletedTasks,
      0,
    ),
    note:
      "This measures real process-isolated DAG fan-out and long-lived SSE behavior, not request QPS.",
  };
}

function parseSseBlock(block) {
  if (!block.trim()) return null;
  const lines = block.split("\n");
  const event =
    lines.find((line) => line.startsWith("event:"))?.slice(6).trim() ||
    "message";
  const rawData = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  if (!rawData) return null;
  return { event, data: JSON.parse(rawData) };
}

function detectRole(body) {
  const system = Array.isArray(body?.messages)
    ? body.messages.find((message) => message?.role === "system")
    : null;
  const content = typeof system?.content === "string" ? system.content : "";
  for (const role of ["researcher", "coder", "reviewer", "synthesizer"]) {
    if (content.includes(`${role} specialist`)) return role;
  }
  return "unknown";
}

function requestText(body) {
  return Array.isArray(body?.messages)
    ? body.messages
        .map((message) =>
          typeof message?.content === "string"
            ? message.content
            : JSON.stringify(message?.content || ""),
        )
        .join("\n")
    : "";
}

function roleContent(role) {
  return `${role} completed its measured DAG handoff. `.repeat(6).trim();
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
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
    console.error("Failed to remove DAG capacity fixture.", error);
    return false;
  }
}

async function stopProvider(target) {
  if (!target) return true;
  target.server.closeAllConnections?.();
  target.server.close();
  await Promise.race([once(target.server, "close"), delay(3_000)]);
  return true;
}

async function waitFor(predicate, timeoutMs, startedAt = performance.now()) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return performance.now() - startedAt;
    await delay(25);
  }
  return null;
}

function intervals(values) {
  const result = [];
  for (let index = 1; index < values.length; index += 1) {
    result.push(values[index] - values[index - 1]);
  }
  return result;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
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

function randomHex(bytes) {
  return randomBytes(bytes).toString("hex");
}

function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

function writeReport(value) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
