import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer";

describe("Composer DAG mode", () => {
  it("sends the full task graph instead of only switching a prompt", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();

    render(
      <Composer
        prompt="Build the dependency workflow"
        attachments={[]}
        running={false}
        readOnly={false}
        onPromptChange={() => {}}
        onAttachmentsChange={() => {}}
        onSend={onSend}
        onStop={() => {}}
      />,
    );

    await user.click(screen.getByRole("button", { name: "DAG" }));
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(onSend).toHaveBeenCalledTimes(1);
    const options = onSend.mock.calls[0][0];
    expect(options).toMatchObject({
      agentMode: "dag",
      contextMode: "workspace",
      taskGraph: {
        key: "tandem-reviewable-delivery",
        maxConcurrency: 3,
        depth: 4,
      },
    });
    expect(options.taskGraph.nodes).toHaveLength(5);
    expect(options.taskGraph.edges).toHaveLength(5);
  });
});
