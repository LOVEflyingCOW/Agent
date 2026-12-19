import { parseArguments, positiveInteger } from "../lib/stress-tools.mjs";

const profiles = {
  quick: {
    durationSeconds: 4,
    warmupSeconds: 2,
    levels: [1, 10, 50, 100, 200, 400, 800],
    endpoints: ["live", "ready", "session", "workspace", "tree"],
    openLoop: false,
  },
  full: {
    durationSeconds: 8,
    warmupSeconds: 2,
    levels: [1, 10, 50, 100, 200, 400, 800, 1_200, 1_600, 2_400, 3_200],
    endpoints: ["live", "ready", "session", "workspace", "tree"],
    openLoop: true,
  },
  burn: {
    durationSeconds: 20,
    warmupSeconds: 3,
    levels: [100, 400, 800, 1_200, 1_600, 2_400, 3_200, 4_800, 6_400],
    endpoints: ["live", "ready", "workspace"],
    openLoop: true,
  },
};

export const endpoints = {
  live: {
    label: "GET /api/health/live",
    path: "/api/health/live",
    authenticated: false,
    workspace: false,
  },
  ready: {
    label: "GET /api/health/ready",
    path: "/api/health/ready",
    authenticated: false,
    workspace: false,
  },
  session: {
    label: "GET /api/auth/session",
    path: "/api/auth/session",
    authenticated: true,
    workspace: false,
  },
  workspace: {
    label: "GET /api/workspace",
    path: "/api/workspace",
    authenticated: true,
    workspace: true,
  },
  tree: {
    label: "GET /api/repository/tree",
    path: "/api/repository/tree",
    authenticated: true,
    workspace: true,
  },
};

export function resolveStressProfile(values) {
  const cli = parseArguments(values);
  const profileName = String(
    cli.profile || process.env.STRESS_PROFILE || "quick",
  ).toLowerCase();
  const profile = profiles[profileName];
  if (!profile) {
    throw new Error(
      `Unknown profile "${profileName}". Use quick, full, or burn.`,
    );
  }

  if (cli["duration-seconds"]) {
    profile.durationSeconds = positiveInteger(
      cli["duration-seconds"],
      profile.durationSeconds,
    );
  }
  if (cli.levels) {
    profile.levels = String(cli.levels)
      .split(",")
      .map((value) => positiveInteger(value, 0))
      .filter(Boolean);
  }
  if (cli.endpoints) {
    profile.endpoints = String(cli.endpoints)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  }
  if (cli["open-loop-rates"]) {
    profile.openLoop = true;
    profile.openLoopRates = String(cli["open-loop-rates"])
      .split(",")
      .map((value) => positiveInteger(value, 0))
      .filter(Boolean);
  }
  if (cli["open-loop-endpoint"]) {
    profile.openLoopEndpoint = String(cli["open-loop-endpoint"]).trim();
  }

  for (const endpointName of profile.endpoints) {
    if (!endpoints[endpointName]) {
      throw new Error(`Unknown endpoint "${endpointName}".`);
    }
  }

  return { profileName, profile };
}
