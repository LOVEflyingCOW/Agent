import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import {
  aggregateProcessSamples,
  assessResourcePressure,
  classifyStressRunStatus,
  round,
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
const outputDirectory = path.join(projectRoot, "tmp", "sse-capacity");
const outputPath = path.join(projectRoot, "tmp", "sse-capacity-result.json");
const cli = parseArguments(process.argv.slice(2));
const profileName = String(
  cli.profile || process.env.SSE_CAPACITY_PROFILE || "quick",
).toLowerCase();

const profiles = {
  quick: {
    workloadMode: "team",
    levels: [16, 32, 64],
    warmupStreams: 1,
    tokenCount: 48,
    tokenIntervalMs: 20,
    entryIntervalMs: 2,
    cooldownMs: 1_000,
    healthIntervalMs: 100,
    requestTimeoutMs: 45_000,
    maxFirstTokenP99Ms: 20_000,
    maxTokenIntervalP99Ms: 150,
    maxEventIntervalP99Ms: 250,
    maxHealthP99Ms: 1_000,
    maxAggregateRssMiB: 5_000,
    maxProcessCount: 256,
    maxHandles: 50_000,
    minAvailableMemoryMiB: 512,
    cancellationWaves: 2,
    cancellationsPerWave: 2,
    abruptDisconnects: 2,
    cancellationSpecialistDelayMs: 800,
    slowReaderPauseMs: 1_500,
    slowReaderTokenCount: 4_096,
    slowReaderTokenIntervalMs: 10,
    slowReaderChunkBytes: 8_192,
    slowReaderPauseAfterTokens: 1,
    slowReaderMaxBufferedBytes: 16 * 1024,
    stopOnDegradation: true,
  },
  full: {
    workloadMode: "team",
    levels: [64, 128, 256, 512],
    warmupStreams: 2,
    tokenCount: 72,
    tokenIntervalMs: 20,
    entryIntervalMs: 2,
    cooldownMs: 2_000,
    healthIntervalMs: 100,
    requestTimeoutMs: 60_000,
    maxFirstTokenP99Ms: 20_000,
    maxTokenIntervalP99Ms: 200,
    maxEventIntervalP99Ms: 400,
    maxHealthP99Ms: 1_000,
    maxAggregateRssMiB: 8_000,
    maxProcessCount: 640,
    maxHandles: 200_000,
    minAvailableMemoryMiB: 512,
    cancellationWaves: 3,
    cancellationsPerWave: 3,
    abruptDisconnects: 3,
    cancellationSpecialistDelayMs: 1_200,
    slowReaderPauseMs: 2_500,
    slowReaderTokenCount: 8_192,
    slowReaderTokenIntervalMs: 10,
    slowReaderChunkBytes: 8_192,
    slowReaderPauseAfterTokens: 1,
    slowReaderMaxBufferedBytes: 16 * 1024,
    stopOnDegradation: true,
  },
  scale: {
    workloadMode: "team",
    levels: [128, 256, 512, 768, 1_024],
    warmupStreams: 2,
    tokenCount: 72,
    tokenIntervalMs: 20,
    entryIntervalMs: 1,
    cooldownMs: 2_000,
    healthIntervalMs: 100,
    requestTimeoutMs: 90_000,
    maxFirstTokenP99Ms: 30_000,
    maxTokenIntervalP99Ms: 250,
    maxEventIntervalP99Ms: 500,
    maxHealthP99Ms: 1_500,
    maxAggregateRssMiB: 9_000,
    maxProcessCount: 768,
    maxHandles: 300_000,
    minAvailableMemoryMiB: 512,
    cancellationWaves: 4,
    cancellationsPerWave: 4,
    abruptDisconnects: 4,
    cancellationSpecialistDelayMs: 1_500,
    slowReaderPauseMs: 3_000,
    slowReaderTokenCount: 16_384,
    slowReaderTokenIntervalMs: 10,
    slowReaderChunkBytes: 8_192,
    slowReaderPauseAfterTokens: 1,
    slowReaderMaxBufferedBytes: 16 * 1024,
    stopOnDegradation: true,
  },
  burn: {
    workloadMode: "team",
    levels: [32, 64, 128, 256],
    warmupStreams: 2,
    tokenCount: 96,
    tokenIntervalMs: 15,
    entryIntervalMs: 1,
    cooldownMs: 2_000,
    healthIntervalMs: 100,
    requestTimeoutMs: 90_000,
    maxFirstTokenP99Ms: 30_000,
    maxTokenIntervalP99Ms: 250,
    maxEventIntervalP99Ms: 500,
    maxHealthP99Ms: 1_500,
    maxAggregateRssMiB: 8_000,
    maxProcessCount: 640,
    maxHandles: 250_000,
    minAvailableMemoryMiB: 512,
    cancellationWaves: 3,
    cancellationsPerWave: 3,
    abruptDisconnects: 3,
    cancellationSpecialistDelayMs: 1_200,
    slowReaderPauseMs: 2_500,
    slowReaderTokenCount: 8_192,
    slowReaderTokenIntervalMs: 10,
    slowReaderChunkBytes: 8_192,
    slowReaderPauseAfterTokens: 1,
    slowReaderMaxBufferedBytes: 16 * 1024,
    stopOnDegradation: true,
  },
  fanout: {
    workloadMode: "team",
    levels: [32, 64, 96, 128, 192],
    warmupStreams: 2,
    tokenCount: 64,
    tokenIntervalMs: 20,
    entryIntervalMs: 1,
    cooldownMs: 2_000,
    healthIntervalMs: 100,
    requestTimeoutMs: 90_000,
    maxFirstTokenP99Ms: 30_000,
    maxTokenIntervalP99Ms: 250,
    maxEventIntervalP99Ms: 750,
    maxHealthP99Ms: 1_500,
    maxAggregateRssMiB: 9_000,
    maxProcessCount: 512,
    maxHandles: 300_000,
    minAvailableMemoryMiB: 768,
    cancellationWaves: 3,
    cancellationsPerWave: 3,
    abruptDisconnects: 3,
    cancellationSpecialistDelayMs: 1_200,
    slowReaderPauseMs: 2_500,
    slowReaderTokenCount: 8_192,
    slowReaderTokenIntervalMs: 10,
    slowReaderChunkBytes: 8_192,
    slowReaderPauseAfterTokens: 1,
    slowReaderMaxBufferedBytes: 16 * 1024,
    stopOnDegradation: true,
  },
  frontier: {
    workloadMode: "solo",
    levels: [256, 512, 1_024, 1_536, 2_048, 3_072, 4_096],
    warmupStreams: 2,
    tokenCount: 64,
    tokenIntervalMs: 20,
    entryIntervalMs: 0,
    cooldownMs: 2_000,
    healthIntervalMs: 100,
    requestTimeoutMs: 120_000,
    maxFirstTokenP99Ms: 30_000,
    maxTokenIntervalP99Ms: 500,
    maxEventIntervalP99Ms: 1_000,
    maxHealthP99Ms: 2_000,
    maxAggregateRssMiB: 9_000,
    maxProcessCount: 128,
    maxHandles: 400_000,
    minAvailableMemoryMiB: 512,
    cancellationWaves: 4,
    cancellationsPerWave: 4,
    abruptDisconnects: 4,
    cancellationSpecialistDelayMs: 1_500,
    slowReaderPauseMs: 3_000,
    slowReaderTokenCount: 16_384,
    slowReaderTokenIntervalMs: 10,
    slowReaderChunkBytes: 8_192,
    slowReaderPauseAfterTokens: 1,
    slowReaderMaxBufferedBytes: 16 * 1024,
    streamOnlyResponseDelayMs: 200,
    stopOnDegradation: true,
  },
};

if (!profiles[profileName]) {
  throw new Error(
    `Unknown profile "${profileName}". Use quick, full, scale, burn, fanout, or frontier.`,
  );
}

if (cli.mode) {
  const requestedMode = String(cli.mode).toLowerCase();
  if (!["solo", "team"].includes(requestedMode)) {
    throw new Error(`Unknown workload mode "${cli.mode}". Use solo or team.`);
  }
  profiles[profileName].workloadMode = requestedMode;
}
if (cli.levels) {
  profiles[profileName].levels = String(cli.levels)
    .split(",")
    .map((value) => positiveInteger(value, 0))
    .filter(Boolean);
}
if (cli.tokens) {
  profiles[profileName].tokenCount = positiveInteger(
    cli.tokens,
    profiles[profileName].tokenCount,
  );
}
if (cli["token-interval-ms"]) {
  profiles[profileName].tokenIntervalMs = positiveInteger(
    cli["token-interval-ms"],
    profiles[profileName].tokenIntervalMs,
  );
}
if (cli["entry-interval-ms"]) {
  profiles[profileName].entryIntervalMs = positiveInteger(
    cli["entry-interval-ms"],
    profiles[profileName].entryIntervalMs,
  );
}
if (cli["cooldown-ms"]) {
  profiles[profileName].cooldownMs = positiveInteger(
    cli["cooldown-ms"],
    profiles[profileName].cooldownMs,
  );
}
if (cli["cancel-waves"]) {
  profiles[profileName].cancellationWaves = positiveInteger(
    cli["cancel-waves"],
    profiles[profileName].cancellationWaves,
  );
}
if (cli["cancel-per-wave"]) {
  profiles[profileName].cancellationsPerWave = positiveInteger(
    cli["cancel-per-wave"],
    profiles[profileName].cancellationsPerWave,
  );
}
if (cli["disconnect-probes"]) {
  profiles[profileName].abruptDisconnects = positiveInteger(
    cli["disconnect-probes"],
    profiles[profileName].abruptDisconnects,
  );
}
if (cli["no-stop-on-degradation"] === true) {
  profiles[profileName].stopOnDegradation = false;
}
if (cli["slow-reader-token-interval-ms"]) {
  profiles[profileName].slowReaderTokenIntervalMs = positiveInteger(
    cli["slow-reader-token-interval-ms"],
    profiles[profileName].slowReaderTokenIntervalMs,
  );
}
if (cli["slow-reader-pause-after-tokens"]) {
  profiles[profileName].slowReaderPauseAfterTokens = positiveInteger(
    cli["slow-reader-pause-after-tokens"],
    profiles[profileName].slowReaderPauseAfterTokens,
  );
}
if (cli["slow-reader-token-count"]) {
  profiles[profileName].slowReaderTokenCount = positiveInteger(
    cli["slow-reader-token-count"],
    profiles[profileName].slowReaderTokenCount,
  );
}
if (cli["slow-reader-chunk-bytes"]) {
  profiles[profileName].slowReaderChunkBytes = positiveInteger(
    cli["slow-reader-chunk-bytes"],
    profiles[profileName].slowReaderChunkBytes,
  );
}
if (cli["slow-reader-pause-ms"]) {
  profiles[profileName].slowReaderPauseMs = positiveInteger(
    cli["slow-reader-pause-ms"],
    profiles[profileName].slowReaderPauseMs,
  );
}

const profile = profiles[profileName];
profile.listenBacklog = positiveInteger(cli["listen-backlog"], 8192);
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
  report.status = classifyStressRunStatus(report);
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
  writeReport(report);
}

console.log(`SSE_CAPACITY_OK ${outputPath}`);
if (report.status !== "passed") {
  console.error(`SSE_CAPACITY_STATUS ${report.status}`);
  process.exitCode = 1;
}

async function startMockProvider(configuration) {
  const state = {
    requests: 0,
    streamingRequests: 0,
    streamEvents: 0,
    firstChunkDurations: [],
    roleCounts: {},
  };
  const server = http.createServer((req, res) => {
    void handleMockRequest(req, res, configuration, state);
  });
  server.keepAliveTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.listen(
    0,
    "127.0.0.1",
    configuration.listenBacklog || 8192,
  );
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
  const startedAt = performance.now();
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
  state.roleCounts[role] = (state.roleCounts[role] || 0) + 1;
  const benchmarkText = requestText(body);
  const cancellationBenchmark = benchmarkText.includes(
    "TANDEM_BENCHMARK_CANCELLATION",
  );
  const slowReaderBenchmark = benchmarkText.includes(
    "TANDEM_BENCHMARK_SLOW_READER",
  );
  const streamOnlyBenchmark = benchmarkText.includes(
    "TANDEM_BENCHMARK_STREAM_ONLY",
  );

  if (
    body.stream === true &&
    (role === "synthesizer" || streamOnlyBenchmark)
  ) {
    state.streamingRequests += 1;
    streamSynthesizerResponse(
      res,
      slowReaderBenchmark
        ? {
            ...configuration,
            tokenCount: configuration.slowReaderTokenCount,
            tokenIntervalMs: configuration.slowReaderTokenIntervalMs,
            tokenPaddingBytes: configuration.slowReaderChunkBytes,
          }
        : configuration,
      state,
      startedAt,
    );
    return;
  }

  if (streamOnlyBenchmark) {
    await delay(configuration.streamOnlyResponseDelayMs || 0);
  }
  const content = streamOnlyBenchmark
    ? streamOnlyContent(configuration.tokenCount)
    : roleContent(role);
  if (cancellationBenchmark) {
    await delay(configuration.cancellationSpecialistDelayMs);
  }
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: `mock-${state.requests}`,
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
}

function streamSynthesizerResponse(res, configuration, state, startedAt) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  const padding = "x".repeat(configuration.tokenPaddingBytes || 0);
  const tokenText = (index) =>
    `synthesizer-${String(index).padStart(3, "0")} ${padding}`;
  let index = 0;
  let timer = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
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
    if (closed || res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    if (index === 0) {
      state.firstChunkDurations.push(performance.now() - startedAt);
    }
    if (index >= configuration.tokenCount) {
      finish();
      return;
    }
    const text = tokenText(index);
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
  const label = role === "unknown" ? "specialist" : role;
  return `${label} completed its scoped benchmark handoff. `.repeat(4).trim();
}

function streamOnlyContent(tokenCount) {
  const chunkSize = 18;
  return "s".repeat(Math.max(chunkSize, tokenCount * chunkSize));
}

async function startTandem(providerBaseUrl, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-sse-capacity-"));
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
      TANDEM_MODEL_PROVIDER: "compatible",
      TANDEM_MODEL: options.model || "sse-capacity-model",
      TANDEM_MODEL_BASE_URL: providerBaseUrl,
      TANDEM_DATA_DIR: dataDirectory,
      TANDEM_RATE_LIMIT_DISABLED: "1",
      TANDEM_LISTEN_BACKLOG: String(options.listenBacklog || 8192),
      TANDEM_LOG_REQUESTS: "0",
      TANDEM_HOUSEKEEPING_INTERVAL_MS: "86400000",
      TANDEM_SHUTDOWN_TIMEOUT_MS: "5000",
      TANDEM_MODEL_TIMEOUT_MS: "30000",
      TANDEM_SPECIALIST_TIMEOUT_MS: "60000",
      TANDEM_WORKER_READY_TIMEOUT_MS: "10000",
      TANDEM_MAX_MODEL_ROUNDS: "3",
      TANDEM_MAX_TOOL_CALLS: "4",
      ...(options.maxBufferedBytes
        ? {
            TANDEM_SSE_MAX_BUFFERED_BYTES: String(options.maxBufferedBytes),
          }
        : {}),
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
        return {
          root,
          dataDirectory,
          baseUrl,
          port,
          child,
          logs,
        };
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
  const email = `sse-${Date.now()}-${process.pid}@example.test`;
  const registration = await fetch(`${target.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      displayName: "SSE Capacity Owner",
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

  const workspaceId = `sse-${randomHex(24)}`;
  const workspaceResponse = await fetch(`${target.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      Cookie: `tandem_session=${session}`,
      "x-csrf-token": csrf,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: workspaceId,
      name: "SSE Capacity Workspace",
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
  };
}

function chatHeaders(target, bootstrap) {
  return {
    Cookie: bootstrap.cookie,
    "x-csrf-token": bootstrap.csrf,
    "x-workspace-id": bootstrap.workspaceId,
    "Content-Type": "application/json",
  };
}

function chatPayload(conversationId, extra = {}) {
  return {
    conversationId,
    message:
      extra.message ||
      "Run the process-isolated specialist chain and stream the answer.",
    attachments: [],
    history: [],
    knowledge: [],
    options: {
      agentMode: "team",
      contextMode: "workspace",
      ...(extra.options || {}),
    },
    settings: {
      memory: false,
      citations: false,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

function workloadChatPayload(configuration, conversationId) {
  if (configuration.workloadMode === "solo") {
    return chatPayload(conversationId, {
      message:
        "TANDEM_BENCHMARK_STREAM_ONLY maintain one long-lived token stream without specialist processes.",
      options: {
        agentMode: "solo",
        contextMode: "none",
      },
    });
  }
  return chatPayload(conversationId);
}

async function consumeTeamStream(
  target,
  bootstrap,
  configuration,
  {
    conversationId,
    signal,
    onEvent,
    payload,
  } = {},
) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("SSE request deadline exceeded.")),
    configuration.requestTimeoutMs,
  );
  timeout.unref?.();
  const combinedSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const startedAt = performance.now();
  const result = {
    ok: false,
    startedAt,
    firstEventMs: null,
    firstTokenMs: null,
    endMs: null,
    httpStatus: null,
    contentType: null,
    eventTimes: [],
    tokenTimes: [],
    eventCounts: {},
    agentEvents: [],
    runId: null,
    synthesizerPid: null,
    workerPids: [],
    finalStatus: null,
    error: null,
  };

  try {
    const response = await fetch(`${target.baseUrl}/api/chat`, {
      method: "POST",
      headers: chatHeaders(target, bootstrap),
      body: JSON.stringify(
        payload ||
          chatPayload(conversationId || `sse-${Date.now()}-${Math.random()}`),
      ),
      signal: combinedSignal,
    });
    result.httpStatus = response.status;
    result.contentType = response.headers.get("content-type");
    if (!response.ok) {
      const errorBody = (await response.text()).slice(0, 4_000);
      result.errorBody = errorBody;
      throw new Error(
        `Chat returned ${response.status}: ${errorBody}`,
      );
    }
    if (!response.body?.getReader) {
      throw new Error("Chat response did not expose a streaming body.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let firstEventAt = null;
    let done = false;
    while (!done) {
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
          if (firstEventAt === null) firstEventAt = now;
          result.eventTimes.push(now);
          result.eventCounts[event.event] =
            (result.eventCounts[event.event] || 0) + 1;
          if (event.event === "meta" && event.data?.runId) {
            result.runId = event.data.runId;
          }
          if (event.event === "token") {
            result.tokenTimes.push(now);
            if (result.firstTokenMs === null) {
              result.firstTokenMs = now - startedAt;
            }
          }
          if (event.event === "agent" && result.agentEvents.length < 80) {
            result.agentEvents.push({
              role: event.data?.role || null,
              status: event.data?.status || null,
              pid: Number.isInteger(event.data?.pid) ? event.data.pid : null,
              taskKey: event.data?.taskKey || event.data?.id || null,
            });
          }
          if (
            event.event === "agent" &&
            Number.isInteger(event.data.pid)
          ) {
            if (!result.workerPids.includes(event.data.pid)) {
              result.workerPids.push(event.data.pid);
            }
            if (event.data.role === "synthesizer") {
              result.synthesizerPid = event.data.pid;
            }
          }
          if (event.event === "done") {
            result.finalStatus = event.data?.status || null;
            done = true;
          }
          if (event.event === "error") {
            result.error = String(
              event.data?.message || event.data?.error || "Streaming error event.",
            );
          }
          result.lastEvent = {
            event: event.event,
            data: event.data,
            atMs: round(now - startedAt, 1),
          };
          await onEvent?.(event, result);
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim()) {
      const event = parseSseBlock(buffer);
      if (event) {
        const now = performance.now();
        result.eventTimes.push(now);
        result.eventCounts[event.event] =
          (result.eventCounts[event.event] || 0) + 1;
          result.lastEvent = {
            event: event.event,
            data: event.data,
            atMs: round(now - startedAt, 1),
          };
        if (event.event === "meta" && event.data?.runId) {
          result.runId = event.data.runId;
        }
        if (event.event === "token") {
          result.tokenTimes.push(now);
          if (result.firstTokenMs === null) {
            result.firstTokenMs = now - startedAt;
          }
        }
        if (
          event.event === "agent" &&
          Number.isInteger(event.data?.pid) &&
          !result.workerPids.includes(event.data.pid)
        ) {
          result.workerPids.push(event.data.pid);
        }
      }
    }
    reader.releaseLock();
    result.endMs = performance.now() - startedAt;
    result.firstEventMs =
      firstEventAt === null ? null : firstEventAt - startedAt;
    if (!done && !result.error) {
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
  try {
    return { event, data: JSON.parse(rawData) };
  } catch (error) {
    throw new Error(`Malformed benchmark SSE JSON for ${event}.`, {
      cause: error,
    });
  }
}

function startRawSseStream(target, bootstrap, payload, options = {}) {
  const body = JSON.stringify(payload);
  const targetUrl = new URL(target.baseUrl);
  const startedAt = performance.now();
  const state = {
    startedAt,
    promise: null,
    statusCode: null,
    contentType: null,
    runId: null,
    synthesizerPid: null,
    workerPids: new Set(),
    roles: new Set(),
    eventCounts: {},
    firstEventMs: null,
    firstTokenMs: null,
    pausedAt: null,
    resumedAt: null,
    closeObservedAt: null,
    endMs: null,
    lastEvent: null,
    error: null,
    aborted: false,
    settled: false,
    paused: false,
    pause: null,
    resume: null,
    abort: null,
  };
  let request = null;
  let response = null;
  let buffer = "";
  let resolvePromise = () => {};
  let finish = () => {};
  let timer = null;

  const pause = () => {
    if (state.paused || !response) return false;
    state.paused = true;
    state.pausedAt = performance.now();
    response.pause();
    response.socket?.pause();
    return true;
  };

  const resume = () => {
    if (!state.paused || !response) return false;
    state.paused = false;
    state.resumedAt = performance.now();
    response.socket?.resume();
    response.resume();
    setImmediate(processBuffer);
    return true;
  };

  const deliver = (block) => {
    const event = parseSseBlock(block);
    if (!event) return;
    const now = performance.now();
    state.eventCounts[event.event] = (state.eventCounts[event.event] || 0) + 1;
    state.lastEvent = {
      event: event.event,
      data: event.data,
      atMs: round(now - startedAt, 1),
    };
    if (state.firstEventMs === null) {
      state.firstEventMs = now - startedAt;
    }
    if (event.event === "meta" && event.data?.runId) {
      state.runId = event.data.runId;
    }
    if (event.event === "token" && state.firstTokenMs === null) {
      state.firstTokenMs = now - startedAt;
    }
    if (event.event === "agent") {
      if (Number.isInteger(event.data?.pid)) {
        state.workerPids.add(event.data.pid);
        if (event.data.role === "synthesizer") {
          state.synthesizerPid = event.data.pid;
        }
        state.roles.add(String(event.data.role || "unknown"));
      }
    }
    options.onEvent?.(event, state);
    if (event.event === "token") {
      const pauseAfterTokens = options.pauseAfterTokenCount || 0;
      if (pauseAfterTokens > 0 && state.eventCounts.token >= pauseAfterTokens) {
        pause();
      }
    }
  };

  const processBuffer = () => {
    buffer = buffer.replaceAll("\r\n", "\n");
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      deliver(block);
      if (state.paused) return;
      boundary = buffer.indexOf("\n\n");
    }
  };

  const settle = (error = null) => {
    if (state.settled) return;
    state.settled = true;
    state.endMs = performance.now() - startedAt;
    if (error) state.error = String(error?.message || error);
    if (buffer.trim()) {
      try {
        deliver(buffer);
      } catch (parseError) {
        state.error = String(parseError?.message || parseError);
      }
      buffer = "";
    }
    if (timer) clearTimeout(timer);
    resolvePromise(state);
  };
  finish = settle;

  state.pause = pause;
  state.resume = resume;
  state.abort = (reason = "Raw SSE probe aborted.") => {
    state.aborted = true;
    if (response && !response.destroyed) response.destroy(new Error(reason));
    request?.destroy(new Error(reason));
  };
  state.promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  request = http.request(
    {
      hostname: targetUrl.hostname,
      port: targetUrl.port,
      path: "/api/chat",
      method: "POST",
      agent: false,
      headers: {
        ...chatHeaders(target, bootstrap),
        "Content-Length": Buffer.byteLength(body),
      },
    },
    (incoming) => {
      response = incoming;
      state.statusCode = incoming.statusCode || null;
      state.contentType = incoming.headers["content-type"] || null;
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => {
        buffer += chunk;
        try {
          processBuffer();
        } catch (error) {
          state.error = String(error?.message || error);
          state.abort("Malformed SSE response.");
        }
      });
      incoming.on("end", () => settle());
      incoming.on("close", () => {
        if (state.closeObservedAt === null) {
          state.closeObservedAt = performance.now() - startedAt;
        }
        settle();
      });
      incoming.on("aborted", () => {
        state.aborted = true;
        settle(new Error("The raw SSE response was aborted by the server."));
      });
      incoming.on("error", (error) => {
        state.aborted = true;
        settle(error);
      });
    },
  );
  timer = setTimeout(
    () => state.abort("The raw SSE request deadline exceeded."),
    options.timeoutMs || 90_000,
  );
  timer.unref?.();
  request.on("error", settle);
  request.end(body);
  return state;
}

async function runLevel({
  tandem: target,
  bootstrap: fixture,
  provider,
  profile,
  concurrency,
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
  if (level.failed > 0) {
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

function detectDegradation(level, previous, profile) {
  const reasons = [];
  if (level.failed > 0) {
    reasons.push(`${level.failed} stream(s) failed`);
  }
  if (level.firstTokenMs.p99 > profile.maxFirstTokenP99Ms) {
    reasons.push(
      `first-token p99 ${level.firstTokenMs.p99}ms exceeded ${profile.maxFirstTokenP99Ms}ms`,
    );
  }
  if (level.tokenIntervalMs.p99 > profile.maxTokenIntervalP99Ms) {
    reasons.push(
      `token-interval p99 ${level.tokenIntervalMs.p99}ms exceeded ${profile.maxTokenIntervalP99Ms}ms`,
    );
  }
  if (level.allEventIntervalMs.p99 > profile.maxEventIntervalP99Ms) {
    reasons.push(
      `all-event interval p99 ${level.allEventIntervalMs.p99}ms exceeded ${profile.maxEventIntervalP99Ms}ms`,
    );
  }
  if (level.healthMs.p99 > profile.maxHealthP99Ms) {
    reasons.push(
      `health p99 ${level.healthMs.p99}ms exceeded ${profile.maxHealthP99Ms}ms`,
    );
  }
  if (level.healthMs.errors > 0) {
    reasons.push(`${level.healthMs.errors} health probes failed`);
  }
  const eventLoopLimit =
    profile.maxHarnessEventLoopDelayP99Ms || profile.maxHealthP99Ms;
  if (level.harness.eventLoopDelayMs.p99 > eventLoopLimit) {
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
  if (previous) {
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

async function runCancellationWaves({ tandem: target, bootstrap: fixture, profile }) {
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
      () =>
        Boolean(probeState.runId && probeState.workerPids.size >= 2),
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

async function runAbruptDisconnectWaves({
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
      () =>
        Boolean(probeState.runId && probeState.workerPids.size >= 2),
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

async function runSlowReaderProbe({ profile, provider }) {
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
            rawStream.eventCounts.token >=
              profile.slowReaderPauseAfterTokens &&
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
        rawStream.firstEventMs === null ? null : round(rawStream.firstEventMs, 1),
      firstTokenMs:
        rawStream.firstTokenMs === null ? null : round(rawStream.firstTokenMs, 1),
      workerExitMs: workerExitMs === null ? null : round(workerExitMs, 1),
      streamEnded: rawStream.settled,
      streamEndMs:
        rawStream.endMs === null ? null : round(rawStream.endMs, 1),
      streamError: rawStream.error,
      serverAbortedStream,
      settledAfterResume,
      socketAbortedByProbe:
        !settledAfterResume && rawStream.aborted,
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

function benchmarkDagPayload(conversationId, message) {
  return chatPayload(conversationId, {
    message,
    options: {
      taskGraph: {
        key: "capacity-cancel-dag",
        name: "Parallel specialist cancellation benchmark",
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
  });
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

function compactStreamDiagnostics(result) {
  if (!result) return null;
  return {
    httpStatus: result.httpStatus,
    contentType: result.contentType,
    firstEventMs: result.firstEventMs,
    firstTokenMs: result.firstTokenMs,
    endMs: result.endMs,
    eventCounts: result.eventCounts,
    runId: result.runId,
    synthesizerPid: result.synthesizerPid,
    workerPids: result.workerPids.slice(0, 20),
    agentEvents: result.agentEvents.slice(0, 20),
    finalStatus: result.finalStatus,
    error: result.error || result.errorBody || null,
    lastEvent: result.lastEvent || null,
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

async function waitForPidsGone(pids, timeoutMs, startedAt) {
  return waitFor(
    () => pids.every((pid) => !processIsAlive(pid)),
    timeoutMs,
    startedAt,
  );
}

async function waitFor(predicate, timeoutMs, startedAt = performance.now()) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return performance.now() - startedAt;
    await delay(25);
  }
  return null;
}

async function waitForAsync(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(50);
  }
  throw new Error("Timed out while waiting for persistence.");
}

async function verifyHealth(baseUrl) {
  const response = await fetch(`${baseUrl}/api/health/ready`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw new Error(`Final readiness check failed with ${response.status}.`);
  }
  await response.arrayBuffer();
}

async function stopTandem(target) {
  if (!target) return true;
  if (target.child.exitCode === null) {
    target.child.kill("SIGTERM");
    await Promise.race([once(target.child, "exit"), delay(6_000)]);
  }
  if (target.child.exitCode === null) {
    spawnSync(
      "taskkill",
      ["/PID", String(target.child.pid), "/T", "/F"],
      { windowsHide: true, timeout: 10_000 },
    );
    await Promise.race([once(target.child, "exit"), delay(2_000)]);
  }
  await delay(250);
  try {
    rmSync(target.root, { recursive: true, force: true, maxRetries: 5 });
    return true;
  } catch (error) {
    console.error("Failed to remove SSE capacity fixture.", error);
    return false;
  }
}

async function stopMockProvider(target) {
  if (!target) return true;
  target.server.closeAllConnections?.();
  target.server.close();
  await Promise.race([once(target.server, "close"), delay(3_000)]);
  return true;
}

function summarize(current) {
  const levels = current.levels;
  const highest = levels[levels.length - 1] || null;
  const firstDegraded = levels.find((level) => level.degradation?.degraded);
  return {
    workloadMode: current.configuration.workloadMode,
    levelsRun: levels.length,
    highestConcurrency: highest?.concurrency || 0,
    highestCompleted: highest?.completed || 0,
    highestFirstTokenP99Ms: highest?.firstTokenMs?.p99 || 0,
    highestTokenIntervalP99Ms: highest?.tokenIntervalMs?.p99 || 0,
    highestAllEventIntervalP99Ms: highest?.allEventIntervalMs?.p99 || 0,
    highestHealthP99Ms: highest?.healthMs?.p99 || 0,
    highestAggregateEventRate: highest?.aggregateEventRate || 0,
    highestHarnessEventLoopDelayP99Ms:
      highest?.harness?.eventLoopDelayMs?.p99 ?? null,
    highestHarnessEventLoopUtilization:
      highest?.harness?.eventLoopUtilization?.utilization ?? null,
    degradedLevelCount: levels.filter(
      (level) => level.degradation?.degraded === true,
    ).length,
    firstDegradedConcurrency: firstDegraded?.concurrency || null,
    firstDegradedReasons: firstDegraded?.degradation?.reasons || [],
    cancellationProbes: current.cancellationWaves?.totalProbes || 0,
    cancellationPassedProbes:
      current.cancellationWaves?.passedProbes || 0,
    cancellationWorkerExitP99Ms:
      current.cancellationWaves?.workerExitMs?.p99 ?? null,
    disconnectProbes: current.abruptDisconnect?.totalProbes || 0,
    disconnectPassedProbes: current.abruptDisconnect?.passedProbes || 0,
    disconnectWorkerExitP99Ms:
      current.abruptDisconnect?.workerExitMs?.p99 ?? null,
    slowReaderPassed: current.slowReader?.passed === true,
    note:
      "This is a concurrent long-lived SSE capacity run, not a QPS benchmark.",
  };
}

function stats(values) {
  const clean = values.filter((value) => Number.isFinite(value));
  if (!clean.length) {
    return { samples: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  clean.sort((left, right) => left - right);
  return {
    samples: clean.length,
    p50: round(percentile(clean, 0.5), 1),
    p95: round(percentile(clean, 0.95), 1),
    p99: round(percentile(clean, 0.99), 1),
    max: round(clean[clean.length - 1], 1),
    mean: round(
      clean.reduce((sum, value) => sum + value, 0) / clean.length,
      1,
    ),
  };
}

function intervals(values) {
  const result = [];
  for (let index = 1; index < values.length; index += 1) {
    result.push(values[index] - values[index - 1]);
  }
  return result;
}

function percentile(sorted, target) {
  if (!sorted.length) return 0;
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * target))
  ];
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function workspaceState() {
  return {
    schemaVersion: 1,
    conversations: [
      {
        id: "conversation-benchmark",
        title: "SSE capacity fixture",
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
    projects: [{ id: "project-benchmark", name: "SSE capacity fixture" }],
    library: [],
    settings: {
      memory: false,
      citations: false,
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

function environmentSnapshot() {
  return {
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model || "unknown",
    logicalCpuCount: os.cpus().length,
    totalMemoryGiB: round(os.totalmem() / 1024 ** 3, 1),
    transport: "loopback 127.0.0.1, HTTP/1.1",
  };
}

function writeReport(value) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const output = JSON.stringify(value, null, 2);
  writeFileSync(outputPath, `${output}\n`, "utf8");
}

function parseArguments(argv) {
  return Object.fromEntries(
    argv.map((argument) => {
      if (!argument.startsWith("--")) return [argument, true];
      const [key, ...rest] = argument.slice(2).split("=");
      return [key, rest.length ? rest.join("=") : true];
    }),
  );
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function numberOrNull(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function randomHex(bytes) {
  return randomBytes(bytes).toString("hex");
}

function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
