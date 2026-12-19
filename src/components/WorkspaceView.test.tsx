import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createDefaultTaskGraph, initialTasksFromGraph } from "../task-graph";
import type {
  Agent,
  AgentWorkflowStatus,
  Conversation,
  Message,
  RuntimeMeta,
  WorkspaceSettings,
} from "../types";
import { WorkspaceView } from "./WorkspaceView";

const agents: Agent[] = [
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
].map((id) => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  role: id,
  description: `${id} worker`,
  color: "#5577aa",
  status: "done",
  model: "test-model",
  specialty: [id],
}));

const settings: WorkspaceSettings = {
  memory: true,
  citations: true,
  requireApproval: true,
  allowNetwork: false,
};

const runtime: RuntimeMeta = {
  mode: "live",
  provider: "test",
  model: "test-model",
};

const project = {
  id: "project-1",
  name: "Agent",
  description: "Agent workspace",
  color: "#5577aa",
  updatedAt: "2026-12-09T10:01:00.000Z",
  files: 10,
  members: 1,
  status: "active" as const,
};

const taskGraph = createDefaultTaskGraph();

function createConversation(
  messageOverrides: Partial<Message> = {},
  runMode: "dag" | "team" = "dag",
): Conversation {
  return {
    id: "conversation-1",
    title: "Reviewable delivery",
    projectId: "project-1",
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T10:01:00.000Z",
    runOptions: {
      agentMode: runMode,
      contextMode: "workspace",
      ...(runMode === "dag" ? { taskGraph } : {}),
    },
    tasks: runMode === "dag" ? initialTasksFromGraph(taskGraph) : [],
    messages: [
      {
        id: "assistant-1",
        role: "assistant",
        content: "The workflow completed.",
        createdAt: "10:01",
        runId: "run-1",
        workflowId: "workflow-12345678",
        workflowStatus: "completed",
        workflowEventSequence: 2,
        workflowEvents: [
          {
            sequence: 1,
            type: "workflow.started",
            payload: null,
            createdAt: "2026-12-09T10:00:00.000Z",
          },
          {
            sequence: 2,
            type: "workflow.completed",
            payload: null,
            createdAt: "2026-12-09T10:01:00.000Z",
          },
        ],
        ...messageOverrides,
      },
    ],
  };
}

function renderWorkspace(
  conversation: Conversation,
  options: {
    canMutate?: boolean;
    resumingWorkflowId?: string | null;
    onResumeWorkflow?: (messageId: string, workflowId: string) => void;
  } = {},
) {
  render(
    <WorkspaceView
      user={{
        id: "user-1",
        email: "owner@example.com",
        displayName: "Owner",
      }}
      conversation={conversation}
      project={project}
      sourceCount={0}
      settings={settings}
      agents={agents}
      prompt=""
      attachments={[]}
      running={false}
      resumingWorkflowId={options.resumingWorkflowId ?? null}
      teamOpen
      runtime={runtime}
      canMutate={options.canMutate ?? true}
      onPromptChange={() => {}}
      onAttachmentsChange={() => {}}
      onSend={() => {}}
      onStop={() => {}}
      onResumeWorkflow={options.onResumeWorkflow ?? (() => {})}
      onMenu={() => {}}
      onOpenTeam={() => {}}
      onCloseTeam={() => {}}
      onOpenAgents={() => {}}
      onOpenArtifact={() => {}}
      onOpenApprovalSettings={() => {}}
      onCommand={() => {}}
      onNotify={() => {}}
    />,
  );
}

describe("WorkspaceView DAG workflow evidence", () => {
  it("renders persisted workflow events for a DAG response", async () => {
    const user = userEvent.setup();
    renderWorkspace(createConversation());

    await user.click(
      screen.getByRole("button", { name: /View process activity/ }),
    );

    expect(screen.getByText("Durable workflow")).toBeInTheDocument();
    expect(screen.getByText("workflow.started")).toBeInTheDocument();
    expect(screen.getByText("workflow.completed")).toBeInTheDocument();
    expect(screen.getByText(/retained events/)).toHaveTextContent(
      "2 retained events",
    );
  });

  it.each(["failed", "interrupted"] as AgentWorkflowStatus[])(
    "shows resume for an owner's %s DAG workflow",
    (workflowStatus) => {
      renderWorkspace(
        createConversation({
          content: "The workflow stopped.",
          workflowStatus,
          failed: true,
        }),
      );

      expect(
        screen.getByRole("button", { name: "Resume workflow" }),
      ).toBeInTheDocument();
    },
  );

  it("passes message and workflow identity to the resume action", async () => {
    const user = userEvent.setup();
    const onResumeWorkflow = vi.fn();
    renderWorkspace(
      createConversation({
        content: "The workflow failed.",
        workflowStatus: "failed",
        failed: true,
      }),
      { onResumeWorkflow },
    );

    await user.click(
      screen.getByRole("button", { name: "Resume workflow" }),
    );

    expect(onResumeWorkflow).toHaveBeenCalledWith(
      "assistant-1",
      "workflow-12345678",
    );
  });

  it("shows a disabled resuming state while the workflow is active", () => {
    renderWorkspace(
      createConversation({
        content: "The workflow failed.",
        workflowStatus: "failed",
        failed: true,
      }),
      { resumingWorkflowId: "workflow-12345678" },
    );

    expect(
      screen.getByRole("button", { name: "Resume workflow" }),
    ).toBeDisabled();
    expect(screen.getByText("Resuming workflow")).toBeInTheDocument();
  });

  it("hides resume when the workflow is complete", () => {
    renderWorkspace(createConversation());

    expect(
      screen.queryByRole("button", { name: "Resume workflow" }),
    ).not.toBeInTheDocument();
  });

  it("hides resume for non-DAG runs", () => {
    renderWorkspace(
      createConversation(
        {
          content: "The run failed.",
          workflowStatus: "failed",
          failed: true,
        },
        "team",
      ),
    );

    expect(
      screen.queryByRole("button", { name: "Resume workflow" }),
    ).not.toBeInTheDocument();
  });

  it("hides resume for read-only viewers", () => {
    renderWorkspace(
      createConversation({
        content: "The run failed.",
        workflowStatus: "failed",
        failed: true,
      }),
      { canMutate: false },
    );

    expect(
      screen.queryByRole("button", { name: "Resume workflow" }),
    ).not.toBeInTheDocument();
  });

  it("does not expose resume without a workflow ID", () => {
    renderWorkspace(
      createConversation({
        workflowId: undefined,
        workflowStatus: "failed",
        failed: true,
      }),
    );

    expect(
      screen.queryByRole("button", { name: "Resume workflow" }),
    ).not.toBeInTheDocument();
  });
});

describe("WorkspaceView execution evidence", () => {
  it("suppresses an artifact card for an answer-only receipt", () => {
    renderWorkspace(
      createConversation({
        content: "The request was answered without changing files.",
        executionReceipt: {
          version: 1,
          status: "answer_only",
          filesChanged: 0,
          proposalCount: 0,
          proposals: [],
          summary: "No files changed.",
        },
        artifact: {
          title: "Fabricated artifact",
          path: "snake/index.html",
          additions: 10,
          deletions: 0,
          proposalId: "proposal-1",
        },
      }),
    );

    expect(screen.getByText("Answer only - no files changed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Fabricated artifact/ })).not.toBeInTheDocument();
  });

  it("shows an artifact card for a proposal-ready receipt", () => {
    renderWorkspace(
      createConversation({
        content: "The proposal is ready for approval.",
        executionReceipt: {
          version: 1,
          status: "proposal_ready",
          filesChanged: 0,
          proposalCount: 1,
          proposals: [
            {
              proposalId: "proposal-1",
              path: "snake/index.html",
              additions: 10,
              deletions: 0,
            },
          ],
          summary: "One proposal is pending.",
        },
        artifact: {
          title: "Snake game proposal",
          path: "snake/index.html",
          additions: 10,
          deletions: 0,
          proposalId: "proposal-1",
        },
      }),
    );

    expect(screen.getByText("Proposal ready for approval")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Snake game proposal/ }),
    ).toBeInTheDocument();
  });

  it("marks a persisted image as unavailable after resume", () => {
    const conversation = createConversation();
    conversation.messages.unshift({
      id: "user-image",
      role: "user",
      content: "What is in this image?",
      createdAt: "10:00",
      attachments: [
        {
          id: "resumed-image",
          name: "diagram.png",
          type: "image/png",
          size: 68,
          kind: "image",
          status: "unavailable-on-resume",
          detectedType: "image/png",
        },
      ],
    });

    renderWorkspace(conversation);

    expect(screen.getByText("Image unavailable after resume")).toBeInTheDocument();
    expect(screen.queryByAltText("diagram.png")).not.toBeInTheDocument();
  });
});
