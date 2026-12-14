import {
  ArrowRight,
  Bot,
  BookOpen,
  Command,
  FolderKanban,
  MessageSquareText,
  Plus,
  Search,
  Server,
  Settings2,
  Sparkles,
  Workflow,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import type { ViewId } from "../types";

type CommandPaletteProps = {
  open: boolean;
  canMutate: boolean;
  onClose: () => void;
  onNavigate: (view: ViewId) => void;
  onNewTask: () => void;
  onQuickResearch: () => void;
  onSettings: () => void;
};

type PaletteCommand = {
  id: string;
  group: "Actions" | "Navigate" | "Workspace";
  label: string;
  hint: string;
  icon: typeof Search;
  shortcut?: string;
  run: () => void;
};

const navigationCommands = [
  {
    id: "tasks",
    label: "Go to tasks",
    hint: "Workspace",
    icon: MessageSquareText,
    view: "workspace" as ViewId,
  },
  {
    id: "projects",
    label: "Go to projects",
    hint: "Shared context",
    icon: FolderKanban,
    view: "projects" as ViewId,
  },
  {
    id: "agents",
    label: "Open agent team",
    hint: "Orchestration",
    icon: Bot,
    view: "agents" as ViewId,
  },
  {
    id: "workers",
    label: "Open remote workers",
    hint: "Fleet health and trust",
    icon: Server,
    view: "workers" as ViewId,
  },
  {
    id: "workflows",
    label: "Open workflows",
    hint: "Automations",
    icon: Workflow,
    view: "workflows" as ViewId,
  },
  {
    id: "library",
    label: "Open knowledge",
    hint: "Retrieval",
    icon: BookOpen,
    view: "library" as ViewId,
  },
];

export function CommandPalette({
  open,
  canMutate,
  onClose,
  onNavigate,
  onNewTask,
  onQuickResearch,
  onSettings,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const { dialogRef, handleDialogKeyDown } = useDialogFocus({
    open,
    onClose,
  });

  const filteredNavigation = useMemo(
    () =>
      navigationCommands.filter((command) =>
        `${command.label} ${command.hint}`
          .toLowerCase()
          .includes(query.toLowerCase()),
      ),
    [query],
  );

  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const items: PaletteCommand[] = [];
    if (canMutate) {
      items.push(
        {
          id: "new-task",
          group: "Actions",
          label: "Start a new task",
          hint: "Give the team a new objective",
          icon: Plus,
          shortcut: "Ctrl N",
          run: onNewTask,
        },
        {
          id: "research-brief",
          group: "Actions",
          label: "Run a research brief",
          hint: "Use the current project context",
          icon: Sparkles,
          run: onQuickResearch,
        },
      );
    }
    for (const command of filteredNavigation) {
      items.push({
        id: command.id,
        group: "Navigate",
        label: command.label,
        hint: command.hint,
        icon: command.icon,
        run: () => onNavigate(command.view),
      });
    }
    items.push({
      id: "settings",
      group: "Workspace",
      label: "Open settings",
      hint: "Models, tools, and approvals",
      icon: Settings2,
      run: onSettings,
    });
    return items;
  }, [
    canMutate,
    filteredNavigation,
    onNavigate,
    onNewTask,
    onQuickResearch,
    onSettings,
  ]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
  }, [open]);

  useEffect(() => {
    setActiveIndex((current) =>
      Math.min(current, Math.max(0, paletteCommands.length - 1)),
    );
  }, [paletteCommands.length]);

  useEffect(() => {
    if (!open) return;
    const activeCommand = paletteCommands[activeIndex];
    if (!activeCommand) return;
    document
      .getElementById(`command-option-${activeCommand.id}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open, paletteCommands]);

  if (!open) return null;

  const selectCommand = (command: PaletteCommand) => {
    command.run();
    onClose();
  };

  const handlePaletteKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    handleDialogKeyDown(event);
    if (event.defaultPrevented || !paletteCommands.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (current + 1) % paletteCommands.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(
        (current) =>
          (current - 1 + paletteCommands.length) % paletteCommands.length,
      );
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(paletteCommands.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      selectCommand(paletteCommands[activeIndex]);
    }
  };

  const activeCommand = paletteCommands[activeIndex];
  let previousGroup = "";

  return (
    <div className="modal-backdrop command-backdrop" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        onKeyDown={handlePaletteKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-input">
          <Search size={18} />
          <input
            data-autofocus
            role="combobox"
            aria-expanded="true"
            aria-controls="command-results-list"
            aria-activedescendant={
              activeCommand ? `command-option-${activeCommand.id}` : undefined
            }
            aria-label="Search commands"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="Search actions, projects, and agents"
          />
          {query ? (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
              }}
              aria-label="Clear search"
            >
              <X size={15} />
            </button>
          ) : (
            <kbd>ESC</kbd>
          )}
        </div>
        <div
          className="command-results"
          id="command-results-list"
          role="listbox"
          aria-label="Command results"
        >
          {paletteCommands.map((command, index) => {
            const Icon = command.icon;
            const showGroup = command.group !== previousGroup;
            previousGroup = command.group;
            return (
              <div className="command-result-group" key={command.id}>
                {showGroup && (
                  <span className="command-group-label">{command.group}</span>
                )}
                <button
                  id={`command-option-${command.id}`}
                  type="button"
                  role="option"
                  aria-selected={activeIndex === index}
                  className={
                    activeIndex === index ? "command-option--active" : ""
                  }
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectCommand(command)}
                >
                  <span
                    className={`command-icon${
                      command.id === "new-task"
                        ? " command-icon--orange"
                        : command.id === "research-brief"
                          ? " command-icon--teal"
                          : ""
                    }`}
                  >
                    <Icon size={16} />
                  </span>
                  <span>
                    <strong>{command.label}</strong>
                    <small>{command.hint}</small>
                  </span>
                  {command.shortcut ? (
                    <kbd>{command.shortcut}</kbd>
                  ) : (
                    <ArrowRight size={14} />
                  )}
                </button>
              </div>
            );
          })}
          {!paletteCommands.length && (
            <div className="command-empty">
              <Search size={17} />
              <span>No matching commands</span>
            </div>
          )}
        </div>
        <footer>
          <span>
            <Command size={12} /> K to open
          </span>
          <span>Up/down to navigate</span>
          <span>Enter to select</span>
        </footer>
      </div>
    </div>
  );
}
