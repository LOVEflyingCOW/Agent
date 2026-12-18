import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyDagCapacityRunStatus,
  classifySseCapacityRunStatus,
  summarizeDagCapacityLevels,
  summarizeSseCapacityLevels,
} from "../scripts/lib/stress-tools.mjs";

test("DAG capacity classifies a protected resource frontier separately", () => {
  const levels = [
    {
      dagCount: 8,
      launchedDags: 8,
      completed: 8,
      observedWorkerCount: 32,
      firstTokenMs: { p99: 3_556 },
      healthMs: { p99: 134.1 },
      dagWallMs: { p99: 4_043.1 },
      overlapMs: { p50: 1_172.4 },
      degradation: { degraded: false },
      resourceAbort: null,
    },
    {
      dagCount: 16,
      launchedDags: 16,
      completed: 16,
      observedWorkerCount: 64,
      firstTokenMs: { p99: 4_210.3 },
      healthMs: { p99: 288.3 },
      dagWallMs: { p99: 4_629.1 },
      overlapMs: { p50: 1_176.6 },
      degradation: { degraded: false },
      resourceAbort: null,
    },
    {
      dagCount: 24,
      launchedDags: 24,
      completed: 0,
      observedWorkerCount: 72,
      firstTokenMs: { p99: null },
      healthMs: { p99: 1_344.9 },
      dagWallMs: { p99: 4_710.3 },
      overlapMs: { p50: 1_224.1 },
      degradation: {
        degraded: true,
        reasons: ["available memory fell to 208.1 MiB, below 512 MiB"],
      },
      resourceAbort: {
        reasons: ["available memory fell to 208.1 MiB, below 512 MiB"],
      },
    },
  ];

  assert.equal(classifyDagCapacityRunStatus({ levels }), "resource_limited");
  assert.equal(
    classifyDagCapacityRunStatus({
      levels,
      failures: [{ stage: "dag_cleanup" }],
    }),
    "failed_assertions",
  );
  assert.deepEqual(summarizeDagCapacityLevels(levels), {
    highestSuccessfulDagConcurrency: 16,
    highestCompletedDags: 16,
    highestDagConcurrency: 24,
    highestObservedWorkers: 72,
    highestFirstTokenP99Ms: 4_210.3,
    highestHealthP99Ms: 1_344.9,
    highestDagWallP99Ms: 4_710.3,
    highestOverlapP50Ms: 1_224.1,
    firstDegradedDagConcurrency: 24,
    firstResourceLimitedDagConcurrency: 24,
  });
});

test("DAG capacity fails on genuine assertion failures", () => {
  assert.equal(
    classifyDagCapacityRunStatus({
      failures: [{ stage: "dag_persistence" }],
      levels: [{ resourceAbort: { reasons: ["memory"] } }],
    }),
    "failed_assertions",
  );
});

test("SSE capacity separates a protected resource frontier from assertions", () => {
  const levels = [
    {
      concurrency: 64,
      launchedStreams: 64,
      completed: 64,
      firstTokenMs: { p99: 8_100 },
      tokenIntervalMs: { p99: 72 },
      allEventIntervalMs: { p99: 410 },
      healthMs: { p99: 340 },
      aggregateEventRate: 480,
      harness: {
        eventLoopDelayMs: { p99: 21 },
        eventLoopUtilization: { utilization: 18 },
      },
      degradation: { degraded: false },
      resourceAbort: null,
    },
    {
      concurrency: 128,
      launchedStreams: 128,
      completed: 0,
      firstTokenMs: { p99: 30_845 },
      tokenIntervalMs: { p99: 0 },
      allEventIntervalMs: { p99: 7_938 },
      healthMs: { p99: 1_955 },
      aggregateEventRate: 167,
      harness: {
        eventLoopDelayMs: { p99: 25 },
        eventLoopUtilization: { utilization: 15 },
      },
      degradation: {
        degraded: true,
        reasons: ["available memory fell to 68.9 MiB, below 512 MiB"],
      },
      resourceAbort: {
        reasons: ["available memory fell to 68.9 MiB, below 512 MiB"],
      },
    },
  ];

  assert.equal(classifySseCapacityRunStatus({ levels }), "resource_limited");
  assert.equal(
    classifySseCapacityRunStatus({
      levels,
      failures: [{ stage: "cancellation" }],
    }),
    "failed_assertions",
  );
  assert.deepEqual(summarizeSseCapacityLevels(levels), {
    highestSuccessfulConcurrency: 64,
    highestCompleted: 64,
    highestConcurrency: 128,
    highestFirstTokenP99Ms: 8_100,
    highestTokenIntervalP99Ms: 72,
    highestAllEventIntervalP99Ms: 410,
    highestHealthP99Ms: 340,
    highestAggregateEventRate: 480,
    highestHarnessEventLoopDelayP99Ms: 21,
    highestHarnessEventLoopUtilization: 18,
    degradedLevelCount: 1,
    firstDegradedConcurrency: 128,
    firstDegradedReasons: [
      "available memory fell to 68.9 MiB, below 512 MiB",
    ],
    firstResourceLimitedConcurrency: 128,
  });
});
