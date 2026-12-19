import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");
const processSamplerScript = path.join(
  projectRoot,
  "scripts",
  "load",
  "process-sampler.ps1",
);

export function getSocketStates(pid) {
  const command = [
    `$connections = Get-NetTCPConnection -OwningProcess ${Number(pid)} -ErrorAction SilentlyContinue;`,
    "if (-not $connections) { '{}'; exit 0 };",
    "$connections | Group-Object State | ForEach-Object { [pscustomobject]@{ name = $_.Name; count = $_.Count } } | ConvertTo-Json -Compress",
  ].join(" ");
  const result = spawnSync("powershell", ["-NoProfile", "-Command", command], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return Object.fromEntries(rows.map((row) => [row.name, row.count]));
  } catch {
    return null;
  }
}

export function readProcesses(pids) {
  const ids = Array.from(
    new Set(pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)),
  );
  if (!ids.length) return {};
  const command = `Get-Process -Id ${ids.join(",")} -ErrorAction SilentlyContinue | Select-Object Id,CPU,WorkingSet64,HandleCount,ThreadCount | ConvertTo-Json -Compress`;
  const result = spawnSync("powershell", ["-NoProfile", "-Command", command], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (!result.stdout.trim()) return {};
  try {
    const parsed = JSON.parse(result.stdout);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return Object.fromEntries(
      rows.map((row) => [
        String(row.Id),
        normalizeProcessRow(
          {
            pid: row.Id,
            cpuSeconds: row.CPU,
            rssBytes: row.WorkingSet64,
            handles: row.HandleCount,
            threads: row.ThreadCount,
          },
          Date.now(),
        ),
      ]),
    );
  } catch {
    return {};
  }
}

export function startProcessSampler(pids) {
  const ids = Array.from(
    new Set(pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)),
  );
  const sampler = {
    child: null,
    samples: [],
    stderr: [],
    stdoutBuffer: "",
    closed: null,
    maxSamples: 4_096,
  };
  if (!ids.length) return sampler;

  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      processSamplerScript,
      "-ProcessIds",
      ids.join(","),
      "-IntervalMs",
      "250",
    ],
    {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  sampler.child = child;
  sampler.closed = once(child, "close").catch(() => [null, null]);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    sampler.stdoutBuffer += String(chunk);
    if (sampler.stdoutBuffer.length > 65_536) {
      sampler.stdoutBuffer = sampler.stdoutBuffer.slice(-32_768);
    }
    const lines = sampler.stdoutBuffer.split(/\r?\n/);
    sampler.stdoutBuffer = lines.pop() || "";
    for (const line of lines) ingestProcessSample(sampler, line);
  });
  child.stderr.on("data", (chunk) => appendBounded(sampler.stderr, chunk));
  return sampler;
}

export async function stopProcessSampler(sampler) {
  if (!sampler?.child) return [];
  if (sampler.child.exitCode === null) {
    sampler.child.kill();
    await Promise.race([sampler.closed, delay(2_000)]);
  }
  if (sampler.child.exitCode === null) {
    spawnSync("taskkill", ["/PID", String(sampler.child.pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 5_000,
    });
    await Promise.race([sampler.closed, delay(1_000)]);
  }
  if (sampler.stdoutBuffer.trim()) {
    ingestProcessSample(sampler, sampler.stdoutBuffer);
    sampler.stdoutBuffer = "";
  }
  return sampler.samples.slice();
}

export function firstProcessSamples(samples, ...pids) {
  return selectProcessSamples(samples, pids.flat(), "first");
}

export function lastProcessSamples(samples, ...pids) {
  return selectProcessSamples(samples, pids.flat(), "last");
}

export function processCpuPercent(before, after, elapsedSeconds, singleCore) {
  const delta =
    numberOrZero(after?.cpuSeconds) - numberOrZero(before?.cpuSeconds);
  const sampleElapsedSeconds =
    (numberOrZero(after?.sampledAt) - numberOrZero(before?.sampledAt)) / 1_000;
  const intervalSeconds =
    sampleElapsedSeconds > 0 ? sampleElapsedSeconds : elapsedSeconds;
  if (!Number.isFinite(delta) || delta < 0 || intervalSeconds <= 0) return 0;
  const percent = (delta / intervalSeconds) * 100;
  return singleCore ? percent : percent / os.cpus().length;
}

export function readSystemCpu() {
  return os.cpus().reduce(
    (totals, cpu) => {
      for (const [kind, value] of Object.entries(cpu.times)) {
        totals[kind] += value;
      }
      return totals;
    },
    { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
  );
}

export function systemCpuPercent(before, after) {
  const beforeTotal = Object.values(before).reduce(
    (sum, value) => sum + value,
    0,
  );
  const afterTotal = Object.values(after).reduce(
    (sum, value) => sum + value,
    0,
  );
  const total = afterTotal - beforeTotal;
  const idle = after.idle - before.idle;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, (1 - idle / total) * 100));
}

function ingestProcessSample(sampler, line) {
  if (!line.trim()) return;
  let sample;
  try {
    sample = JSON.parse(line);
  } catch {
    return;
  }
  if (!sample || !Array.isArray(sample.processes)) return;
  sampler.samples.push(sample);
  if (sampler.samples.length > sampler.maxSamples) {
    sampler.samples.splice(0, sampler.samples.length - sampler.maxSamples);
  }
}

function selectProcessSamples(samples, pids, direction) {
  const wanted = new Set(
    pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0),
  );
  const result = {};
  const rows = direction === "first" ? samples : samples.slice().reverse();
  for (const sample of rows) {
    for (const row of sample.processes) {
      const pid = Number(row.pid);
      if (!wanted.has(pid) || result[pid]) continue;
      result[pid] = normalizeProcessRow(row, sample.sampledAt);
    }
    if (Object.keys(result).length === wanted.size) break;
  }
  return result;
}

function normalizeProcessRow(row, sampledAt) {
  return {
    pid: Number(row.pid),
    cpuSeconds: numberOrNull(row.cpuSeconds),
    rssBytes: numberOrNull(row.rssBytes),
    handles: numberOrNull(row.handles),
    threads: numberOrNull(row.threads),
    sampledAt: numberOrNull(sampledAt),
  };
}

function numberOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
