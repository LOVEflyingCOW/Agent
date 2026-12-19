import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { summarizeDagCapacityLevels } from "../lib/stress-tools.mjs";

export function summarize(current) {
  const levels = current.levels;
  return {
    levelsRun: levels.length,
    ...summarizeDagCapacityLevels(levels),
    persistedSpecialistExecutions: levels.reduce(
      (sum, level) => sum + level.persistence.persistedSpecialistExecutions,
      0,
    ),
    persistedCompletedTasks: levels.reduce(
      (sum, level) => sum + level.persistence.persistedCompletedTasks,
      0,
    ),
    note:
      "This measures real process-isolated DAG fan-out and long-lived SSE behavior, not request QPS.",
  };
}

export function writeDagReport(outputPath, value) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
