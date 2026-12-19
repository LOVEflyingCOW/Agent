import { X } from "lucide-react";
import type { WorkflowDraft } from "./model";
import type { DialogFocusControl } from "./dialog";

type WorkflowEditorDialogProps = {
  draft: WorkflowDraft;
  dialog: DialogFocusControl;
  onClose: () => void;
  onChange: (draft: WorkflowDraft) => void;
  onSave: () => void;
};

export function WorkflowEditorDialog({
  draft,
  dialog,
  onClose,
  onChange,
  onSave,
}: WorkflowEditorDialogProps) {
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={dialog.dialogRef}
        className="modal create-agent-modal workflow-editor-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workflow-editor-title"
        tabIndex={-1}
        onKeyDown={dialog.handleDialogKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <span className="eyebrow">
              {draft.id ? "Update automation" : "New automation"}
            </span>
            <h2 id="workflow-editor-title">
              {draft.id ? "Edit workflow" : "Create a workflow"}
            </h2>
          </div>
          <button
            className="icon-button"
            onClick={onClose}
            aria-label="Close workflow editor"
          >
            <X size={18} />
          </button>
        </header>
        <label>
          <span>Workflow name</span>
          <input
            data-autofocus
            value={draft.name}
            onChange={(event) =>
              onChange({ ...draft, name: event.target.value })
            }
            placeholder="e.g. Release readiness"
          />
        </label>
        <label>
          <span>What should this workflow accomplish?</span>
          <textarea
            rows={2}
            value={draft.description}
            onChange={(event) =>
              onChange({ ...draft, description: event.target.value })
            }
            placeholder="Describe the recurring outcome and guardrails."
          />
        </label>
        <div className="workflow-editor-grid">
          <label>
            <span>Trigger</span>
            <input
              value={draft.trigger}
              onChange={(event) =>
                onChange({ ...draft, trigger: event.target.value })
              }
              placeholder="Manual start"
            />
          </label>
          <label>
            <span>Schedule or cadence</span>
            <input
              value={draft.cadence}
              onChange={(event) =>
                onChange({ ...draft, cadence: event.target.value })
              }
              placeholder="Runs on demand"
            />
          </label>
        </div>
        <label>
          <span>Run sequence (one step per line)</span>
          <textarea
            rows={5}
            value={draft.steps}
            onChange={(event) =>
              onChange({ ...draft, steps: event.target.value })
            }
            placeholder={
              "Inspect the current project\nImplement the requested change\nRun focused verification\nPrepare a review summary"
            }
          />
        </label>
        <label className="workflow-enabled-row">
          <span>
            <strong>Enabled</strong>
            <small>Allow this workflow to run from triggers or manual start.</small>
          </span>
          <button
            className={`toggle-switch ${
              draft.enabled ? "toggle-switch--on" : ""
            }`}
            onClick={() =>
              onChange({ ...draft, enabled: !draft.enabled })
            }
            type="button"
          >
            <span />
          </button>
        </label>
        <div className="modal-actions">
          <button className="quiet-button" onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={!draft.name.trim() || !draft.steps.trim()}
            onClick={onSave}
          >
            {draft.id ? "Save workflow" : "Create workflow"}
          </button>
        </div>
      </div>
    </div>
  );
}
