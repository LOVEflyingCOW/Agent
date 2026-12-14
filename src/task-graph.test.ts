import { describe, expect, it } from "vitest";
import {
  appendWorkflowEvent,
  createDefaultTaskGraph,
  mergePlanTasks,
  normalizeTaskStatus,
} from "./task-graph";

describe("task graph contracts", () => {
  it("defines the complete reviewable delivery graph", () => {
    const graph = createDefaultTaskGraph();

    expect(graph.key).toBe("tandem-reviewable-delivery");
    expect(graph.maxConcurrency).toBe(3);
    expect(graph.depth).toBe(4);
    expect(graph.nodes.map((node) => node.key)).toEqual([
      "scope",
      "architecture",
      "risk",
      "review",
      "synthesize",
    ]);
    expect(graph.edges).toEqual([
      { from: "scope", to: "architecture" },
      { from: "scope", to: "risk" },
      { from: "architecture", to: "review" },
      { from: "risk", to: "review" },
      { from: "review", to: "synthesize" },
    ]);
  });

  it("normalizes backend task statuses into UI statuses", () => {
    expect(normalizeTaskStatus("running")).toBe("working");
    expect(normalizeTaskStatus("completed")).toBe("done");
    expect(normalizeTaskStatus("canceled")).toBe("cancelled");
    expect(normalizeTaskStatus("not-a-status")).toBe("queued");
  });

  it("preserves graph metadata when a plan event replaces tasks", () => {
    const graph = createDefaultTaskGraph();
    const tasks = mergePlanTasks(
      [],
      [
        { key: "architecture", status: "running" },
        { key: "risk", status: "queued" },
      ],
      graph,
    );

    expect(tasks).toHaveLength(graph.nodes.length);
    expect(tasks.find((task) => task.id === "architecture")).toMatchObject({
      id: "architecture",
      role: "coder",
      owner: "coder",
      status: "working",
      dependsOn: ["scope"],
      depth: 2,
      sequence: 2,
    });
    expect(tasks.find((task) => task.id === "review")).toMatchObject({
      dependsOn: ["architecture", "risk"],
      depth: 3,
    });
  });

  it("deduplicates, orders, and bounds workflow replay events", () => {
    const first = appendWorkflowEvent(
      [
        { sequence: 3, type: "task.completed", payload: null },
        { sequence: 1, type: "run.started", payload: null },
      ],
      { sequence: 2, type: "task.started", payload: { task: "scope" } },
    );
    expect(first.map((event) => event.sequence)).toEqual([1, 2, 3]);

    const replaced = appendWorkflowEvent(first, {
      sequence: 1,
      type: "run.replayed",
      payload: { source: "resume" },
    });
    expect(replaced).toHaveLength(3);
    expect(replaced[0]).toMatchObject({
      sequence: 1,
      type: "run.replayed",
    });

    const bounded = appendWorkflowEvent(replaced, {
      sequence: 4,
      type: "run.completed",
      payload: null,
    }, 2);
    expect(bounded.map((event) => event.sequence)).toEqual([3, 4]);
  });
});
