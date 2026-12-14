import type {
  Agent,
  Conversation,
  LibraryItem,
  Message,
  Project,
  Task,
  Workflow,
} from "./types";

export const initialAgents: Agent[] = [
  {
    id: "coordinator",
    name: "Coordinator",
    role: "Coordinator",
    description:
      "Owns run lifecycle, authorization, persistence, streaming, and cleanup. It does not act as a fourth prompt persona.",
    color: "#f97316",
    status: "done",
    model: "Parent process",
    specialty: ["Lifecycle", "Authorization", "Persistence"],
  },
  {
    id: "researcher",
    name: "Researcher",
    role: "Evidence worker",
    description:
      "Runs in a fresh child process and builds a repository evidence brief using read-only tools.",
    color: "#0d9488",
    status: "done",
    model: "TANDEM_RESEARCHER_MODEL",
    specialty: ["repository_tree", "repository_search", "repository_read"],
  },
  {
    id: "coder",
    name: "Coder",
    role: "Implementation worker",
    description:
      "Runs in its own child process and turns research evidence into a reviewable file proposal.",
    color: "#2563eb",
    status: "done",
    model: "TANDEM_CODER_MODEL",
    specialty: [
      "repository_tree",
      "repository_search",
      "repository_read",
      "repository_propose",
    ],
  },
  {
    id: "reviewer",
    name: "Reviewer",
    role: "Verification worker",
    description:
      "Runs independently in another child process and checks correctness, regressions, security, and test gaps.",
    color: "#16a34a",
    status: "done",
    model: "TANDEM_REVIEWER_MODEL",
    specialty: ["repository_tree", "repository_search", "repository_read"],
  },
  {
    id: "synthesizer",
    name: "Synthesizer",
    role: "Final-answer worker",
    description:
      "Runs in a final child process and reconciles the three upstream handoffs into the user-facing answer.",
    color: "#b45309",
    status: "done",
    model: "TANDEM_SYNTHESIZER_MODEL",
    specialty: ["No repository tools", "Handoff synthesis", "Final answer"],
  },
];

export const initialTasks: Task[] = [
  { id: "scope", title: "Scope requirements", owner: "coordinator", status: "done" },
  { id: "inspect", title: "Inspect project context", owner: "researcher", status: "done" },
  { id: "implement", title: "Implement workspace changes", owner: "coder", status: "done" },
  { id: "verify", title: "Review behavior and tests", owner: "reviewer", status: "done" },
  { id: "synthesize", title: "Synthesize the verified result", owner: "synthesizer", status: "done" },
];

export const initialMessages: Message[] = [
  {
    id: "intro-user",
    role: "user",
    content:
      "Build a production-ready analytics dashboard for our onboarding funnel. I need the overview, activation drop-off, and an implementation plan the team can start today.",
    createdAt: "09:41",
  },
  {
    id: "intro-assistant",
    role: "assistant",
    content: `## Dashboard scope

I mapped the brief into an implementation slice the team can review today:

- **Overview:** activation rate, time-to-value, and a seven-day trend.
- **Drop-off:** stage-by-stage funnel with segment filtering.
- **Diagnosis:** anomalies surfaced in plain language, not just charts.
- **Implementation:** typed data contracts first, then the overview, then drill-downs.

The engineering pass favors a compact layout with stable chart dimensions and a clear empty state. I also added a focused review checklist for mobile overflow and color contrast.`,
    createdAt: "09:44",
    artifact: {
      title: "Analytics overview",
      path: "src/features/analytics/InsightBoard.tsx",
      additions: 218,
      deletions: 14,
    },
  },
];

export const initialConversations: Conversation[] = [
  {
    id: "analytics-dashboard",
    title: "Analytics dashboard",
    projectId: "atlas",
    createdAt: "09:41",
    updatedAt: "Active now",
    messages: initialMessages,
    tasks: initialTasks,
  },
  {
    id: "onboarding-plan",
    title: "Onboarding experiment plan",
    projectId: "northstar",
    createdAt: "Yesterday",
    updatedAt: "Yesterday",
    messages: [
      {
        id: "onboarding-user",
        role: "user",
        content:
          "Turn the onboarding interview notes into three experiment candidates with success metrics.",
        createdAt: "14:12",
      },
      {
        id: "onboarding-assistant",
        role: "assistant",
        content:
          "## Experiment shortlist\n\n1. Replace the setup checklist with a guided first-value path.\n2. Add progress feedback after each activation event.\n3. Test a smaller default template set for first-time teams.\n\nEach experiment has a primary activation metric and a guardrail for week-one retention.",
        createdAt: "14:15",
      },
    ],
    tasks: [
      { id: "scope", title: "Clarify the objective", owner: "coordinator", status: "done" },
      { id: "research", title: "Collect supporting context", owner: "researcher", status: "done" },
      { id: "synthesize", title: "Synthesize recommendations", owner: "coordinator", status: "done" },
      { id: "review", title: "Stress-test the answer", owner: "reviewer", status: "done" },
    ],
  },
  {
    id: "pricing-review",
    title: "Pricing page review",
    projectId: "launch",
    createdAt: "Nov 29",
    updatedAt: "Nov 29",
    messages: [
      {
        id: "pricing-user",
        role: "user",
        content: "Review the pricing page copy for clarity and mobile hierarchy.",
        createdAt: "11:03",
      },
      {
        id: "pricing-assistant",
        role: "assistant",
        content:
          "## Review direction\n\nThe plan comparison is doing too much work above the fold. Lead with the buying decision, shorten the feature matrix, and move implementation details into a secondary comparison block.",
        createdAt: "11:06",
      },
    ],
    tasks: [
      { id: "scope", title: "Scope requirements", owner: "coordinator", status: "done" },
      { id: "inspect", title: "Inspect project context", owner: "researcher", status: "done" },
      { id: "implement", title: "Implement workspace changes", owner: "coder", status: "done" },
      { id: "verify", title: "Review behavior and tests", owner: "reviewer", status: "done" },
    ],
  },
];

export const initialWorkflows: Workflow[] = [
  {
    id: "weekly-insight",
    name: "Weekly product pulse",
    description:
      "Turns available product and support context into an approval-ready executive brief.",
    trigger: "Manual start",
    cadence: "Runs on demand",
    enabled: true,
    steps: [
      "Inspect the available product context",
      "Cluster feedback by theme",
      "Draft a concise executive brief",
      "Prepare an approval-ready summary",
    ],
    accent: "#f97316",
  },
  {
    id: "release-review",
    name: "Release readiness",
    description:
      "Inspects repository context and prepares reviewable rollout notes.",
    trigger: "Manual start",
    cadence: "Runs on demand",
    enabled: true,
    steps: [
      "Inspect the release diff",
      "Identify focused regression checks",
      "Summarize risk and rollout notes",
      "Request approval",
    ],
    accent: "#2563eb",
  },
  {
    id: "support-triage",
    name: "Support triage",
    description:
      "Classifies urgent conversations, finds known issues, and drafts cited responses.",
    trigger: "Manual start",
    cadence: "Runs on demand",
    enabled: false,
    steps: [
      "Classify severity and intent",
      "Search known issues and docs",
      "Draft a response with citations",
      "Assign an owner",
    ],
    accent: "#0d9488",
  },
];

export const projects: Project[] = [
  {
    id: "atlas",
    name: "Atlas product analytics",
    description: "Activation funnel, retention signals, and product health.",
    color: "#f97316",
    updatedAt: "Active now",
    files: 42,
    members: 4,
    status: "active",
  },
  {
    id: "northstar",
    name: "Northstar onboarding",
    description: "Onboarding redesign research and implementation notes.",
    color: "#2563eb",
    updatedAt: "2h ago",
    files: 18,
    members: 3,
    status: "active",
  },
  {
    id: "launch",
    name: "Spring launch",
    description: "Release operations, messaging, and go-to-market checklist.",
    color: "#0d9488",
    updatedAt: "Yesterday",
    files: 27,
    members: 5,
    status: "active",
  },
  {
    id: "archive",
    name: "Q1 experiments",
    description: "Completed growth experiments and readouts.",
    color: "#64748b",
    updatedAt: "Nov 18",
    files: 61,
    members: 4,
    status: "paused",
  },
];

export const libraryItems: LibraryItem[] = [
  {
    id: "lib-1",
    name: "Activation research synthesis",
    type: "document",
    source: "Atlas product analytics",
    updatedAt: "8 min ago",
    indexed: true,
    size: "2.4 MB",
    content: `Activation research synthesis

The onboarding funnel loses the most users between workspace creation and the first successful import. Interview participants understood the product's purpose, but they did not know which setup action created value first.

Recommendations:
- Replace the setup checklist with a guided path to one completed import.
- Show a progress marker after the workspace is created and after the first source is indexed.
- Keep the activation definition to: a new workspace completes one import and opens the generated insight within seven days.
- Track time-to-value as the median elapsed time between signup and the first successful insight.

Guardrail metrics:
- Week-one retained workspaces.
- Support conversations tagged setup or import.
- Error rate on the first import attempt.`,
  },
  {
    id: "lib-2",
    name: "Q4 onboarding interviews",
    type: "dataset",
    source: "Northstar onboarding",
    updatedAt: "1h ago",
    indexed: true,
    size: "842 KB",
    content: `Q4 onboarding interview notes

Participants: eight new workspace owners across small teams and independent operators.

Common observations:
- People expected the product to suggest a useful first template instead of presenting an empty workspace.
- Several participants completed setup steps without understanding why each step mattered.
- Import errors were the strongest source of frustration because the next action was unclear.
- Users valued an explicit preview of what the imported data would enable.

Experiment candidates:
1. Guided first-value path that ends at a working dashboard.
2. Smaller first-time template collection ordered by the user's stated goal.
3. Import preview with row counts, detected fields, and a recovery action for malformed files.

Primary metric: percentage of new workspaces that complete an import and open an insight within seven days.`,
  },
  {
    id: "lib-3",
    name: "Analytics event taxonomy",
    type: "link",
    source: "engineering.notion.site",
    updatedAt: "Yesterday",
    indexed: true,
    size: "Web",
    content: `Analytics event taxonomy

Core activation events:
- workspace_created
- source_import_started
- source_import_completed
- insight_opened

Recommended properties:
- workspace_id
- plan_tier
- source_type
- import_attempt_number
- elapsed_seconds_since_workspace_created
- error_code

Event rules:
- source_import_completed is emitted only after the source is readable by the analysis layer.
- insight_opened includes the insight type and whether it was generated automatically.
- Do not include email addresses, imported row contents, filenames, or free-text support notes in analytics properties.

Funnel definition:
workspace_created -> source_import_started -> source_import_completed -> insight_opened.`,
  },
  {
    id: "lib-4",
    name: "Funnel workshop board",
    type: "image",
    source: "Product research",
    updatedAt: "2d ago",
    indexed: false,
    size: "4.1 MB",
  },
  {
    id: "lib-5",
    name: "Customer support export",
    type: "dataset",
    source: "Support triage workflow",
    updatedAt: "3d ago",
    indexed: true,
    size: "12.8 MB",
    content: `Customer support export summary

Highest-volume themes from the latest support window:
- Import validation errors: 34 percent of setup-related tickets.
- Users cannot tell whether an import is still running: 21 percent.
- Requested CSV templates: 17 percent.
- Dashboard appears empty after import: 12 percent.
- Permissions questions for shared workspaces: 9 percent.

Known issue:
Several users retry an import after a validation error because the interface does not preserve the previous error details. The retry creates duplicate source records in a small number of workspaces.

Suggested response for triage:
Confirm the detected validation error, provide the CSV template when relevant, and avoid asking the customer to retry until duplicate-source cleanup is complete.`,
  },
];

export const defaultSettings = {
  memory: true,
  citations: true,
  requireApproval: true,
  allowNetwork: true,
};
