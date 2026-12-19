import {
  parseArguments,
  parseIntegerList,
  positiveInteger,
} from "../lib/stress-tools.mjs";

const profiles = {
  smoke: {
    description: "Fast fixture and load-harness verification.",
    textFiles: 512,
    repositoryMaxFiles: 1_000,
    repositoryMaxBytesMiB: 64,
    rates: [5, 10],
    warmupRate: 3,
    warmupSeconds: 2,
    durationSeconds: 4,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 200,
    maxHealthP99Ms: 1_500,
    maxRequestP99Ms: 3_000,
    minAvailableMemoryMiB: 512,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 100,
  },
  scale: {
    description: "Mixed repository workload on the full 4,096-file fixture.",
    textFiles: 4_096,
    repositoryMaxFiles: 5_000,
    repositoryMaxBytesMiB: 256,
    rates: [25, 50, 100, 200, 400],
    warmupRate: 10,
    warmupSeconds: 3,
    durationSeconds: 12,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 200,
    maxHealthP99Ms: 1_000,
    maxRequestP99Ms: 2_000,
    minAvailableMemoryMiB: 1_024,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 400,
  },
  soak: {
    description: "Repeated mixed-repository waves for memory and handle trends.",
    textFiles: 4_096,
    repositoryMaxFiles: 5_000,
    repositoryMaxBytesMiB: 256,
    rates: [50, 75, 100],
    warmupRate: 10,
    warmupSeconds: 3,
    durationSeconds: 30,
    waves: 3,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 200,
    maxHealthP99Ms: 1_000,
    maxRequestP99Ms: 2_000,
    minAvailableMemoryMiB: 1_024,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 400,
  },
  breaking: {
    description: "Escalating offered load until the first measured degradation.",
    textFiles: 4_096,
    repositoryMaxFiles: 5_000,
    repositoryMaxBytesMiB: 256,
    rates: [100, 200, 400, 800, 1_200, 1_600],
    warmupRate: 20,
    warmupSeconds: 3,
    durationSeconds: 15,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 150,
    maxHealthP99Ms: 1_000,
    maxRequestP99Ms: 2_000,
    minAvailableMemoryMiB: 1_024,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 400,
  },
  extreme: {
    description:
      "12,288-source-file repository with an 800 requests/second offered-load ceiling.",
    textFiles: 12_288,
    repositoryMaxFiles: 16_000,
    repositoryMaxBytesMiB: 768,
    rates: [10, 25, 50, 100, 200, 400, 800],
    warmupRate: 10,
    warmupSeconds: 3,
    durationSeconds: 12,
    mix: "tree:45,file:30,search:20,quota:5",
    healthIntervalMs: 150,
    maxHealthP99Ms: 1_000,
    maxRequestP99Ms: 2_000,
    minAvailableMemoryMiB: 1_024,
    maxProcessCount: 2_000,
    stopOnDegradation: true,
    contentionWriters: 800,
  },
};

export function resolveScaleProfile(values) {
  const cli = parseArguments(values);
  const profileName = String(
    cli.profile || process.env.SCALE_STRESS_PROFILE || "scale",
  ).toLowerCase();

  if (!profiles[profileName]) {
    throw new Error(
      `Unknown profile "${profileName}". Use smoke, scale, soak, breaking, or extreme.`,
    );
  }
  const profile = { ...profiles[profileName] };
  if (cli.rates) profile.rates = parseIntegerList(cli.rates, { minimum: 1 });
  if (cli["duration-seconds"]) {
    profile.durationSeconds = positiveInteger(
      cli["duration-seconds"],
      profile.durationSeconds,
    );
  }
  if (cli.files) {
    profile.textFiles = positiveInteger(cli.files, profile.textFiles);
  }
  if (cli["max-files"]) {
    profile.repositoryMaxFiles = positiveInteger(
      cli["max-files"],
      profile.repositoryMaxFiles,
    );
  }
  if (cli["max-bytes-mib"]) {
    profile.repositoryMaxBytesMiB = positiveInteger(
      cli["max-bytes-mib"],
      profile.repositoryMaxBytesMiB,
    );
  }
  if (cli.mix) profile.mix = String(cli.mix);
  if (cli.waves) profile.waves = positiveInteger(cli.waves, profile.waves || 1);
  if (cli["no-stop-on-degradation"] === true) profile.stopOnDegradation = false;

  return { profileName, profile };
}
