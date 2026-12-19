# Tandem Product Page Guide

This guide documents the primary product surfaces in Tandem Agent Workspace. Every page image includes numbered orange regions, and the legend directly below the image explains what each marked region does and the content visible in it.

The captures use the local demo workspace at a 1440-pixel viewport. They contain demonstration records rather than real customer data or credentials.

## How to Read the Diagrams

1. Match an orange number in the screenshot to the same number in the footer.
2. Use the legend in this Markdown file for a searchable version of the same explanation.
3. Read a section from the outer navigation shell toward the page-specific controls and content.
4. Treat empty, loading, and error states as evidence of the state shown, not proof that every deeper workflow has run.

## Coverage

The 22 annotated screenshots cover the main work surface, shared-context pages, execution and workflow pages, every settings tab, global overlays, authentication, and workspace-selection flows.

The guide does not claim a populated trace viewer or generated-output drawer. Those detail views require durable run or artifact records that were not present in the demo workspace; their parent execution surfaces are included.

| Section | Views |
| --- | ---: |
| Workspace and Live Work | 4 |
| Shared Context | 3 |
| Agents, Workers, and Workflows | 5 |
| Workspace Trust and Controls | 6 |
| Account Entry and Workspace Setup | 4 |

## Workspace and Live Work

The task surface and the overlays used while work is running.

### 01. Workspace and Tasks

The main task conversation, navigation, context controls, and composer.

![Annotated screenshot: Workspace and Tasks](annotated/01-workspace-tasks.png)

1. Sidebar navigation: switch between tasks, projects, agents, workers, workflows, and knowledge; recent tasks and account controls sit below.
2. Top bar: shows the active project and task, runtime chip, sharing, team-panel toggle, and account avatar.
3. Conversation heading: identifies the task and exposes conversation options.
4. Context row: changes project context and orchestration, inspects indexed sources, and checks project memory.
5. Conversation stream: contains the user objective, streamed team response, run status, and response feedback controls.
6. Composer: sends a new objective and selects Team, DAG, or Solo execution, workspace or knowledge context, and attachments.

### 02. Command Palette

The global action and navigation launcher opened with Ctrl+K.

![Annotated screenshot: Command Palette](annotated/16-command-palette.png)

1. Command palette: global search and action launcher over the current page.
2. Search input: filters actions and destinations; Escape closes the palette.
3. Grouped results: task actions, navigation destinations, and workspace settings.
4. Keyboard selection: the highlighted result can be activated without the mouse.

### 03. Live Team Panel

The in-task orchestration monitor for specialists, task steps, output, and approval policy.

![Annotated screenshot: Live Team Panel](annotated/17-live-team-panel.png)

1. Live team panel: opens from the Team control and runs alongside the task conversation.
2. Panel header: identifies live orchestration and exposes panel options.
3. Run health: completion percentage, task and specialist counts, live state, and specialist management.
4. Specialist list: each process worker's role, status, process identifier, and model-route variable.
5. Task plan: ordered task ownership and status from requirements through synthesis.
6. Approval footer: confirms that generated code changes require review and links to approval settings.

### 04. Account Menu

Identity, current workspace, and session exit controls.

![Annotated screenshot: Account Menu](annotated/18-account-menu.png)

1. Signed-in identity: display name, account email, and profile avatar.
2. Current workspace: the active data boundary and the owner's access level.
3. Session action: sign out of the HttpOnly-cookie-authenticated workspace.

## Shared Context

Projects and the knowledge sources that agents can retrieve, cite, and remember.

### 05. Projects

Shared project context, health metrics, project cards, and recently used knowledge.

![Annotated screenshot: Projects](annotated/02-projects.png)

1. Sidebar navigation: Projects is the active workspace section.
2. Page top bar: breadcrumb, search or command menu, and the New project action.
3. Page heading: explains that projects give agents shared files, decisions, and memory.
4. Portfolio summary: active projects, indexed files, and task-thread counts.
5. Project grid: status filter, project search, project cards, and the create-project card.
6. Recently used context: research, links, and project memory currently available to the team.

### 06. Create Project Dialog

A lightweight modal for naming a project and recording its initial goal.

![Annotated screenshot: Create Project Dialog](annotated/03-project-create-dialog.png)

1. Create-project modal: focused task surface shown over the Projects page.
2. Modal header: labels the shared-context action and provides the close control.
3. Project details: required project name and an optional goal or description.
4. Helper note: explains that files, links, and memory can be added after creation.
5. Action footer: cancel the modal or create the project once the name is valid.

### 07. Knowledge Library

Workspace-scoped retrieval sources, source filters, and the selected-source inspector.

![Annotated screenshot: Knowledge Library](annotated/09-knowledge.png)

1. Sidebar navigation: Knowledge is the active shared-context section.
2. Page top bar: breadcrumb, search, and Add knowledge actions.
3. Page heading: explains that sources are connected for agents to use, cite, and remember.
4. Index banner: confirms retrieval health and the number of searchable sources, with a file-upload action.
5. Library toolbar: searches the library and filters by all sources, documents, datasets, links, or images.
6. Source table: source name and size, owning context, update time, and indexing status.
7. Source inspector: selected-source type, metadata, retrieval behavior, scope, and removal control.

## Agents, Workers, and Workflows

The specialist team, distributed execution fleet, and durable automation surfaces.

### 08. Agent Team

The process-isolated specialist architecture and its task handoff model.

![Annotated screenshot: Agent Team](annotated/04-agent-team.png)

1. Sidebar navigation: Agent team is the active architecture view.
2. Page top bar: breadcrumb and access to runtime execution or trace views.
3. Architecture heading: describes four forked specialists coordinated by a parent.
4. View toolbar: switches between the execution contract and recorded traces.
5. Specialist cards: Researcher, Coder, Reviewer, and Synthesizer, including tools, model routes, and readiness.
6. Orchestration summary: the sequential DAG and the parent-owned worker security boundary.

### 09. Remote Workers

The distributed execution fleet and its current empty state.

![Annotated screenshot: Remote Workers](annotated/05-workers.png)

1. Sidebar navigation: Workers is the active fleet-health view.
2. Page top bar: breadcrumb, search, and worker refresh action.
3. Page heading: frames the worker page as distributed execution and trust management.
4. Fleet summary: online workers, stale leases, attested workers, and concurrent execution slots.
5. Empty fleet state: confirms that no remote workers are registered and explains how to extend the workspace.

### 10. Workflows

Automation inventory, workflow metrics, selected-workflow details, and suggested automation.

![Annotated screenshot: Workflows](annotated/06-workflows.png)

1. Sidebar navigation: Workflows is the active automation section.
2. Page top bar: breadcrumb, search, and the New workflow action.
3. Page heading: describes recurring, reviewable agent operations and runtime state.
4. Workflow metrics: configured workflows, average success, and automated-step counts.
5. Workflow filters: narrow the list by execution state.
6. Workflow list: trigger, last run, status, enable or disable actions, and editing controls.
7. Workflow inspector: the selected workflow's trigger, schedule, ordered steps, run, edit, and history actions.
8. Suggested automation: a one-click starting point for a recurring analytics review.

### 11. Workflow Run History

The durable run-record surface for the selected workflow.

![Annotated screenshot: Workflow Run History](annotated/07-workflow-history.png)

1. Run-history modal: opens from the selected workflow and preserves the workflow page behind it.
2. History header: identifies durable records and the current workflow.
3. Run list: would show durable execution attempts; the current empty state explains how to create the first record.

### 12. Workflow Editor

Editing the selected workflow's name, objective, trigger, cadence, steps, and enabled state.

![Annotated screenshot: Workflow Editor](annotated/08-workflow-editor.png)

1. Workflow editor modal: the complete create-or-update surface used by automations.
2. Editor header: states that this is an update operation and closes the dialog.
3. Workflow form: name, objective, trigger, schedule, one-step-per-line sequence, and enabled switch.
4. Action footer: discard edits or save the workflow.

## Workspace Trust and Controls

Owner-visible defaults, runtime policy, approvals, membership, audit activity, and usage.

### 13. Settings: General

Workspace defaults and stored-data controls.

![Annotated screenshot: Settings: General](annotated/10-settings-general.png)

1. Settings modal: owner-visible workspace controls.
2. Settings header: identifies the workspace-controls surface.
3. Settings navigation: General, Models and runtime, Approvals, Members, Activity, Usage, and Help.
4. General content: project-memory and citation defaults plus workspace-data actions.
5. Settings footer: communicates autosave and closes the modal.

### 14. Settings: Models and Runtime

The server-selected model provider and its capability limits.

![Annotated screenshot: Settings: Models and Runtime](annotated/11-settings-models-runtime.png)

1. Settings modal: the active tab changes the content pane while preserving the modal shell.
2. Settings header: page identity and close control.
3. Settings navigation: Models and runtime is selected.
4. Runtime content: provider, model, base URL, readiness, tool-calling, and vision support.
5. Settings footer: configuration is read-only here because credentials remain server-side.

### 15. Settings: Approvals

Execution policy for file changes, network tools, and production data.

![Annotated screenshot: Settings: Approvals](annotated/12-settings-approvals.png)

1. Settings modal: approval policy is a workspace-level execution boundary.
2. Settings header: page identity and close control.
3. Settings navigation: Approvals is selected.
4. Approval controls: review generated code, allow network tools, and restrict production database access.
5. Settings footer: autosave status and close action.

### 16. Settings: Members

Tenant membership and role assignment.

![Annotated screenshot: Settings: Members](annotated/13-settings-members.png)

1. Settings modal: membership management for the current workspace.
2. Settings header: page identity and close control.
3. Settings navigation: Members is selected.
4. Member controls: owner and viewer permissions, email and role fields, add action, and current members.
5. Settings footer: autosave status and close action.

### 17. Settings: Activity

Owner-visible audit records for durable workspace mutations.

![Annotated screenshot: Settings: Activity](annotated/14-settings-activity.png)

1. Settings modal: audit activity for the current tenant.
2. Settings header: page identity and close control.
3. Settings navigation: Activity is selected.
4. Activity log: resource action, object identifier, and timestamp for each durable mutation.
5. Settings footer: autosave status and close action.

### 18. Settings: Usage

Token and estimated-cost totals from completed runtime events.

![Annotated screenshot: Settings: Usage](annotated/15-settings-usage.png)

1. Settings modal: usage accounting for the current tenant.
2. Settings header: page identity and close control.
3. Settings navigation: Usage is selected.
4. Usage content: event count, input tokens, output tokens, estimated cost, and the empty accounting state.
5. Settings footer: autosave status and close action.

## Account Entry and Workspace Setup

Authentication plus tenant and workspace selection flows.

### 19. Sign In

The unauthenticated entry page for returning workspace members.

![Annotated screenshot: Sign In](annotated/19-sign-in.png)

1. Product story: positions Tandem around coordinated, reviewed work rather than a single chat box.
2. Brand lockup: product name and Agent workspace descriptor.
3. Capability narrative: multi-agent work, workspace access, durable tasks, workflows, and session security.
4. Authentication panel: a focused sign-in surface on the right.
5. Mode switch: move between sign in and account creation.
6. Sign-in form: email, password, and submit controls protected by server sessions and CSRF validation.

### 20. Create Account

Registration creates the first workspace automatically.

![Annotated screenshot: Create Account](annotated/20-create-account.png)

1. Product story: the same capability narrative remains visible during registration.
2. Brand lockup: Tandem Agent workspace.
3. Registration panel: explains that a workspace and starter project are created automatically.
4. Mode switch: Create account is selected.
5. Create-account form: display name, email, password, security note, and account-creation action.

### 21. Workspace Switcher

Switches the tenant data boundary or starts a new workspace.

![Annotated screenshot: Workspace Switcher](annotated/21-workspace-menu.png)

1. Popover heading: identifies Workspaces and explains that switching changes the session's data boundary.
2. Workspace list: the current workspace, its owner role, and the active-workspace marker.
3. Create workspace: opens the new-tenant dialog.

### 22. Create Workspace Dialog

Creates a new tenant boundary with its own membership and data scope.

![Annotated screenshot: Create Workspace Dialog](annotated/22-create-workspace-dialog.png)

1. Workspace-creation modal: a focused tenant-creation surface.
2. Modal header: identifies the new-workspace operation and provides the close action.
3. Workspace name field: creates the display name for the new tenant boundary.
4. Action footer: cancel or create the workspace.

## Regenerating the Annotations

Place the raw captures in a local `raw/` directory, run `annotate.ps1`, and then run `build-readme.ps1`. Raw captures and browser-measurement JSON files are intentionally not committed; the annotated PNGs and synchronized Markdown are the reviewable artifacts.
