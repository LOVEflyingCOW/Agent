import {
  ArrowRight,
  Bot,
  BrainCircuit,
  Check,
  Code2,
  Cpu,
  GitBranch,
  Search,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { useState } from "react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import type { Agent } from "../types";
import { PageHeader } from "./PageHeader";

type AgentsViewProps = {
  agents: Agent[];
  onMenu: () => void;
  onCommand: () => void;
  onNotify: (message: string) => void;
};

type ExecutionContract = {
  sequence: string;
  input: string;
  tools: string[];
  authority: string;
  output: string;
};

const runtimeAgentIds = new Set([
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
]);

const executionContracts: Record<string, ExecutionContract> = {
  researcher: {
    sequence: "01",
    input: "User request, workspace context, history, and retrieved knowledge",
    tools: ["repository_tree", "repository_search", "repository_read"],
    authority: "Read-only repository inspection",
    output: "Evidence brief with concrete paths and open questions",
  },
  coder: {
    sequence: "02",
    input: "Original request plus the Researcher handoff",
    tools: [
      "repository_tree",
      "repository_search",
      "repository_read",
      "repository_propose",
    ],
    authority: "Read repository and create a human-reviewed file proposal",
    output: "Reviewable proposal plus an implementation report",
  },
  reviewer: {
    sequence: "03",
    input: "Original request plus Researcher and Coder handoffs",
    tools: ["repository_tree", "repository_search", "repository_read"],
    authority: "Independent read-only verification",
    output: "Findings, regression risks, test gaps, and a ship-or-revise call",
  },
  synthesizer: {
    sequence: "04",
    input: "All three upstream handoffs and the original request",
    tools: [],
    authority: "No repository access or tool execution",
    output: "Final user-facing answer with honest completion and approval status",
  },
};

export function AgentsView({
  agents,
  onMenu,
  onCommand,
  onNotify,
}: AgentsViewProps) {
  const [query, setQuery] = useState("");
  const [selectedAgent, setSelectedAgent] = useState<Agent | null>(null);
  const runtimeAgents = agents.filter((agent) => runtimeAgentIds.has(agent.id));
  const normalizedQuery = query.trim().toLowerCase();
  const visibleAgents = normalizedQuery
    ? runtimeAgents.filter((agent) =>
        [agent.name, agent.role, agent.description, ...agent.specialty]
          .join(" ")
          .toLowerCase()
          .includes(normalizedQuery),
      )
    : runtimeAgents;
  const selectedContract = selectedAgent
    ? executionContracts[selectedAgent.id]
    : null;
  const { dialogRef, handleDialogKeyDown } = useDialogFocus({
    open: Boolean(selectedAgent),
    onClose: () => setSelectedAgent(null),
  });

  return (
    <section className="page-view agents-view">
      <PageHeader
        section="Runtime architecture"
        title="Execution graph"
        onMenu={onMenu}
        onCommand={onCommand}
      />

      <div className="page-scroll">
        <div className="page-container">
          <div className="page-title-row agents-title-row">
            <div>
              <span className="eyebrow">Process-isolated division of labor</span>
              <h1>Four forked specialists</h1>
              <p>
                A bounded sequential DAG: each stage runs in a fresh child
                process, receives the prior handoff, and returns control to the
                parent.
              </p>
            </div>
            <div className="team-summary-card">
              <div className="avatar-stack avatar-stack--large">
                {runtimeAgents.map((agent) => (
                  <span key={agent.id} style={{ background: agent.color }}>
                    {agent.name.slice(0, 1)}
                  </span>
                ))}
              </div>
              <div>
                <strong>4 child processes</strong>
                <small>1 parent lifecycle controller · 3 handoffs</small>
              </div>
              <span className="team-ready">
                <span />
                DAG ready
              </span>
            </div>
          </div>

          <div className="agent-toolbar">
            <div className="page-search">
              <Search size={15} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Find a process"
                aria-label="Find a process"
              />
            </div>
            <div className="view-toggle">
              <button className="active">
                <GitBranch size={14} />
                Execution
              </button>
              <button onClick={() => onNotify("Open Workflows to inspect persisted traces.")}>
                Traces
              </button>
            </div>
          </div>

          <div className="agent-grid">
            {visibleAgents.map((agent, index) => {
              const contract = executionContracts[agent.id];
              return (
                <article className="agent-card" key={agent.id}>
                  <span
                    className="agent-card__accent"
                    style={{ background: agent.color }}
                  />
                  <header>
                    <span
                      className="agent-card__avatar"
                      style={{ background: agent.color }}
                    >
                      {agent.name.slice(0, 1)}
                      <span className={`agent-state agent-state--${agent.status}`} />
                    </span>
                    <div>
                      <strong>{agent.name}</strong>
                      <span>
                        {contract?.sequence || String(index + 1).padStart(2, "0")} ·{" "}
                        {agent.role}
                      </span>
                    </div>
                  </header>
                  <p>{agent.description}</p>
                  <div className="agent-specialties">
                    {agent.specialty.map((item) => (
                      <span key={item}>{item}</span>
                    ))}
                  </div>
                  <div className="agent-model-route" title={agent.model}>
                    <Cpu size={12} />
                    <span>Model</span>
                    <strong>{agent.model}</strong>
                  </div>
                  <div className="agent-card__meta">
                    <span>
                      <Cpu size={14} />
                      {agent.pid ? `PID ${agent.pid}` : "Fresh fork per run"}
                    </span>
                    <span className="agent-card__status">
                      <span />
                      {agent.status === "working"
                        ? "Running"
                        : agent.status === "queued"
                          ? "Queued"
                          : "Ready"}
                    </span>
                  </div>
                  <button
                    className="agent-card__action"
                    onClick={() => setSelectedAgent(agent)}
                  >
                    View execution contract
                    <ArrowRight size={14} />
                  </button>
                </article>
              );
            })}
          </div>

          {!visibleAgents.length && (
            <div className="agent-empty-state">
              <Search size={18} />
              <strong>No process matches “{query.trim()}”</strong>
              <span>The executable graph contains four fixed specialist roles.</span>
            </div>
          )}

          <div className="orchestration-grid">
            <article className="policy-card">
              <header>
                <div className="section-icon section-icon--orange">
                  <GitBranch size={17} />
                </div>
                <div>
                  <strong>Sequential process DAG</strong>
                  <span>One handoff boundary between each stage</span>
                </div>
              </header>
              <div className="routing-flow routing-flow--runtime">
                <span className="routing-node">
                  <Bot size={15} /> Parent
                </span>
                <ArrowRight size={14} />
                <span className="routing-node">
                  <BrainCircuit size={15} /> Researcher
                </span>
                <ArrowRight size={14} />
                <span className="routing-node">
                  <Code2 size={15} /> Coder
                </span>
                <ArrowRight size={14} />
                <span className="routing-node">
                  <ShieldCheck size={15} /> Reviewer
                </span>
                <ArrowRight size={14} />
                <span className="routing-node">
                  <Sparkles size={15} /> Synthesis
                </span>
              </div>
              <p>
                The parent creates each worker, mediates model and tool requests,
                persists execution records, and terminates the full process tree
                on cancellation or failure.
              </p>
            </article>
            <article className="policy-card">
              <header>
                <div className="section-icon section-icon--teal">
                  <ShieldCheck size={17} />
                </div>
                <div>
                  <strong>Worker boundary</strong>
                  <span>Capability isolation enforced by the parent</span>
                </div>
              </header>
              <div className="guardrail-list">
                <span>
                  <Check size={13} /> No provider credentials in workers
                </span>
                <span>
                  <Check size={13} /> No repository objects in workers
                </span>
                <span>
                  <Check size={13} /> No direct database access
                </span>
                <span>
                  <Check size={13} /> Parent authorizes every tool call
                </span>
              </div>
              <div className="agent-contract-summary">
                <Wrench size={13} />
                Workers receive only allowed tool names and request-scoped IPC.
              </div>
            </article>
          </div>
        </div>
      </div>

      {selectedAgent && selectedContract && (
        <div className="modal-backdrop" onMouseDown={() => setSelectedAgent(null)}>
          <div
            ref={dialogRef}
            className="modal create-agent-modal execution-contract-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="execution-contract-title"
            tabIndex={-1}
            onKeyDown={handleDialogKeyDown}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <span className="eyebrow">
                  Process {selectedContract.sequence}
                </span>
                <h2 id="execution-contract-title">
                  {selectedAgent.name} contract
                </h2>
              </div>
              <button
                className="icon-button"
                onClick={() => setSelectedAgent(null)}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </header>
            <div className="execution-contract-note">
              <Cpu size={16} />
              A fresh child process is forked for this stage. The PID appears only
              after execution starts.
            </div>
            <div className="execution-contract-grid">
              <div>
                <span>Input</span>
                <strong>{selectedContract.input}</strong>
              </div>
              <div>
                <span>Authority</span>
                <strong>{selectedContract.authority}</strong>
              </div>
              <div>
                <span>Allowed tools</span>
                <strong>
                  {selectedContract.tools.length
                    ? selectedContract.tools.join(", ")
                    : "None"}
                </strong>
              </div>
              <div>
                <span>Model</span>
                <strong>{selectedAgent.model}</strong>
              </div>
              <div>
                <span>Output</span>
                <strong>{selectedContract.output}</strong>
              </div>
            </div>
            <div className="modal-actions">
              <button
                className="primary-button"
                onClick={() => setSelectedAgent(null)}
              >
                Close contract
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
