import { parseArguments } from "../lib/stress-tools.mjs";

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

export function resolveSseProfile(argv, env = process.env) {
  const cli = parseArguments(argv);
  const profileName = String(
    cli.profile || env.SSE_CAPACITY_PROFILE || "quick",
  ).toLowerCase();
  if (!profiles[profileName]) {
    throw new Error(
      `Unknown profile "${profileName}". Use quick, full, scale, burn, fanout, or frontier.`,
    );
  }

  const profile = profiles[profileName];
  applyOverrides(profile, cli);
  profile.listenBacklog = positiveInteger(cli["listen-backlog"], 8192);
  return { cli, profileName, profile };
}

function applyOverrides(profile, cli) {
  if (cli.mode) {
    const requestedMode = String(cli.mode).toLowerCase();
    if (!["solo", "team"].includes(requestedMode)) {
      throw new Error(
        `Unknown workload mode "${cli.mode}". Use solo or team.`,
      );
    }
    profile.workloadMode = requestedMode;
  }
  if (cli.levels) {
    profile.levels = String(cli.levels)
      .split(",")
      .map((value) => positiveInteger(value, 0))
      .filter(Boolean);
  }
  overrideNumber(profile, cli, "tokens", "tokenCount");
  overrideNumber(profile, cli, "token-interval-ms", "tokenIntervalMs");
  overrideNumber(profile, cli, "entry-interval-ms", "entryIntervalMs");
  overrideNumber(profile, cli, "cooldown-ms", "cooldownMs");
  overrideNumber(profile, cli, "cancel-waves", "cancellationWaves");
  overrideNumber(profile, cli, "cancel-per-wave", "cancellationsPerWave");
  overrideNumber(profile, cli, "disconnect-probes", "abruptDisconnects");
  if (cli["no-stop-on-degradation"] === true) {
    profile.stopOnDegradation = false;
  }
  overrideNumber(
    profile,
    cli,
    "slow-reader-token-interval-ms",
    "slowReaderTokenIntervalMs",
  );
  overrideNumber(
    profile,
    cli,
    "slow-reader-pause-after-tokens",
    "slowReaderPauseAfterTokens",
  );
  overrideNumber(
    profile,
    cli,
    "slow-reader-token-count",
    "slowReaderTokenCount",
  );
  overrideNumber(
    profile,
    cli,
    "slow-reader-chunk-bytes",
    "slowReaderChunkBytes",
  );
  overrideNumber(profile, cli, "slow-reader-pause-ms", "slowReaderPauseMs");
}

function overrideNumber(profile, cli, option, key) {
  if (!cli[option]) return;
  profile[key] = positiveInteger(cli[option], profile[key]);
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}
