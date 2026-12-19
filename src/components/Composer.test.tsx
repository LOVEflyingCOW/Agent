import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, type Mock } from "vitest";
import type { Attachment } from "../types";
import { Composer } from "./Composer";

const validPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function renderComposer({
  prompt = "Inspect these files",
  attachments = [],
  onAttachmentsChange = vi.fn(),
  onSend = vi.fn(),
}: {
  prompt?: string;
  attachments?: Attachment[];
  onAttachmentsChange?: Mock<(attachments: Attachment[]) => void>;
  onSend?: Mock<(...args: unknown[]) => void>;
} = {}) {
  const view = render(
    <Composer
      prompt={prompt}
      attachments={attachments}
      running={false}
      readOnly={false}
      onPromptChange={() => {}}
      onAttachmentsChange={onAttachmentsChange}
      onSend={onSend}
      onStop={() => {}}
    />,
  );
  const fileInput = view.container.querySelector(
    'input[type="file"]:not([accept="image/*"])',
  );
  if (!(fileInput instanceof HTMLInputElement)) {
    throw new Error("Composer file input was not rendered.");
  }
  return { ...view, fileInput, onAttachmentsChange, onSend };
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
  it("allows an attachment-only message to be sent", async () => {
    const user = userEvent.setup();
    const { onSend } = renderComposer({
      prompt: "",
      attachments: [
        {
          id: "notes",
          name: "notes.txt",
          type: "text/plain",
          size: 12,
          parsedText: "Uploaded notes",
        },
      ],
    });

    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("previews only byte-verified raster attachments", () => {
    const { container, rerender } = render(
      <Composer
        prompt=""
        attachments={[
          {
            id: "verified",
            name: "pixel.png",
            type: "application/octet-stream",
            size: 68,
            dataUrl: `data:image/png;base64,${validPngBase64}`,
          },
        ]}
        running={false}
        readOnly={false}
        onPromptChange={() => {}}
        onAttachmentsChange={() => {}}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );

    expect(container.querySelector(".attachment-chip img")).toHaveAttribute(
      "src",
      `data:image/png;base64,${validPngBase64}`,
    );

    rerender(
      <Composer
        prompt=""
        attachments={[
          {
            id: "spoofed",
            name: "fake.png",
            type: "image/png",
            size: 8,
            dataUrl: `data:image/png;base64,${btoa("not a png")}`,
          },
        ]}
        running={false}
        readOnly={false}
        onPromptChange={() => {}}
        onAttachmentsChange={() => {}}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );

    expect(container.querySelector(".attachment-chip img")).toBeNull();
    expect(container.querySelector(".attachment-file-icon")).not.toBeNull();
  });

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
