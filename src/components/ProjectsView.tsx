import {
  ArrowRight,
  BookOpen,
  Bot,
  Calendar,
  ChevronDown,
  Clock3,
  FileText,
  FolderKanban,
  MoreHorizontal,
  Plus,
  Search,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { useState } from "react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import type { Conversation, Project } from "../types";
import { PageHeader } from "./PageHeader";

type ProjectsViewProps = {
  projects: Project[];
  conversations: Conversation[];
  canMutate: boolean;
  onAddProject: (project: Project) => void;
  onOpenProject: (projectId: string) => void;
  onMenu: () => void;
  onCommand: () => void;
  onNotify: (message: string) => void;
};

export function ProjectsView({
  projects,
  conversations,
  canMutate,
  onAddProject,
  onOpenProject,
  onMenu,
  onCommand,
  onNotify,
}: ProjectsViewProps) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [query, setQuery] = useState("");
  const { dialogRef, handleDialogKeyDown } = useDialogFocus({
    open: creating && canMutate,
    onClose: () => setCreating(false),
  });
  const [statusFilter, setStatusFilter] = useState<"active" | "paused" | "all">(
    "active",
  );
  const activeProjects = projects.filter((project) => project.status === "active");
  const filteredProjects = projects.filter((project) => {
    const matchesQuery = `${project.name} ${project.description}`
      .toLowerCase()
      .includes(query.trim().toLowerCase());
    const matchesStatus =
      statusFilter === "all" || project.status === statusFilter;
    return matchesQuery && matchesStatus;
  });
  const cycleStatusFilter = () => {
    setStatusFilter((current) =>
      current === "active" ? "paused" : current === "paused" ? "all" : "active",
    );
  };

  const createProject = () => {
    if (!name.trim()) return;
    onAddProject({
      id: crypto.randomUUID(),
      name: name.trim(),
      description: description.trim() || "A shared context space for agent work.",
      color: "#0d9488",
      updatedAt: "Created now",
      files: 0,
      members: 1,
      status: "active",
    });
    setName("");
    setDescription("");
    setCreating(false);
    onNotify("Project created");
  };

  return (
    <section className="page-view projects-view">
      <PageHeader
        section="Workspace"
        title="Projects"
        readOnly={!canMutate}
        onMenu={onMenu}
        onCommand={onCommand}
        actions={canMutate ? (
          <button className="primary-button" onClick={() => setCreating(true)}>
            <Plus size={16} />
            New project
          </button>
        ) : undefined}
      />
      <div className="page-scroll">
        <div className="page-container">
          <div className="page-title-row">
            <div>
              <span className="eyebrow">Shared context</span>
              <h1>Projects</h1>
              <p>Give every agent the files, decisions, and memory for the work.</p>
            </div>
            <button className="quiet-button" onClick={cycleStatusFilter}>
              {statusFilter === "active"
                ? "Active"
                : statusFilter === "paused"
                  ? "Paused"
                  : "All projects"}
              <ChevronDown size={13} />
            </button>
          </div>

          <div className="project-overview">
            <div>
              <span className="overview-icon"><FolderKanban size={18} /></span>
              <span>
                <strong>{activeProjects.length}</strong>
                <small>Active projects</small>
              </span>
            </div>
            <div>
              <span className="overview-icon overview-icon--teal"><FileText size={18} /></span>
              <span>
                <strong>{projects.reduce((total, project) => total + project.files, 0)}</strong>
                <small>Indexed files</small>
              </span>
            </div>
            <div>
              <span className="overview-icon overview-icon--blue"><Bot size={18} /></span>
              <span>
                <strong>{conversations.length}</strong>
                <small>Task threads</small>
              </span>
            </div>
            <div className="project-search-wrap">
              <Search size={15} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Find a project"
                aria-label="Find a project"
              />
            </div>
          </div>

          <div className="project-grid">
            {filteredProjects.map((project) => (
              <article className="project-card" key={project.id}>
                <header>
                  <span className="project-mark" style={{ background: project.color }}>
                    {project.name.slice(0, 1)}
                  </span>
                  <button
                    className="icon-button"
                    aria-label={`Options for ${project.name}`}
                    disabled={!canMutate}
                  >
                    <MoreHorizontal size={17} />
                  </button>
                </header>
                <button
                  className="project-card__body"
                  onClick={() => onOpenProject(project.id)}
                >
                  <h2>{project.name}</h2>
                  <p>{project.description}</p>
                </button>
                <div className="project-card__meta">
                  <span><FileText size={13} /> {project.files} files</span>
                  <span><Users size={13} /> {project.members} members</span>
                </div>
                <footer>
                  <span><Clock3 size={13} /> {project.updatedAt}</span>
                  <button onClick={() => onOpenProject(project.id)}>
                    Open
                    <ArrowRight size={13} />
                  </button>
                </footer>
              </article>
            ))}
            {canMutate && (
              <button className="project-add-card" onClick={() => setCreating(true)}>
                <span><Plus size={21} /></span>
                <strong>Create a project</strong>
                <small>Start with a goal or import existing context</small>
              </button>
            )}
          </div>
          {!filteredProjects.length && (
            <div className="empty-list project-empty">
              <Search size={20} />
              <strong>No projects found</strong>
              <span>Change the search or status filter to see more projects.</span>
            </div>
          )}

          <div className="recent-context">
            <div className="section-title-row">
              <div>
                <h2>Recently used context</h2>
                <p>Files and decisions your team is actively using.</p>
              </div>
              <button className="quiet-button" onClick={() => onNotify("Context library opened")}>
                View all
                <ArrowRight size={14} />
              </button>
            </div>
            <div className="context-list">
              <div>
                <span className="context-doc context-doc--orange"><BookOpen size={17} /></span>
                <span><strong>Activation research synthesis</strong><small>Atlas product analytics · Indexed 8 min ago</small></span>
                <span className="context-tag">Research</span>
              </div>
              <div>
                <span className="context-doc context-doc--blue"><FileText size={17} /></span>
                <span><strong>Analytics event taxonomy</strong><small>Linked from engineering.notion.site</small></span>
                <span className="context-tag">Reference</span>
              </div>
              <div>
                <span className="context-doc context-doc--teal"><Sparkles size={17} /></span>
                <span><strong>Dashboard decisions</strong><small>Project memory · 14 decisions captured</small></span>
                <span className="context-tag">Memory</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {creating && canMutate && (
        <div className="modal-backdrop" onMouseDown={() => setCreating(false)}>
          <div
            ref={dialogRef}
            className="modal create-agent-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-project-title"
            tabIndex={-1}
            onKeyDown={handleDialogKeyDown}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <span className="eyebrow">New shared context</span>
                <h2 id="create-project-title">Create a project</h2>
              </div>
              <button className="icon-button" onClick={() => setCreating(false)} aria-label="Close">
                <X size={18} />
              </button>
            </header>
            <label>
              <span>Project name</span>
              <input
                data-autofocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Mobile onboarding"
              />
            </label>
            <label>
              <span>Goal or description</span>
              <textarea
                rows={3}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What should the team know about this work?"
              />
            </label>
            <div className="modal-note">
              <Calendar size={16} />
              You can add files, links, and project memory after creating it.
            </div>
            <div className="modal-actions">
              <button className="quiet-button" onClick={() => setCreating(false)}>Cancel</button>
              <button className="primary-button" disabled={!name.trim()} onClick={createProject}>
                Create project
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
