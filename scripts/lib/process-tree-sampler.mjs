import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";

export function startProcessTreeSampler({
  scriptPath,
  cwd,
  rootPids,
  intervalMs = 250,
  discoveryIntervalMs = 1_000,
  maxSamples = 8_192,
  onSample = null,
}) {
  const roots = normalizePids(rootPids);
  const sampler = {
    child: null,
    samples: [],
    maxSamples,
    rootPids: roots,
    stdoutBuffer: "",
    stderr: [],
    closed: Promise.resolve(),
  };
  if (!roots.length) return sampler;

  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-RootProcessIds",
      roots.join(","),
      "-IntervalMs",
      String(Math.max(100, Number(intervalMs) || 250)),
      "-DiscoveryIntervalMs",
      String(Math.max(100, Number(discoveryIntervalMs) || 1_000)),
    ],
    {
      cwd,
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
    if (sampler.stdoutBuffer.length > 1_048_576) {
      sampler.stdoutBuffer = sampler.stdoutBuffer.slice(-524_288);
    }
    const lines = sampler.stdoutBuffer.split(/\r?\n/);
    sampler.stdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      ingestSample(sampler, line, onSample);
    }
  });
  child.stderr.on("data", (chunk) => {
    sampler.stderr.push(String(chunk));
    if (sampler.stderr.length > 30) sampler.stderr.shift();
  });
  return sampler;
}

export async function stopProcessTreeSampler(sampler) {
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
    ingestSample(sampler, sampler.stdoutBuffer, null);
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

export function selectProcessSamples(samples, pids, direction = "last") {
  const wanted = new Set(normalizePids(pids));
  const result = {};
  const rows = direction === "first" ? samples : samples.slice().reverse();
  for (const sample of rows) {
    for (const row of sample.processes || []) {
      const pid = Number(row.pid);
      if (!wanted.has(pid) || result[pid]) continue;
      result[pid] = normalizeProcessRow(row, sample.sampledAt);
    }
    if (Object.keys(result).length === wanted.size) break;
  }
  return result;
}

function ingestSample(sampler, line, onSample) {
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
  try {
    onSample?.(sample);
  } catch {
    // A breaker callback must not stop the sampler process.
  }
}

function normalizeProcessRow(row, sampledAt) {
  return {
    pid: Number(row.pid),
    parentPid: Number.isFinite(Number(row.parentPid))
      ? Number(row.parentPid)
      : null,
    cpuSeconds: finiteOrNull(row.cpuSeconds),
    rssBytes: finiteOrNull(row.rssBytes),
    handles: finiteOrNull(row.handles),
    threads: finiteOrNull(row.threads),
    sampledAt: finiteOrNull(sampledAt),
  };
}

function normalizePids(values) {
  return Array.from(
    new Set(
      values
        .flat()
        .map(Number)
        .filter((pid) => Number.isInteger(pid) && pid > 0),
    ),
  );
}

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
