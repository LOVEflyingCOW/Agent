import {
  ArrowUp,
  BookOpen,
  ChevronDown,
  FileText,
  FolderKanban,
  GitBranch,
  Image,
  Paperclip,
  Plus,
  Square,
  UserRound,
  Users,
  X,
} from "lucide-react";
import {
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { verifiedRasterDataUrl } from "../attachment-verification";
import { fileToAttachment, formatBytes } from "../lib";
import { runOptionsForMode } from "../task-graph";
import type { Attachment, ChatRunOptions } from "../types";

type ComposerProps = {
  prompt: string;
  attachments: Attachment[];
  running: boolean;
  readOnly: boolean;
  onPromptChange: (value: string) => void;
  onAttachmentsChange: (attachments: Attachment[]) => void;
  onSend: (options: ChatRunOptions) => void;
  onStop: () => void;
};

const maxFiles = 12;
const maxFileSize = 4 * 1024 * 1024;
const maxAggregateFileSize = 8 * 1024 * 1024;
const runModes: Array<{
  mode: ChatRunOptions["agentMode"];
  label: string;
  title: string;
  icon: typeof Users;
}> = [
  {
    mode: "team",
    label: "Team",
    title: "Use the sequential specialist team",
    icon: Users,
  },
  {
    mode: "dag",
    label: "DAG",
    title: "Run a parallel dependency-aware workflow",
    icon: GitBranch,
  },
  {
    mode: "solo",
    label: "Solo",
    title: "Use one focused agent",
    icon: UserRound,
  },
];

export function Composer({
  prompt,
  attachments,
  running,
  readOnly,
  onPromptChange,
  onAttachmentsChange,
  onSend,
  onStop,
}: ComposerProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [attachmentError, setAttachmentError] = useState("");
  const [agentMode, setAgentMode] = useState<ChatRunOptions["agentMode"]>("team");
  const [contextMode, setContextMode] =
    useState<ChatRunOptions["contextMode"]>("workspace");
  const canSend = !readOnly && Boolean(prompt.trim() || attachments.length);

  const addFiles = async (files: FileList | File[]) => {
    if (readOnly) {
      setAttachmentError("Viewer access is read-only.");
      return;
    }
    const remaining = maxFiles - attachments.length;
    if (remaining <= 0) {
      setAttachmentError("You can attach up to 12 files.");
      return;
    }

    const candidates = Array.from(files);
    const withinCount = candidates.slice(0, remaining);
    const oversized = withinCount.filter((file) => file.size > maxFileSize);
    let projectedBytes = attachments.reduce(
      (total, attachment) => total + Number(attachment.size || 0),
      0,
    );
    const overAggregate: File[] = [];
    const usable = withinCount.filter((file) => {
      if (file.size > maxFileSize) return false;
      if (projectedBytes + file.size > maxAggregateFileSize) {
        overAggregate.push(file);
        return false;
      }
      projectedBytes += file.size;
      return true;
    });

    if (usable.length) {
      const next = await Promise.all(usable.map(fileToAttachment));
      onAttachmentsChange([...attachments, ...next]);
    }

    if (
      candidates.length > remaining ||
      oversized.length ||
      overAggregate.length
    ) {
      const reasons = [];
      if (candidates.length > remaining) reasons.push("12-file limit");
      if (oversized.length) reasons.push("4 MB per-file limit");
      if (overAggregate.length) reasons.push("8 MB aggregate limit");
      setAttachmentError(`Some files were skipped: ${reasons.join(", ")}.`);
    } else {
      setAttachmentError("");
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) void addFiles(event.target.files);
    event.target.value = "";
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (readOnly) return;
    if (event.dataTransfer.files.length) void addFiles(event.dataTransfer.files);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (!canSend) return;
      onSend(runOptionsForMode(agentMode, contextMode));
    }
  };

  const removeAttachment = (id: string) => {
    onAttachmentsChange(attachments.filter((item) => item.id !== id));
    setAttachmentError("");
  };

  return (
    <div className="composer-wrap">
      <div
        className={`composer ${dragging ? "composer--dragging" : ""}`}
        onDragEnter={(event) => {
          event.preventDefault();
          if (readOnly) return;
          setDragging(true);
        }}
        onDragOver={(event) => event.preventDefault()}
        onDragLeave={(event) => {
          if (event.currentTarget === event.target) setDragging(false);
        }}
        onDrop={handleDrop}
      >
        {attachments.length > 0 && (
          <div className="attachment-strip">
            {attachments.map((attachment) => {
              const previewUrl = verifiedRasterDataUrl(attachment);
              return (
                <div className="attachment-chip" key={attachment.id}>
                  {previewUrl ? (
                    <img src={previewUrl} alt="" />
                  ) : (
                    <div className="attachment-file-icon">
                      {attachment.type === "application/pdf" ? (
                        <FileText size={17} />
                      ) : (
                        <Paperclip size={16} />
                      )}
                    </div>
                  )}
                  <div>
                    <span>{attachment.name}</span>
                    <small>{formatBytes(attachment.size)}</small>
                  </div>
                  <button
                    onClick={() => removeAttachment(attachment.id)}
                    disabled={readOnly}
                    aria-label={`Remove ${attachment.name}`}
                  >
                    <X size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <textarea
          value={prompt}
          onChange={(event) => onPromptChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            readOnly
              ? "Read-only viewer: inspect task history and agent output."
              : "Ask the team to research, build, or automate something..."
          }
          readOnly={readOnly}
          rows={2}
          aria-label="Message the agent team"
        />

        <div className="composer-toolbar">
          <div className="composer-tools">
            <button
              className="tool-button"
              onClick={() => fileInputRef.current?.click()}
              disabled={readOnly}
              aria-label="Attach files"
              title="Attach files"
            >
              <Plus size={17} />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={handleFileChange}
            />
            <button
              className="tool-button"
              onClick={() => imageInputRef.current?.click()}
              disabled={readOnly}
              aria-label="Attach image"
              title="Attach image"
            >
              <Image size={17} />
            </button>
            <input
              ref={imageInputRef}
              type="file"
              multiple
              accept="image/*"
              hidden
              onChange={handleFileChange}
            />
            <div className="composer-divider" />
            <div
              className="run-mode-control"
              role="group"
              aria-label="Agent run mode"
            >
              {runModes.map((option) => {
                const Icon = option.icon;
                return (
                  <button
                    className={`run-mode-option ${
                      agentMode === option.mode
                        ? "run-mode-option--active"
                        : ""
                    }`}
                    key={option.mode}
                    disabled={readOnly}
                    onClick={() => setAgentMode(option.mode)}
                    title={option.title}
                    aria-pressed={agentMode === option.mode}
                  >
                    <Icon size={13} />
                    {option.label}
                  </button>
                );
              })}
            </div>
            <button
              className="mode-button composer-mode-secondary"
              disabled={readOnly}
              onClick={() =>
                setContextMode((current) =>
                  current === "workspace" ? "knowledge" : "workspace",
                )
              }
              title="Switch between workspace and knowledge context"
            >
              {contextMode === "workspace" ? (
                <FolderKanban size={14} />
              ) : (
                <BookOpen size={14} />
              )}
              {contextMode === "workspace" ? "Workspace" : "Knowledge"}
              <ChevronDown size={13} />
            </button>
          </div>

          <div className="composer-actions">
            {running && !readOnly ? (
              <button
                className="send-button send-button--stop"
                onClick={onStop}
                aria-label="Stop"
              >
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button
                className="send-button"
                onClick={() => onSend(runOptionsForMode(agentMode, contextMode))}
                disabled={!canSend}
                aria-label="Send message"
              >
                <ArrowUp size={18} strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>
        {dragging && <div className="drop-overlay">Drop files to add context</div>}
      </div>
      <p className={`composer-note ${attachmentError ? "composer-note--error" : ""}`}>
        {attachmentError ||
          (readOnly
            ? "Viewer access can inspect runs but cannot start, stop, or change workspace data."
            : "The team can make mistakes. Review generated code and cited sources.")}
      </p>
    </div>
  );
}
