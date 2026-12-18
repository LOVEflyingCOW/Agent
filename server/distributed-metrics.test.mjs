import assert from "node:assert/strict";
import test from "node:test";

import { RuntimeMetrics } from "./distributed/metrics.mjs";

test("distributed counters render one _total suffix", () => {
  const metrics = new RuntimeMetrics({
    service: "worker-test",
    instanceId: "worker-1",
    now: () => 1_000,
  });

  metrics.increment("tandem_worker_claims_total", { outcome: "claimed" }, 2);
  metrics.increment("tandem_worker_claims", { outcome: "empty" });

  const rendered = metrics.render();
  const snapshot = metrics.snapshot();

  assert.match(
    rendered,
    /# TYPE tandem_worker_claims_total counter/,
  );
  assert.match(
    rendered,
    /tandem_worker_claims_total\{service="worker-test",instance="worker-1",outcome="claimed"\} 2/,
  );
  assert.match(
    rendered,
    /tandem_worker_claims_total\{service="worker-test",instance="worker-1",outcome="empty"\} 1/,
  );
  assert.doesNotMatch(rendered, /_total_total/);
  assert.deepEqual(
    snapshot.counters.map(({ name, value }) => ({ name, value })),
    [
      { name: "tandem_worker_claims", value: 2 },
      { name: "tandem_worker_claims", value: 1 },
    ],
  );
});
