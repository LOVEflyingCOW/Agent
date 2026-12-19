import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  round,
  summarizeSseCapacityLevels,
} from "../lib/stress-tools.mjs";

export function summarize(current) {
  const levels = current.levels;
  return {
    workloadMode: current.configuration.workloadMode,
    levelsRun: levels.length,
    ...summarizeSseCapacityLevels(levels),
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

export function environmentSnapshot() {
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

export function writeSseReport(outputPath, value) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const output = JSON.stringify(value, null, 2);
  writeFileSync(outputPath, `${output}\n`, "utf8");
}
