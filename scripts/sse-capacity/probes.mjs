import path from "node:path";
import { performance } from "node:perf_hooks";
import { aggregateProcessSamples, round } from "../lib/stress-tools.mjs";
import {
  startProcessTreeSampler,
  stopProcessTreeSampler,
} from "../lib/process-tree-sampler.mjs";
import {
  chatHeaders,
  chatPayload,
  benchmarkDagPayload,
  startTandem,
  bootstrapWorkspace,
  stopTandem,
  waitForPidsGone,
} from "./runtime.mjs";
import {
  compactStreamDiagnostics,
  consumeTeamStream,
  startRawSseStream,
} from "./sse-client.mjs";
import {
  delay,
  processIsAlive,
  stats,
  waitFor,
  waitForAsync,
} from "./utils.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");
const processSamplerScript = path.join(
  projectRoot,
  "scripts",
  "load",
  "process-sampler.ps1",
);

export async function runCancellationWaves({
  tandem: target,
  bootstrap: fixture,
  profile,
}) {
  const waves = [];
  for (let wave = 1; wave <= profile.cancellationWaves; wave += 1) {
    const probes = await Promise.all(
      Array.from({ length: profile.cancellationsPerWave }, (_, index) =>
        runCancellationProbe({
          tandem: target,
          bootstrap: fixture,
          profile,
          wave,
          index,
        }),
      ),
    );
    waves.push(compactProbeWave(wave, probes));
    console.error(
      `[cancel-wave] wave=${wave} passed=${probes.filter((probe) => probe.passed).length}/${probes.length}`,
    );
  }
  return summarizeProbeWaves(waves);
}

async function runCancellationProbe({
  tandem: target,
  bootstrap: fixture,
  profile,
  wave,
  index,
}) {
  const probeState = {
    runId: null,
    workerPids: new Set(),
    roles: new Set(),
    startedAt: performance.now(),
  };
  const streamController = new AbortController();
  const conversationId = `cancel-w${wave}-p${index}-${Date.now()}`;
  let streamResult = null;
  const streamPromise = consumeTeamStream(target, fixture, profile, {
    conversationId,
    signal: streamController.signal,
    payload: benchmarkDagPayload(
      conversationId,
      "TANDEM_BENCHMARK_CANCELLATION cancel this run while parallel specialists are active.",
    ),
    onEvent: (event) => {
      if (event.event === "meta" && event.data?.runId) {
        probeState.runId = event.data.runId;
      }
      if (
        event.event === "agent" &&
        event.data?.status === "working" &&
        Number.isInteger(event.data.pid)
      ) {
        probeState.workerPids.add(event.data.pid);
        probeState.roles.add(String(event.data.role || "unknown"));
      }
    },
  }).then((result) => {
    streamResult = result;
    return result;
  });

  let cancelResponse = null;
  let persisted = null;
  let error = null;
  let workerExitMs = null;
  try {
    const readyAt = await waitFor(
      () => Boolean(probeState.runId && probeState.workerPids.size >= 2),
      20_000,
      probeState.startedAt,
    );
    if (readyAt === null) {
      throw new Error(
        "Cancellation probe never observed a run with two concurrently active specialists.",
      );
    }

    const cancelStartedAt = performance.now();
    cancelResponse = await fetch(
      `${target.baseUrl}/api/agents/runs/${probeState.runId}/cancel`,
      {
        method: "POST",
        headers: chatHeaders(target, fixture),
        signal: AbortSignal.timeout(10_000),
      },
    );
    await cancelResponse.arrayBuffer();
    const cancelHttpMs = performance.now() - cancelStartedAt;
    workerExitMs = await waitForPidsGone(
      [...probeState.workerPids],
      8_000,
      cancelStartedAt,
    );
    persisted = await fetchPersistedRun(
      target,
      fixture,
      probeState.runId,
      "cancelled",
    );
    return {
      wave,
      index,
      runId: probeState.runId,
      activeRoles: [...probeState.roles],
      activeWorkerCount: probeState.workerPids.size,
      cancelHttpStatus: cancelResponse.status,
      cancelHttpMs: round(cancelHttpMs, 1),
      workerExitMs: workerExitMs === null ? null : round(workerExitMs, 1),
      allWorkersReaped:
        workerExitMs !== null &&
        [...probeState.workerPids].every((pid) => !processIsAlive(pid)),
      persistedStatus: persisted?.status || null,
      persistedSpecialistCount: persisted?.specialistExecutions?.length || 0,
      stream: compactStreamDiagnostics(streamResult),
      passed:
        cancelResponse.status === 202 &&
        persisted?.status === "cancelled" &&
        workerExitMs !== null &&
        [...probeState.workerPids].every((pid) => !processIsAlive(pid)),
      error: null,
    };
  } catch (caught) {
    error = String(caught?.message || caught);
    streamController.abort();
    streamResult =
      (await Promise.race([streamPromise, delay(5_000)])) || streamResult;
    return {
      wave,
      index,
      runId: probeState.runId,
      activeRoles: [...probeState.roles],
      activeWorkerCount: probeState.workerPids.size,
      cancelHttpStatus: cancelResponse?.status || null,
      cancelHttpMs: null,
      workerExitMs: workerExitMs === null ? null : round(workerExitMs, 1),
      allWorkersReaped: false,
      persistedStatus: persisted?.status || null,
      persistedSpecialistCount: persisted?.specialistExecutions?.length || 0,
      stream: compactStreamDiagnostics(streamResult),
      passed: false,
      error,
    };
  } finally {
    await Promise.race([streamPromise, delay(10_000)]);
  }
}

export async function runAbruptDisconnectWaves({
  tandem: target,
  bootstrap: fixture,
  profile,
}) {
  const waves = [];
  for (let wave = 1; wave <= profile.cancellationWaves; wave += 1) {
    const probes = await Promise.all(
      Array.from({ length: profile.abruptDisconnects }, (_, index) =>
        runAbruptDisconnectProbe({
          tandem: target,
          bootstrap: fixture,
          profile,
          wave,
          index,
        }),
      ),
    );
    waves.push(compactProbeWave(wave, probes));
    console.error(
      `[disconnect-wave] wave=${wave} passed=${probes.filter((probe) => probe.passed).length}/${probes.length}`,
    );
  }
  return summarizeProbeWaves(waves);
}

async function runAbruptDisconnectProbe({
  tandem: target,
  bootstrap: fixture,
  profile,
  wave,
  index,
}) {
  const probeState = {
    runId: null,
    workerPids: new Set(),
    roles: new Set(),
    startedAt: performance.now(),
  };
  const streamController = new AbortController();
  const conversationId = `disconnect-w${wave}-p${index}-${Date.now()}`;
  let streamResult = null;
  const streamPromise = consumeTeamStream(target, fixture, profile, {
    conversationId,
    signal: streamController.signal,
    payload: benchmarkDagPayload(
      conversationId,
      "TANDEM_BENCHMARK_CANCELLATION simulate an abrupt client disconnect while parallel specialists are active.",
    ),
    onEvent: (event) => {
      if (event.event === "meta" && event.data?.runId) {
        probeState.runId = event.data.runId;
      }
      if (
        event.event === "agent" &&
        event.data?.status === "working" &&
        Number.isInteger(event.data.pid)
      ) {
        probeState.workerPids.add(event.data.pid);
        probeState.roles.add(String(event.data.role || "unknown"));
      }
    },
  }).then((result) => {
    streamResult = result;
    return result;
  });

  let persisted = null;
  let workerExitMs = null;
  let error = null;
  try {
    const readyAt = await waitFor(
      () => Boolean(probeState.runId && probeState.workerPids.size >= 2),
      20_000,
      probeState.startedAt,
    );
    if (readyAt === null) {
      throw new Error(
        "Disconnect probe never observed a run with two concurrently active specialists.",
      );
    }

    const disconnectStartedAt = performance.now();
    streamController.abort(new Error("Simulated abrupt client disconnect."));
    workerExitMs = await waitForPidsGone(
      [...probeState.workerPids],
      10_000,
      disconnectStartedAt,
    );
    persisted = await fetchPersistedRun(
      target,
      fixture,
      probeState.runId,
      "cancelled",
    );
    return {
      wave,
      index,
      runId: probeState.runId,
      activeRoles: [...probeState.roles],
      activeWorkerCount: probeState.workerPids.size,
      workerExitMs: workerExitMs === null ? null : round(workerExitMs, 1),
      allWorkersReaped:
        workerExitMs !== null &&
        [...probeState.workerPids].every((pid) => !processIsAlive(pid)),
      persistedStatus: persisted?.status || null,
      persistedSpecialistCount: persisted?.specialistExecutions?.length || 0,
      stream: compactStreamDiagnostics(streamResult),
      passed:
        persisted?.status === "cancelled" &&
        workerExitMs !== null &&
        [...probeState.workerPids].every((pid) => !processIsAlive(pid)),
      error: null,
    };
  } catch (caught) {
    error = String(caught?.message || caught);
    streamController.abort();
    streamResult =
      (await Promise.race([streamPromise, delay(5_000)])) || streamResult;
    return {
      wave,
      index,
      runId: probeState.runId,
      activeRoles: [...probeState.roles],
      activeWorkerCount: probeState.workerPids.size,
      workerExitMs: workerExitMs === null ? null : round(workerExitMs, 1),
      allWorkersReaped: false,
      persistedStatus: persisted?.status || null,
      persistedSpecialistCount: persisted?.specialistExecutions?.length || 0,
      stream: compactStreamDiagnostics(streamResult),
      passed: false,
      error,
    };
  } finally {
    await Promise.race([streamPromise, delay(10_000)]);
  }
}

export async function runSlowReaderProbe({ profile, provider }) {
  let target = null;
  let fixture = null;
  let rawStream = null;
  let processSampler = null;
  const startedAt = performance.now();
  try {
    target = await startTandem(provider.baseUrl, {
      maxBufferedBytes: profile.slowReaderMaxBufferedBytes,
      model: "tandem-slow-reader-benchmark",
    });
    fixture = await bootstrapWorkspace(target);
    processSampler = startProcessTreeSampler({
      scriptPath: processSamplerScript,
      cwd: projectRoot,
      rootPids: [target.child.pid],
      intervalMs: 250,
      discoveryIntervalMs: 500,
    });
    await waitFor(() => processSampler.samples.length > 0, 5_000);
    const conversationId = `slow-reader-${Date.now()}`;
    rawStream = startRawSseStream(
      target,
      fixture,
      chatPayload(conversationId, {
        message:
          "TANDEM_BENCHMARK_SLOW_READER pause the SSE reader while the provider emits a high-rate token flood.",
      }),
      {
        timeoutMs: profile.requestTimeoutMs,
        pauseAfterTokenCount: profile.slowReaderPauseAfterTokens,
      },
    );
    const pausedAt = await waitFor(
      () =>
        Boolean(
          rawStream.runId &&
            rawStream.synthesizerPid &&
            rawStream.eventCounts.token >= profile.slowReaderPauseAfterTokens &&
            rawStream.pausedAt !== null,
        ),
      30_000,
      startedAt,
    );
    if (pausedAt === null) {
      throw new Error(
        `Slow-reader probe never reached a paused synthesizer stream: ${JSON.stringify(
          {
            statusCode: rawStream.statusCode,
            runId: rawStream.runId,
            synthesizerPid: rawStream.synthesizerPid,
            workerPids: [...rawStream.workerPids],
            eventCounts: rawStream.eventCounts,
            error: rawStream.error,
            lastEvent: rawStream.lastEvent,
          },
        )}`,
      );
    }

    let persisted = null;
    let persistenceError = null;
    try {
      persisted = await fetchPersistedRun(
        target,
        fixture,
        rawStream.runId,
        "cancelled",
        Math.max(8_000, profile.slowReaderPauseMs + 5_000),
      );
    } catch (error) {
      persistenceError = String(error?.message || error);
    }

    const cleanupStartedAt = performance.now();
    let workerExitMs = null;
    if (rawStream.workerPids.size) {
      workerExitMs = await waitForPidsGone(
        [...rawStream.workerPids],
        10_000,
        cleanupStartedAt,
      );
    }
    if (!rawStream.settled) rawStream.resume();
    await Promise.race([rawStream.promise, delay(1_000)]);
    const settledAfterResume = rawStream.settled;
    if (!rawStream.settled) {
      rawStream.abort("The slow-reader probe closed the lingering test socket.");
      await Promise.race([rawStream.promise, delay(2_000)]);
    }
    const survivingPids = [...rawStream.workerPids].filter(processIsAlive);
    const process = await stopProcessTreeSampler(processSampler);
    processSampler = null;
    const serverAbortedStream = rawStream.aborted || Boolean(rawStream.error);
    const tokenEventsObserved = rawStream.eventCounts.token || 0;
    const passed =
      Boolean(rawStream.runId) &&
      rawStream.workerPids.size > 0 &&
      rawStream.firstTokenMs !== null &&
      tokenEventsObserved >= profile.slowReaderPauseAfterTokens &&
      tokenEventsObserved < profile.slowReaderTokenCount &&
      workerExitMs !== null &&
      survivingPids.length === 0 &&
      persisted?.status === "cancelled";
    return {
      outcome: passed ? "backpressure_cancelled_and_reaped" : "unsettled",
      passed,
      runId: rawStream.runId,
      activeRoles: [...rawStream.roles],
      observedWorkerCount: rawStream.workerPids.size,
      httpStatus: rawStream.statusCode,
      eventCounts: rawStream.eventCounts,
      firstEventMs:
        rawStream.firstEventMs === null
          ? null
          : round(rawStream.firstEventMs, 1),
      firstTokenMs:
        rawStream.firstTokenMs === null
          ? null
          : round(rawStream.firstTokenMs, 1),
      workerExitMs: workerExitMs === null ? null : round(workerExitMs, 1),
      streamEnded: rawStream.settled,
      streamEndMs:
        rawStream.endMs === null ? null : round(rawStream.endMs, 1),
      streamError: rawStream.error,
      serverAbortedStream,
      settledAfterResume,
      socketAbortedByProbe: !settledAfterResume && rawStream.aborted,
      closeObservedAt:
        rawStream.closeObservedAt === null
          ? null
          : round(rawStream.closeObservedAt, 1),
      resumedAfterPause: rawStream.resumedAt !== null,
      persistedStatus: persisted?.status || null,
      persistedSpecialistCount: persisted?.specialistExecutions?.length || 0,
      persistenceError,
      survivingWorkerPids: survivingPids.slice(0, 20),
      maxBufferedBytes: profile.slowReaderMaxBufferedBytes,
      tokenCount: profile.slowReaderTokenCount,
      tokenIntervalMs: profile.slowReaderTokenIntervalMs,
      chunkBytes: profile.slowReaderChunkBytes,
      pauseAfterTokens: profile.slowReaderPauseAfterTokens,
      tokenEventsObserved,
      pauseMs: profile.slowReaderPauseMs,
      process: aggregateProcessSamples(process, target.child.pid),
      elapsedMs: round(performance.now() - startedAt, 1),
      cleanup: {
        tandemStopped: await stopTandem(target),
      },
    };
  } catch (error) {
    rawStream?.abort();
    if (processSampler) {
      await stopProcessTreeSampler(processSampler).catch(() => []);
    }
    return {
      outcome: "probe_failed",
      passed: false,
      error: String(error?.stack || error),
      elapsedMs: round(performance.now() - startedAt, 1),
      cleanup: {
        tandemStopped: await stopTandem(target),
      },
    };
  }
}

async function fetchPersistedRun(
  target,
  fixture,
  runId,
  expectedStatus,
  timeoutMs = 8_000,
) {
  return waitForAsync(async () => {
    const response = await fetch(`${target.baseUrl}/api/agent-runs/${runId}`, {
      headers: chatHeaders(target, fixture),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body.status === expectedStatus ? body : null;
  }, timeoutMs);
}

function compactProbeWave(wave, probes) {
  return {
    wave,
    probes: probes.length,
    passedProbes: probes.filter((probe) => probe.passed).length,
    activeWorkerCounts: probes.map((probe) => probe.activeWorkerCount),
    workerExitMs: stats(
      probes.map((probe) => probe.workerExitMs).filter(Number.isFinite),
    ),
    failures: probes.filter((probe) => !probe.passed).slice(0, 10),
    samples: probes,
  };
}

function summarizeProbeWaves(waves) {
  const samples = waves.flatMap((wave) => wave.samples);
  const totalProbes = samples.length;
  const passedProbes = samples.filter((probe) => probe.passed).length;
  return {
    mode: "parallel-durable-dag",
    waves,
    totalProbes,
    passedProbes,
    allPassed: totalProbes > 0 && passedProbes === totalProbes,
    activeWorkerCount: stats(
      samples.map((probe) => probe.activeWorkerCount).filter(Number.isFinite),
    ),
    workerExitMs: stats(
      samples.map((probe) => probe.workerExitMs).filter(Number.isFinite),
    ),
  };
}
