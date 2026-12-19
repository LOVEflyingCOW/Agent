import {
  parseArguments,
  parseIntegerList,
  positiveInteger,
} from "../lib/stress-tools.mjs";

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

export function resolveDagProfile(argv, env = process.env) {
  const cli = parseArguments(argv);
  const profileName = String(
    cli.profile || env.DAG_CAPACITY_PROFILE || "quick",
  ).toLowerCase();
  if (!profiles[profileName]) {
    throw new Error(
      `Unknown profile "${profileName}". Use quick, scale, or extreme.`,
    );
  }
  const profile = { ...profiles[profileName] };
  if (cli.levels) {
    profile.levels = parseIntegerList(cli.levels, {
      minimum: 1,
      maximum: 128,
    });
  }
  overrideNumber(profile, cli, "entry-interval-ms", "entryIntervalMs");
  overrideNumber(profile, cli, "role-delay-ms", "roleDelayMs");
  overrideNumber(profile, cli, "token-count", "tokenCount");
  overrideNumber(profile, cli, "token-interval-ms", "tokenIntervalMs");
  if (cli["no-stop-on-degradation"] === true) {
    profile.stopOnDegradation = false;
  }
  return { profileName, profile };
}

function overrideNumber(profile, cli, option, key) {
  if (!cli[option]) return;
  profile[key] = positiveInteger(cli[option], profile[key]);
}
