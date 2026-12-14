import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createDefaultTaskGraph, initialTasksFromGraph } from "../task-graph";
import type { Agent } from "../types";
import { AgentPanel } from "./AgentPanel";

const agents: Agent[] = [
  {
    id: "researcher",
    name: "Scout",
    role: "Research",
    description: "Research specialist",
    color: "#5b7cfa",
    status: "working",
    model: "test-model",
    specialty: ["research"],
  },
  {
    id: "coder",
    name: "Builder",
    role: "Implementation",
    description: "Implementation specialist",
    color: "#df6b45",
    status: "queued",
    model: "test-model",
    specialty: ["coding"],
  },
  {
    id: "reviewer",
    name: "Critic",
    role: "Review",
    description: "Review specialist",
    color: "#3b9b73",
    status: "queued",
    model: "test-model",
    specialty: ["review"],
  },
  {
    id: "synthesizer",
    name: "Editor",
    role: "Synthesis",
    description: "Synthesis specialist",
    color: "#a56ac7",
    status: "queued",
    model: "test-model",
    specialty: ["writing"],
  },
];

describe("AgentPanel DAG visibility", () => {
  it("shows graph topology, dependencies, depth, and concurrency", () => {
    const taskGraph = createDefaultTaskGraph();
    const tasks = initialTasksFromGraph(taskGraph);

    render(
      <AgentPanel
        agents={agents}
        tasks={tasks}
        runOptions={{
          agentMode: "dag",
          contextMode: "workspace",
          taskGraph,
        }}
        running
        open
        canMutate
        onClose={() => {}}
        onOpenAgents={() => {}}
        onOpenArtifact={() => {}}
        onOpenApprovalSettings={() => {}}
        requireApproval
      />,
    );

    expect(screen.getByText("DAG workflow")).toBeInTheDocument();
    expect(screen.getByText("Dependency workflow")).toBeInTheDocument();
    expect(screen.getByText("DAG workflow executing")).toBeInTheDocument();
    expect(screen.getByText(/up to 3 concurrent/)).toBeInTheDocument();
    expect(screen.getAllByText(/Level 2/)).toHaveLength(2);
    expect(screen.getByText(/after architecture, risk/)).toBeInTheDocument();
    expect(screen.getByText(/no dependencies/)).toBeInTheDocument();
  });
});
