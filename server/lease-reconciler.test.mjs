import assert from "node:assert/strict";
import test from "node:test";
import { LeaseReconciler } from "./distributed/lease-reconciler.mjs";
import { RuntimeMetrics } from "./distributed/metrics.mjs";

test("lease reconciler discovers and reclaims every expired workspace", async () => {
  const store = fakeStore({
    expired: {
      "workspace-a": 2,
      "workspace-b": 1,
    },
  });
  const metrics = new RuntimeMetrics({
    service: "lease-reconciler-test",
    instanceId: "test",
  });
  const reconciler = new LeaseReconciler({
    store,
    metrics,
    workspaceLimit: 10,
    attemptBatchSize: 7,
  });

  const result = await reconciler.sweep("test");

  assert.deepEqual(result, {
    source: "test",
    workspacesScanned: 2,
    workspacesReclaimed: 2,
    attemptsReclaimed: 3,
    failures: 0,
  });
  assert.deepEqual(store.reclaimed, [
    ["workspace-a", 7],
    ["workspace-b", 7],
  ]);
  assert.equal(
    metrics
      .snapshot()
      .counters.find(
        (item) => item.name === "tandem_lease_reconcile_attempts",
      )?.value,
    3,
  );
});

test("lease reconciler isolates a failing workspace and reports the sweep", async () => {
  const store = fakeStore({
    expired: {
      "workspace-bad": 1,
      "workspace-good": 1,
    },
    failures: new Set(["workspace-bad"]),
  });
  const messages = [];
  const reconciler = new LeaseReconciler({
    store,
    logger: {
      error: (...args) => messages.push(args),
      warn: () => {},
    },
  });

  const result = await reconciler.sweep("test");

  assert.equal(result.workspacesReclaimed, 1);
  assert.equal(result.attemptsReclaimed, 1);
  assert.equal(result.failures, 1);
  assert.equal(messages.length, 1);
});

test("lease reconciler does not overlap sweeps", async () => {
  let releaseScan;
  const scan = new Promise((resolve) => {
    releaseScan = resolve;
  });
  let scans = 0;
  const reconciler = new LeaseReconciler({
    store: {
      async listWorkspaceIdsWithExpiredAttempts() {
        scans += 1;
        await scan;
        return [];
      },
      async reclaimExpiredAttempts() {
        return [];
      },
    },
  });

  const first = reconciler.sweep("first");
  await new Promise((resolve) => setImmediate(resolve));
  const second = await reconciler.sweep("second");
  assert.equal(second, null);
  releaseScan();
  await first;
  assert.equal(scans, 1);
});

function fakeStore({ expired, failures = new Set() }) {
  const reclaimed = [];
  return {
    reclaimed,
    async listWorkspaceIdsWithExpiredAttempts(limit) {
      assert.ok(limit >= Object.keys(expired).length);
      return Object.keys(expired).sort();
    },
    async reclaimExpiredAttempts(workspaceId, limit) {
      if (failures.has(workspaceId)) {
        throw new Error(`failed: ${workspaceId}`);
      }
      reclaimed.push([workspaceId, limit]);
      return Array.from({ length: expired[workspaceId] }, (_, index) => ({
        attemptId: `${workspaceId}-${index}`,
      }));
    },
  };
}
