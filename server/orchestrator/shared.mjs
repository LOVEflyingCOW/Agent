import { default as path } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_READY_TIMEOUT_MS = 10_000;

export const DEFAULT_SPECIALIST_TIMEOUT_MS = 180_000;

export const MAX_MODEL_TIMEOUT_MS = 300_000;

export const MAX_SPECIALIST_TIMEOUT_MS = 600_000;

export const MAX_SPECIALIST_OUTPUT_CHARS = 120_000;

export const MAX_MESSAGE_TEXT_CHARS = 24_000;

export const MAX_TOOL_RESULT_CHARS = 80_000;

export const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const workerPath = path.join(__dirname, "..", "agent-worker.mjs");

export const ROLE_MODEL_ENV = {
  researcher: "TANDEM_RESEARCHER_MODEL",
  coder: "TANDEM_CODER_MODEL",
  reviewer: "TANDEM_REVIEWER_MODEL",
  synthesizer: "TANDEM_SYNTHESIZER_MODEL",
};

export const WORKER_ENV_ALLOWLIST = new Set([
  "appdata",
  "comspec",
  "home",
  "lang",
  "lc_all",
  "localappdata",
  "node_env",
  "number_of_processors",
  "path",
  "pathext",
  "processor_architecture",
  "programdata",
  "programfiles",
  "systemroot",
  "temp",
  "tmp",
  "tmpdir",
  "tz",
  "userprofile",
  "windir",
  "tandem_worker_fault_role",
  "tandem_worker_tool_policy_fault_role",
]);

/** @type {Record<string, { name: string; tools: string[]; system: string[] }>} */
export const ROLE_CONFIGS = {
  researcher: {
    name: "Researcher",
    tools: ["repository_tree", "repository_search", "repository_read"],
    system: [
      "You are the researcher specialist in an isolated Tandem worker process.",
      "Inspect the repository before making claims. Build an evidence brief with concrete paths, observed behavior, constraints, and open questions.",
      "You may only inspect the repository. Do not propose or apply file changes.",
      "Your output is handed to the coder and reviewer, so prioritize facts that directly affect implementation and verification.",
    ],
  },
  coder: {
    name: "Coder",
    tools: [
      "repository_tree",
      "repository_search",
      "repository_read",
      "repository_propose",
    ],
    system: [
      "You are the coder specialist in an isolated Tandem worker process.",
      "Use the researcher's evidence to implement a focused, complete slice. Inspect files before proposing changes.",
      "Use repository_propose for every file change. A proposal is reviewed by a human and is not an applied change.",
      "Return a concise implementation report covering proposed files, decisions, and verification still needed.",
    ],
  },
  reviewer: {
    name: "Reviewer",
    tools: ["repository_tree", "repository_search", "repository_read"],
    system: [
      "You are the reviewer specialist in an isolated Tandem worker process.",
      "Independently inspect the relevant repository state and evaluate the coder's report and proposal.",
      "Look for correctness bugs, regressions, missing states, security risks, and test gaps.",
      "You may inspect but not edit. Give concrete findings and a clear ship or revise recommendation.",
    ],
  },
  synthesizer: {
    name: "Synthesizer",
    tools: [],
    system: [
      "You are the synthesizer specialist in an isolated Tandem worker process.",
      "Produce the final user-facing answer from the research, implementation, and review handoffs.",
      "Do not claim that a repository proposal was applied. State any remaining approval or verification requirement.",
      "Be concise, concrete, and honest about what was and was not completed. Never invent tool calls or process results.",
    ],
  },
};

export const SPECIALIST_DAG = [
  {
    id: "research",
    role: "researcher",
    title: "Inspect the repository and build an evidence brief",
  },
  {
    id: "implement",
    role: "coder",
    title: "Implement a focused reviewable change",
  },
  {
    id: "review",
    role: "reviewer",
    title: "Independently review correctness and regressions",
  },
  {
    id: "synthesize",
    role: "synthesizer",
    title: "Synthesize the verified final answer",
  },
];

export const specialistGraph = SPECIALIST_DAG.map((node) => ({
  ...node,
  tools: [...ROLE_CONFIGS[node.role].tools],
}));
