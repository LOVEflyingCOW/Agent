import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, type Mock } from "vitest";
import type { Attachment } from "../types";
import { Composer } from "./Composer";

function renderComposer({
  attachments = [],
  onAttachmentsChange = vi.fn(),
}: {
  attachments?: Attachment[];
  onAttachmentsChange?: Mock<(attachments: Attachment[]) => void>;
} = {}) {
  const view = render(
    <Composer
      prompt="Inspect these files"
      attachments={attachments}
      running={false}
      readOnly={false}
      onPromptChange={() => {}}
      onAttachmentsChange={onAttachmentsChange}
      onSend={() => {}}
      onStop={() => {}}
    />,
  );
  const fileInput = view.container.querySelector(
    'input[type="file"]:not([accept="image/*"])',
  );
  if (!(fileInput instanceof HTMLInputElement)) {
    throw new Error("Composer file input was not rendered.");
  }
  return { ...view, fileInput, onAttachmentsChange };
}

describe("Composer DAG mode", () => {
  it("requests autonomous DAG planning without injecting a fixed graph", async () => {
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
    expect(options).toEqual({
      agentMode: "dag",
      contextMode: "workspace",
    });
    expect(options).not.toHaveProperty("taskGraph");
  });
});

describe("Composer attachment limits", () => {
  it("accepts at most twelve files and reports the skipped remainder", async () => {
    const user = userEvent.setup();
    const { fileInput, onAttachmentsChange } = renderComposer();
    const files = Array.from(
      { length: 13 },
      (_, index) =>
        new File([`file ${index}`], `file-${index}.txt`, {
          type: "text/plain",
        }),
    );

    await user.upload(fileInput, files);

    expect(
      await screen.findByText(
        "Some files were skipped: 12-file limit.",
      ),
    ).toBeInTheDocument();
    expect(onAttachmentsChange).toHaveBeenCalledTimes(1);
    expect(onAttachmentsChange.mock.calls[0][0]).toHaveLength(12);
  });

  it("rejects a file above four MiB without changing attachments", async () => {
    const user = userEvent.setup();
    const { fileInput, onAttachmentsChange } = renderComposer();
    const oversized = new File(
      [new Uint8Array(4 * 1024 * 1024 + 1)],
      "oversized.txt",
      { type: "text/plain" },
    );

    await user.upload(fileInput, oversized);

    expect(
      await screen.findByText(
        "Some files were skipped: 4 MB per-file limit.",
      ),
    ).toBeInTheDocument();
    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });

  it("rejects an upload that exceeds the eight MiB aggregate limit", async () => {
    const user = userEvent.setup();
    const onAttachmentsChange = vi.fn();
    const { fileInput } = renderComposer({
      attachments: [
        {
          id: "existing-six-mib",
          name: "existing.bin",
          type: "application/octet-stream",
          size: 6 * 1024 * 1024,
        },
      ],
      onAttachmentsChange,
    });
    const threeMiB = new File(
      [new Uint8Array(3 * 1024 * 1024)],
      "three-mib.txt",
      { type: "text/plain" },
    );

    await user.upload(fileInput, threeMiB);

    expect(
      await screen.findByText(
        "Some files were skipped: 8 MB aggregate limit.",
      ),
    ).toBeInTheDocument();
    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });
});
