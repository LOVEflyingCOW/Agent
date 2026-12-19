export const START_MODES = ["all", "local", "distributed"];

export const USAGE = `Usage: start-tandem.cmd [options]

Starts Tandem using only runtimes, packages, models, and images already on this machine.
It never installs packages, pulls models or images, or builds containers.

Options:
  --mode=all|local|distributed   Select what to start (default: all)
  --mode=check                   Run preflight only without starting anything
  --check                        Run preflight only for the selected mode
  --help, -h                     Show this help

Modes:
  all          Native API + Vite workspace and the Docker Compose stack
  local        Native API + Vite workspace
  distributed  Docker Compose stack only

Examples:
  start-tandem.cmd
  start-tandem.cmd --mode=local
  start-tandem.cmd --mode=distributed --check
`;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

export function parseStartArgs(argv) {
  let mode = "all";
  let checkOnly = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }

    if (argument === "--check") {
      checkOnly = true;
      continue;
    }

    if (argument === "--mode") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new UsageError("--mode requires a value.");
      }
      index += 1;
      ({ mode, checkOnly } = applyMode(value, checkOnly));
      continue;
    }

    if (argument.startsWith("--mode=")) {
      ({ mode, checkOnly } = applyMode(
        argument.slice("--mode=".length),
        checkOnly,
      ));
      continue;
    }

    throw new UsageError(`Unknown option: ${argument}`);
  }

  return { mode, checkOnly, help };
}

function applyMode(value, currentCheckOnly) {
  if (value === "check") {
    return { mode: "all", checkOnly: true };
  }

  if (!START_MODES.includes(value)) {
    throw new UsageError(
      `Unknown mode "${value}". Expected all, local, distributed, or check.`,
    );
  }

  return { mode: value, checkOnly: currentCheckOnly };
}
