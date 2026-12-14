import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateProcessSamples,
  assessResourcePressure,
  classifyStressRunStatus,
  intervals,
  parseArguments,
  parseIntegerList,
  stats,
} from "../scripts/lib/stress-tools.mjs";

test("stress argument parsing supports inline and spaced values", () => {
  assert.deepEqual(
    parseArguments([
      "--profile",
      "scale",
      "--levels=128,256,512",
      "--no-stop-on-degradation",
    ]),
    {
      profile: "scale",
      levels: "128,256,512",
      "no-stop-on-degradation": true,
    },
  );
});

test("level parsing rejects invalid entries and orders unique values", () => {
  assert.deepEqual(parseIntegerList("512, 128,256,128", {
    minimum: 1,
  }), [128, 256, 512]);
  assert.throws(
    () => parseIntegerList("512,nope", { minimum: 1 }),
    /must be an integer/,
  );
  assert.throws(
    () => parseIntegerList("512,0", { minimum: 1 }),
    /must be an integer/,
  );
  assert.throws(
    () => parseIntegerList("16,32", { minimum: 64 }),
    /between 64/,
  );
});

test("stats and intervals report p99 and event spacing", () => {
  const summary = stats([10, 20, 30, 40, 100]);
  assert.equal(summary.samples, 5);
  assert.equal(summary.p50, 30);
  assert.equal(summary.p99, 100);
  assert.deepEqual(intervals([100, 125, 175]), [25, 50]);
});

test("process aggregation includes descendant trees and memory headroom", () => {
  const summary = aggregateProcessSamples(
    [
      {
        sampledAt: 1_000,
        availableMemoryBytes: 4 * 1024 ** 3,
        processes: [
          {
            pid: 100,
            parentPid: null,
            cpuSeconds: 1,
            rssBytes: 100 * 1024 ** 2,
            handles: 100,
            threads: 10,
          },
          {
            pid: 101,
            parentPid: 100,
            cpuSeconds: 0.5,
            rssBytes: 200 * 1024 ** 2,
            handles: 200,
            threads: 20,
          },
        ],
      },
      {
        sampledAt: 2_000,
        availableMemoryBytes: 3 * 1024 ** 3,
        processes: [
          {
            pid: 100,
            parentPid: null,
            cpuSeconds: 1.5,
            rssBytes: 120 * 1024 ** 2,
            handles: 110,
            threads: 11,
          },
          {
            pid: 101,
            parentPid: 100,
            cpuSeconds: 0.5,
            rssBytes: 220 * 1024 ** 2,
            handles: 210,
            threads: 21,
          },
          {
            pid: 102,
            parentPid: 101,
            cpuSeconds: 0.25,
            rssBytes: 300 * 1024 ** 2,
            handles: 300,
            threads: 30,
          },
        ],
      },
    ],
    100,
  );

  assert.equal(summary.peakProcessCount, 3);
  assert.equal(summary.peakWorkerProcessCount, 2);
  assert.equal(summary.peakAggregateRssMiB, 640);
  assert.equal(summary.peakHandles, 620);
  assert.equal(summary.minAvailableMemoryMiB, 3_072);
  assert.equal(summary.aggregateCorePercent, 75);
});

test("resource pressure combines process, memory, latency, and stream limits", () => {
  const result = assessResourcePressure(
    {
      peakProcessCount: 900,
      peakAggregateRssMiB: 6_000,
      peakHandles: 40_000,
      minAvailableMemoryMiB: 800,
      healthP99Ms: 1_400,
      firstTokenP99Ms: 12_000,
      eventIntervalP99Ms: 350,
      streamFailures: 2,
    },
    {
      maxProcessCount: 800,
      maxAggregateRssMiB: 5_000,
      maxHandles: 35_000,
      minAvailableMemoryMiB: 1_024,
    },
    {
      maxHealthP99Ms: 1_000,
      maxFirstTokenP99Ms: 10_000,
      maxEventIntervalP99Ms: 250,
      maxStreamFailures: 0,
    },
  );

  assert.equal(result.pressure, true);
  assert.equal(result.reasons.length, 8);
});

test("terminal stress status distinguishes degraded runs from passed runs", () => {
  assert.equal(
    classifyStressRunStatus({
      failures: [],
      levels: [{ degradation: { degraded: false, reasons: [] } }],
    }),
    "passed",
  );
  assert.equal(
    classifyStressRunStatus({
      failures: [],
      levels: [
        {
          degradation: {
            degraded: true,
            reasons: ["event p99 exceeded the threshold"],
          },
        },
      ],
    }),
    "degraded",
  );
  assert.equal(
    classifyStressRunStatus({
      failures: [{ stage: "slow_reader" }],
      levels: [{ degradation: { degraded: true, reasons: ["overloaded"] } }],
    }),
    "failed_assertions",
  );
});
