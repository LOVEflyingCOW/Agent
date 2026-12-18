import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const evidenceDirectory = path.join(projectRoot, "tmp", "capacity-evidence");
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const runs = [
  {
    name: "sse-scale",
    command: ["run", "bench:sse:scale"],
    resultPath: path.join(projectRoot, "tmp", "sse-capacity-result.json"),
  },
  {
    name: "dag-scale",
    command: ["run", "bench:dag:scale"],
    resultPath: path.join(projectRoot, "tmp", "dag-capacity-result.json"),
  },
  {
    name: "dag-extreme",
    command: ["run", "bench:dag:extreme"],
    resultPath: path.join(projectRoot, "tmp", "dag-capacity-result.json"),
  },
];

mkdirSync(evidenceDirectory, { recursive: true });
const summary = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  environment: {
    platform: process.platform,
    release: os.release(),
    architecture: process.arch,
    cpu: os.cpus().map((cpu) => ({
      model: cpu.model,
      speedMHz: cpu.speed,
    })),
    logicalCpus: os.cpus().length,
    totalMemoryMiB: round(os.totalmem() / 1024 / 1024, 1),
    freeMemoryMiBAtStart: round(os.freemem() / 1024 / 1024, 1),
    node: process.version,
  },
  runs: [],
  interpretation:
    "These are measured, host-specific envelopes. They are not service-level agreements or guarantees for other hardware, providers, proxies, or deployment topologies.",
};

for (const run of runs) {
  const startedAt = Date.now();
  const evidencePath = path.join(evidenceDirectory, `${run.name}.json`);
  rmSync(run.resultPath, { force: true });
  rmSync(evidencePath, { force: true });
  const execution = spawnSync(npmCommand, run.command, {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 30 * 60_000,
    windowsHide: true,
    shell: process.platform === "win32",
  });
  let copied = false;
  if (existsSync(run.resultPath)) {
    copyFileSync(run.resultPath, evidencePath);
    copied = true;
  }
  const result = copied ? readJson(evidencePath) : null;
  summary.runs.push({
    name: run.name,
    command: [npmCommand, ...run.command].join(" "),
    exitCode: execution.status,
    signal: execution.signal,
    durationMs: Date.now() - startedAt,
    evidencePath: copied ? path.relative(projectRoot, evidencePath) : null,
    resultStatus: result?.status || null,
    degradation: result?.degradation || null,
    stdoutTail: tail(execution.stdout),
    stderrTail: tail(execution.stderr),
  });
  if (execution.status !== 0) {
    summary.completedWithNonzeroResults = true;
  }
}

summary.completedAt = new Date().toISOString();
const summaryPath = path.join(evidenceDirectory, "summary.json");
writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
console.log(
  JSON.stringify(
    {
      summaryPath,
      runs: summary.runs.map((run) => ({
        name: run.name,
        exitCode: run.exitCode,
        resultStatus: run.resultStatus,
        evidencePath: run.evidencePath,
      })),
    },
    null,
    2,
  ),
);

if (summary.completedWithNonzeroResults) process.exitCode = 1;

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function tail(value) {
  const text = String(value || "").replace(/\r\n/g, "\n").trim();
  return text.length <= 6_000 ? text : text.slice(-6_000);
}

function round(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
