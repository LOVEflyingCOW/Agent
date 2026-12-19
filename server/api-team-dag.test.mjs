import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ATTESTATION_PROTOCOL_VERSION,
  generateWorkerSigningKeyPair,
  signAttestationClaims,
} from "./attestation.mjs";
import { createTandemApi } from "./app.mjs";
import { generateTotpCode } from "./mfa.mjs";
import { requestChatCompletion, resolveProviderConfig } from "./provider.mjs";
import { buildLiveMessages, repositoryToolDefinitions } from "./runtime.mjs";
import { MetricsRegistry } from "./security.mjs";
import { writeSseEvent } from "./sse.mjs";

import {
  createFixture,
  workspaceHeaders,
  workspaceHeadersForClient,
  sessionHeaders,
  workspaceState,
  jsonRequest,
  workerRequest,
  registerTestUser,
  loginTestUser,
  createTestWorkspace,
  authenticationHeaders,
  readSetCookie,
  waitFor,
  closeServer,
  parseSse,
  readSseTimeline,
  sseData,
  fragmentedEventStreamResponse,
  delayedSseResponse,
  completionResponse,
  liveProviderEnvironment,
  teamChatPayload,
  dagTaskGraph,
  dagChat,
  teamChat,
  modelRequestRole,
  hasToolResult,
  processIsRunning,
} from "./api-test-support.mjs";
const workspaceA = "test-workspace-a";
const workspaceB = "test-workspace-b";


test("team runs four process-isolated specialists and persists their handoffs", async (t) => {
  let coderInput = "";
  const requestedModels = new Map();
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    requestedModels.set(role, body.model);
    if (role === "researcher") {
      if (!hasToolResult(body)) {
        return completionResponse(
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "research-tree-call",
                type: "function",
                function: {
                  name: "repository_tree",
                  arguments: "{}",
                },
              },
            ],
          },
          "tool_calls",
        );
      }
      return completionResponse({
        role: "assistant",
        content:
          "Researcher evidence: src/example.ts is the implementation file to inspect.",
      });
    }
    if (role === "coder") {
      coderInput = JSON.stringify(body.messages);
      return completionResponse({
        role: "assistant",
        content:
          "Coder report: no file change is required for this integration run.",
      });
    }
    if (role === "reviewer") {
      return completionResponse({
        role: "assistant",
        content:
          "Reviewer report: the implementation is reviewable and has no blocking issue.",
      });
    }
    if (role === "synthesizer") {
      return completionResponse({
        role: "assistant",
        content:
          "Final synthesis: research completed, implementation reviewed, and no proposal was applied.",
      });
    }
    throw new Error(`Unexpected specialist role in provider request: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      TANDEM_RESEARCHER_MODEL: "research-model",
      TANDEM_CODER_MODEL: "coding-model",
      TANDEM_REVIEWER_MODEL: "review-model",
      TANDEM_SYNTHESIZER_MODEL: "synthesis-model",
    },
    apiOptions: { fetchImpl },
  });

  const response = await teamChat(fixture);
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const done = events.find((event) => event.event === "done")?.data;
  const meta = events.find((event) => event.event === "meta")?.data;
  assert.equal(done?.status, "completed");
  assert.equal(done?.specialistCount, 4);
  assert.equal(done?.executionReceipt?.status, "answer_only");
  assert.equal(done?.executionReceipt?.filesChanged, 0);
  assert.equal(done?.executionReceipt?.proposalCount, 0);
  assert.equal(events.some((event) => event.event === "artifact"), false);
  assert.equal(meta?.orchestration, "process-isolated-dag");
  assert.deepEqual(meta?.specialistModels, {
    researcher: "research-model",
    coder: "coding-model",
    reviewer: "review-model",
    synthesizer: "synthesis-model",
  });

  const workingAgents = events
    .filter(
      (event) =>
        event.event === "agent" &&
        event.data.status === "working" &&
        Number.isInteger(event.data.pid),
    )
    .map((event) => event.data);
  assert.equal(workingAgents.length, 4);
  assert.equal(new Set(workingAgents.map((agent) => agent.pid)).size, 4);
  for (const agent of workingAgents) {
    assert.ok(agent.executionId);
    assert.ok(agent.pid > 0);
  }
  assert.match(coderInput, /Researcher evidence/);

  const handoffEvents = events.filter((event) => event.event === "handoff");
  assert.deepEqual(
    handoffEvents.map((event) => [
      event.data.producerRole,
      event.data.consumerRole,
    ]),
    [
      ["researcher", "coder"],
      ["coder", "reviewer"],
      ["reviewer", "synthesizer"],
    ],
  );

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  assert.equal(persisted.response.status, 200);
  assert.equal(persisted.body.status, "completed");
  assert.deepEqual(
    persisted.body.specialistExecutions.map((execution) => execution.role),
    ["researcher", "coder", "reviewer", "synthesizer"],
  );
  assert.deepEqual(
    persisted.body.specialistExecutions.map((execution) => execution.status),
    ["completed", "completed", "completed", "completed"],
  );
  assert.equal(
    new Set(
      persisted.body.specialistExecutions.map((execution) => execution.pid),
    ).size,
    4,
  );
  assert.equal(persisted.body.handoffs.length, 3);
  assert.deepEqual(
    persisted.body.specialistExecutions.map((execution) => execution.model),
    ["research-model", "coding-model", "review-model", "synthesis-model"],
  );
  assert.deepEqual(Object.fromEntries(requestedModels), {
    researcher: "research-model",
    coder: "coding-model",
    reviewer: "review-model",
    synthesizer: "synthesis-model",
  });
  assert.match(
    persisted.body.handoffs[0].payload.output,
    /Researcher evidence/,
  );
  assert.match(
    persisted.body.specialistExecutions[1].input,
    /Researcher evidence/,
  );
});

test("team chat exposes only completed repository proposals as review artifacts", async (t) => {
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role === "researcher") {
      return completionResponse({
        role: "assistant",
        content: "Researcher report: the game should be a self-contained HTML file.",
      });
    }
    if (role === "coder") {
      if (!hasToolResult(body)) {
        return completionResponse(
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "snake-proposal-call",
                type: "function",
                function: {
                  name: "repository_propose",
                  arguments: JSON.stringify({
                    path: "snake/index.html",
                    content:
                      "<!doctype html><title>Snake</title><canvas></canvas>\n",
                    title: "Snake game proposal",
                  }),
                },
              },
            ],
          },
          "tool_calls",
        );
      }
      return completionResponse({
        role: "assistant",
        content:
          "Coder report: the Snake game is available as a pending review proposal.",
      });
    }
    if (role === "reviewer") {
      return completionResponse({
        role: "assistant",
        content: "Reviewer report: the proposal is ready for human approval.",
      });
    }
    if (role === "synthesizer") {
      return completionResponse({
        role: "assistant",
        content:
          "The Snake game proposal is ready for approval. No repository file has been changed.",
      });
    }
    throw new Error(`Unexpected team proposal role: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const proposedFile = path.join(
    path.dirname(fixture.exampleFile),
    "..",
    "snake",
    "index.html",
  );

  const response = await teamChat(fixture);
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const done = events.find((event) => event.event === "done")?.data;
  const artifact = events.find((event) => event.event === "artifact")?.data;

  assert.equal(done?.executionReceipt?.status, "proposal_ready");
  assert.equal(done?.executionReceipt?.filesChanged, 0);
  assert.equal(done?.executionReceipt?.proposalCount, 1);
  assert.equal(artifact?.path, "snake/index.html");
  assert.equal(artifact?.title, "Snake game proposal");
  assert.equal(existsSync(proposedFile), false);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  assert.equal(persisted.response.status, 200);
  const proposalTrace = persisted.body.traces.find(
    (trace) => trace.name === "repository_propose",
  );
  assert.equal(proposalTrace?.status, "completed");
  assert.equal(proposalTrace?.result?.proposalId, artifact.proposalId);

  const proposal = await jsonRequest(
    fixture,
    `/api/repository/proposals/${artifact.proposalId}`,
    workspaceA,
  );
  assert.equal(proposal.response.status, 200);
  assert.equal(proposal.body.status, "pending");
  assert.equal(proposal.body.files[0].path, "snake/index.html");
});

test("DAG chat streams ordered workflow events and persists the graph", async (t) => {
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role === "researcher") {
      return completionResponse({
        role: "assistant",
        content: "DAG research found src/example.ts.",
      });
    }
    if (role === "synthesizer") {
      return delayedSseResponse(
        [
          sseData({ choices: [{ delta: { content: "DAG final " } }] }),
          sseData({ choices: [{ delta: { content: "answer." } }] }),
          sseData({
            choices: [{ delta: {}, finish_reason: "stop" }],
          }),
          "data: [DONE]\n\n",
        ],
        10,
      );
    }
    throw new Error(`Unexpected DAG role in provider request: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });

  const taskGraph = dagTaskGraph();
  const response = await dagChat(fixture, taskGraph);
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const plan = events.find((event) => event.event === "plan")?.data;
  const done = events.find((event) => event.event === "done")?.data;
  const workflowEvents = events
    .filter((event) => event.event === "workflow_event")
    .map((event) => event.data);

  assert.equal(meta?.orchestration, "durable-parallel-dag");
  assert.equal(meta?.topology, "dynamic");
  assert.equal(meta?.taskCount, 2);
  assert.equal(meta?.resumed, false);
  assert.deepEqual(
    plan?.tasks.map((task) => ({
      id: task.id,
      owner: task.owner,
      dependsOn: task.dependsOn,
    })),
    [
      { id: "research", owner: "researcher", dependsOn: [] },
      { id: "synthesize", owner: "synthesizer", dependsOn: ["research"] },
    ],
  );
  assert.ok(
    events.some(
      (event) => event.event === "agent" && event.data.id === "research",
    ),
  );
  assert.ok(
    events.some(
      (event) => event.event === "agent" && event.data.id === "synthesize",
    ),
  );
  assert.ok(
    events.some(
      (event) =>
        event.event === "task" &&
        event.data.key === "synthesize" &&
        event.data.status === "completed",
    ),
  );
  assert.equal(
    events
      .filter((event) => event.event === "token")
      .map((event) => event.data.text)
      .join(""),
    "DAG final answer.",
  );
  assert.equal(done?.status, "completed");
  assert.equal(done?.workflowId, meta.workflowId);
  assert.equal(done?.runId, meta.runId);
  assert.equal(done?.executionReceipt?.status, "answer_only");
  assert.equal(done?.executionReceipt?.filesChanged, 0);
  assert.equal(done?.executionReceipt?.proposalCount, 0);
  assert.equal(events.some((event) => event.event === "artifact"), false);
  assert.ok(workflowEvents.length >= 4);
  for (let index = 1; index < workflowEvents.length; index += 1) {
    assert.ok(
      workflowEvents[index].sequence > workflowEvents[index - 1].sequence,
      `workflow event ${index} must have a strictly increasing sequence`,
    );
  }
  assert.equal(workflowEvents.at(-1).sequence, done.eventSequence);
  assert.ok(workflowEvents.some((event) => event.type === "task.started"));
  assert.ok(workflowEvents.some((event) => event.type === "task.completed"));
  assert.ok(
    workflowEvents.some((event) => event.type === "workflow.completed"),
  );

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(persisted.response.status, 200);
  assert.equal(persisted.body.agentRunId, meta.runId);
  assert.equal(persisted.body.status, "completed");
  assert.equal(persisted.body.graph.key, taskGraph.key);
  assert.deepEqual(
    persisted.body.tasks.map((task) => ({
      key: task.key,
      role: task.role,
      status: task.status,
      dependsOn: task.dependsOn,
      attemptCount: task.attemptCount,
    })),
    [
      {
        key: "research",
        role: "researcher",
        status: "completed",
        dependsOn: [],
        attemptCount: 1,
      },
      {
        key: "synthesize",
        role: "synthesizer",
        status: "completed",
        dependsOn: ["research"],
        attemptCount: 1,
      },
    ],
  );
  assert.deepEqual(persisted.body.progress, {
    queued: 0,
    running: 0,
    completed: 2,
    failed: 0,
    cancelled: 0,
    total: 2,
  });
  assert.match(persisted.body.tasks[1].output.text, /DAG final answer/);

  const persistedHistory = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/events?after=0&limit=200`,
    workspaceA,
  );
  assert.equal(persistedHistory.response.status, 200);
  assert.ok(
    persistedHistory.body.events.some(
      (event) => event.type === "workflow.started",
    ),
  );
  const cursor = workflowEvents[0].sequence;
  const replay = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/events?after=${cursor}&limit=100`,
    workspaceA,
  );
  assert.equal(replay.response.status, 200);
  assert.equal(replay.body.after, cursor);
  assert.ok(replay.body.events.length > 0);
  assert.ok(replay.body.events.every((event) => event.sequence > cursor));
  assert.deepEqual(
    replay.body.events.map((event) => event.sequence),
    [...replay.body.events]
      .map((event) => event.sequence)
      .sort((left, right) => left - right),
  );
});

test("DAG chat persists a coder proposal and streams its artifact after the trace", async (t) => {
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role !== "coder") {
      throw new Error(`Unexpected DAG proposal role: ${role}`);
    }
    if (!hasToolResult(body)) {
      return completionResponse(
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "dag-proposal-call",
              type: "function",
              function: {
                name: "repository_propose",
                arguments: JSON.stringify({
                  path: "snake/index.html",
                  content:
                    "<!doctype html><title>DAG Snake</title><canvas></canvas>\n",
                  title: "DAG Snake proposal",
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
    }
    return completionResponse({
      role: "assistant",
      content:
        "The DAG coder prepared a durable proposal. Human approval is still required.",
    });
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const proposedFile = path.join(
    path.dirname(fixture.exampleFile),
    "..",
    "snake",
    "index.html",
  );
  const taskGraph = {
    key: "proposal-dag",
    name: "Proposal DAG",
    maxConcurrency: 1,
    nodes: [
      {
        key: "propose-game",
        role: "coder",
        title: "Prepare the Snake game proposal",
        dependsOn: [],
        maxAttempts: 1,
      },
    ],
    edges: [],
  };

  const response = await dagChat(fixture, taskGraph);
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const done = events.find((event) => event.event === "done")?.data;
  const artifact = events.find((event) => event.event === "artifact")?.data;

  assert.equal(done?.status, "completed");
  assert.equal(done?.executionReceipt?.status, "proposal_ready");
  assert.equal(done?.executionReceipt?.filesChanged, 0);
  assert.equal(done?.executionReceipt?.proposalCount, 1);
  assert.equal(done?.executionReceipt?.proposals[0].proposalId, artifact?.proposalId);
  assert.equal(artifact?.path, "snake/index.html");
  assert.equal(existsSync(proposedFile), false);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  assert.equal(persisted.response.status, 200);
  const proposalTrace = persisted.body.traces.find(
    (trace) => trace.name === "repository_propose",
  );
  assert.equal(proposalTrace?.status, "completed");
  assert.equal(proposalTrace?.result?.proposalId, artifact.proposalId);

  const workflow = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(workflow.response.status, 200);
  assert.equal(workflow.body.status, "completed");
  assert.equal(workflow.body.tasks[0].status, "completed");
  assert.match(workflow.body.tasks[0].output.text, /durable proposal/);

  const proposal = await jsonRequest(
    fixture,
    `/api/repository/proposals/${artifact.proposalId}`,
    workspaceA,
  );
  assert.equal(proposal.response.status, 200);
  assert.equal(proposal.body.status, "pending");
  assert.equal(proposal.body.files[0].path, "snake/index.html");
});

test("DAG chat rejects invalid request-level task graphs", async (t) => {
  const fixture = await createFixture(t);
  const baseGraph = () => ({
    key: "schema-validation",
    name: "Schema validation",
    maxConcurrency: 2,
    nodes: [
      {
        key: "research",
        role: "researcher",
        title: "Research the request",
        dependsOn: [],
      },
      {
        key: "synthesize",
        role: "synthesizer",
        title: "Synthesize the result",
        dependsOn: ["research"],
      },
    ],
    edges: [{ from: "research", to: "synthesize" }],
  });
  const cases = [
    {
      name: "duplicate node identifiers",
      path: "nodes.1.key",
      mutate(graph) {
        graph.nodes[1].key = "research";
      },
    },
    {
      name: "unknown dependency",
      path: "nodes.1.dependsOn.0",
      mutate(graph) {
        graph.nodes[1].dependsOn = ["missing"];
      },
    },
    {
      name: "dependency cycle",
      path: "nodes",
      mutate(graph) {
        graph.nodes[0].dependsOn = ["synthesize"];
        graph.edges = [];
      },
    },
    {
      name: "invalid role",
      path: "nodes.0.role",
      mutate(graph) {
        graph.nodes[0].role = "administrator";
      },
    },
    {
      name: "malformed edge",
      path: "edges.0",
      mutate(graph) {
        graph.edges = [{ from: "research" }];
      },
    },
    {
      name: "node count overflow",
      path: "nodes",
      mutate(graph) {
        graph.nodes = Array.from({ length: 33 }, (_, index) => ({
          key: `node-${index}`,
          role: "researcher",
          title: `Node ${index}`,
          dependsOn: [],
        }));
        graph.edges = [];
      },
    },
    {
      name: "node input overflow",
      path: "nodes.0.input",
      mutate(graph) {
        graph.nodes[0].input = { content: "x".repeat(120_001) };
      },
    },
    {
      name: "concurrency overflow",
      path: "maxConcurrency",
      mutate(graph) {
        graph.maxConcurrency = 9;
      },
    },
    {
      name: "timeout overflow",
      path: "nodes.0.timeoutMs",
      mutate(graph) {
        graph.nodes[0].timeoutMs = 600_001;
      },
    },
    {
      name: "unknown node field",
      path: "nodes.0",
      mutate(graph) {
        graph.nodes[0].shell = "rm -rf /";
      },
    },
  ];

  for (const testCase of cases) {
    const graph = baseGraph();
    testCase.mutate(graph);
    const response = await dagChat(fixture, graph);
    const body = await response.json();
    assert.equal(
      response.status,
      400,
      `${testCase.name} must fail at the HTTP boundary`,
    );
    assert.equal(body.error.code, "invalid_request");
    assert.ok(
      body.error.details.fields.some((field) =>
        field.path.startsWith(`options.taskGraph.${testCase.path}`),
      ),
      `${testCase.name} must report a path under ${testCase.path}`,
    );
  }
});

test("DAG resume HTTP replays after a cursor and completes a failed workflow", async (t) => {
  let failSynthesizer = true;
  let synthesizerCalls = 0;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role !== "synthesizer") {
      throw new Error(`Unexpected DAG resume role: ${role}`);
    }
    synthesizerCalls += 1;
    if (failSynthesizer) {
      throw new Error("Synthetic provider failure before resume.");
    }
    return delayedSseResponse(
      [
        sseData({ choices: [{ delta: { content: "Recovered " } }] }),
        sseData({ choices: [{ delta: { content: "answer." } }] }),
        sseData({
          choices: [{ delta: {}, finish_reason: "stop" }],
        }),
        "data: [DONE]\n\n",
      ],
      0,
    );
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const taskGraph = {
    key: "resume-http",
    name: "Resume HTTP coverage",
    maxConcurrency: 1,
    nodes: [
      {
        key: "synthesize",
        role: "synthesizer",
        title: "Synthesize the recovered result",
        dependsOn: [],
        maxAttempts: 1,
      },
    ],
    edges: [],
  };

  const firstResponse = await dagChat(fixture, taskGraph);
  assert.equal(firstResponse.status, 200);
  const firstEvents = parseSse(await firstResponse.text());
  const firstDone = firstEvents.find((event) => event.event === "done")?.data;
  const meta = firstEvents.find((event) => event.event === "meta")?.data;
  const failedAgent = firstEvents.find(
    (event) => event.event === "agent" && event.data.status === "failed",
  )?.data;
  assert.equal(firstDone?.status, "failed");
  assert.match(firstDone?.error, /required tasks failed/);
  assert.match(failedAgent?.error, /Synthetic provider failure/);
  assert.equal(synthesizerCalls, 1);

  const failed = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(failed.response.status, 200);
  assert.equal(failed.body.status, "failed");
  assert.equal(failed.body.tasks[0].status, "failed");
  assert.match(failed.body.tasks[0].error, /Synthetic provider failure/);
  const failedEvents = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/events?limit=200`,
    workspaceA,
  );
  const originalSequence = failedEvents.body.events.at(-1).sequence;

  const wrongRun = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/resume`,
    workspaceA,
    {
      method: "POST",
      body: {
        agentRunId: "00000000-0000-4000-8000-000000000000",
        after: 0,
      },
    },
  );
  assert.equal(wrongRun.response.status, 409);
  assert.equal(wrongRun.body.error.code, "conflict");
  const unchanged = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  const unchangedEvents = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}/events?limit=200`,
    workspaceA,
  );
  assert.equal(unchanged.body.status, "failed");
  assert.equal(unchanged.body.tasks[0].status, "failed");
  assert.equal(unchangedEvents.body.events.at(-1).sequence, originalSequence);

  failSynthesizer = false;
  const replayCursor = failedEvents.body.events[0].sequence;
  const resumedResponse = await fetch(
    `${fixture.baseUrl}/api/agent-workflows/${meta.workflowId}/resume`,
    {
      method: "POST",
      headers: {
        ...workspaceHeaders(fixture, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentRunId: meta.runId,
        after: replayCursor,
      }),
    },
  );
  assert.equal(resumedResponse.status, 200);
  const resumedEvents = parseSse(await resumedResponse.text());
  const resumedMeta = resumedEvents.find(
    (event) => event.event === "meta",
  )?.data;
  const resumedDone = resumedEvents.find(
    (event) => event.event === "done",
  )?.data;
  const replayed = resumedEvents
    .filter((event) => event.event === "workflow_event")
    .map((event) => event.data);
  assert.equal(resumedMeta?.resumed, true);
  assert.equal(resumedDone?.status, "completed");
  assert.equal(synthesizerCalls, 2);
  assert.ok(replayed.length > 0);
  assert.ok(replayed.every((event) => event.sequence > replayCursor));
  assert.ok(replayed.some((event) => event.type === "workflow.resumed"));
  assert.ok(replayed.some((event) => event.type === "workflow.completed"));
  assert.equal(
    resumedEvents
      .filter((event) => event.event === "token")
      .map((event) => event.data.text)
      .join(""),
    "Recovered answer.",
  );

  const completed = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(completed.body.status, "completed");
  assert.equal(completed.body.tasks[0].status, "completed");
  assert.equal(completed.body.tasks[0].attemptCount, 2);
});

test("DAG resume HTTP rejects live leases, demo mode, and viewers", async (t) => {
  const liveFixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: {
      fetchImpl: async () => {
        throw new Error("Provider must not run for guarded resume requests.");
      },
    },
  });
  const leased = liveFixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "leased-resume",
      name: "Leased resume",
      maxConcurrency: 1,
      nodes: [
        {
          key: "leased-task",
          role: "coder",
          title: "Hold a live lease",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const claim = liveFixture.api.workspaceStore.claimReadyAgentTask(
    workspaceA,
    leased.id,
    { workerId: "resume-guard-test", leaseSeconds: 60 },
  );
  assert.ok(claim?.attempt?.leaseToken);

  const leasedResponse = await jsonRequest(
    liveFixture,
    `/api/agent-workflows/${leased.id}/resume`,
    workspaceA,
    { method: "POST", body: { after: 0 } },
  );
  assert.equal(leasedResponse.response.status, 409);
  assert.match(leasedResponse.body.error.message, /live lease/i);
  assert.equal(
    liveFixture.api.workspaceStore.getAgentWorkflow(workspaceA, leased.id)
      .status,
    "running",
  );

  const viewerResponse = await fetch(
    `${liveFixture.baseUrl}/api/agent-workflows/${leased.id}/resume`,
    {
      method: "POST",
      headers: {
        ...liveFixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ after: 0 }),
    },
  );
  assert.equal(viewerResponse.status, 403);
  assert.equal((await viewerResponse.json()).error.code, "forbidden");

  const demoFixture = await createFixture(t);
  const demoWorkflow = demoFixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "demo-resume",
      name: "Demo resume",
      maxConcurrency: 1,
      nodes: [
        {
          key: "demo-task",
          role: "researcher",
          title: "Demo task",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const demoResponse = await jsonRequest(
    demoFixture,
    `/api/agent-workflows/${demoWorkflow.id}/resume`,
    workspaceA,
    { method: "POST", body: { after: 0 } },
  );
  assert.equal(demoResponse.response.status, 503);
  assert.equal(typeof demoResponse.body.error.message, "string");
});

test("streamed synthesizer output reaches SSE before provider completion", async (t) => {
  const finalText = "Final streamed answer.";
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const role = modelRequestRole(body);
    if (role === "researcher") {
      return completionResponse({
        role: "assistant",
        content: "Research complete.",
      });
    }
    if (role === "coder") {
      return completionResponse({
        role: "assistant",
        content: "Coder complete.",
      });
    }
    if (role === "reviewer") {
      return completionResponse({
        role: "assistant",
        content: "Review complete.",
      });
    }
    if (role === "synthesizer") {
      assert.equal(body.stream, true);
      return delayedSseResponse(
        [
          sseData({ choices: [{ delta: { content: "Final streamed " } }] }),
          sseData({ choices: [{ delta: { content: "answer." } }] }),
          sseData({
            choices: [{ delta: {}, finish_reason: "stop" }],
          }),
          "data: [DONE]\n\n",
        ],
        350,
      );
    }
    throw new Error(`Unexpected specialist role in provider request: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });

  const response = await teamChat(fixture);
  assert.equal(response.status, 200);
  const timeline = await readSseTimeline(response);
  const tokens = timeline.events
    .filter((event) => event.event === "token")
    .map((event) => event.data.text);
  assert.equal(tokens.join(""), finalText);
  assert.ok(timeline.firstTokenAt > 0);
  assert.ok(timeline.doneAt > 0);
  assert.ok(
    timeline.doneAt - timeline.firstTokenAt > 200,
    `Expected streaming to lead completion; token=${timeline.firstTokenAt}, done=${timeline.doneAt}`,
  );
  assert.equal(
    timeline.events.find((event) => event.event === "done")?.data.status,
    "completed",
  );
});

test("tool-free solo chat streams provider tokens before completion", async (t) => {
  let providerRequest = null;
  const fetchImpl = async (_url, options) => {
    providerRequest = JSON.parse(options.body);
    return delayedSseResponse(
      [
        sseData({ choices: [{ delta: { content: "Solo " } }] }),
        sseData({ choices: [{ delta: { content: "stream." } }] }),
        sseData({
          choices: [{ delta: {}, finish_reason: "stop" }],
        }),
        "data: [DONE]\n\n",
      ],
      350,
    );
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      conversationId: "solo-stream",
      message: "Stream a tool-free answer.",
      attachments: [],
      history: [],
      knowledge: [],
      options: { agentMode: "solo", contextMode: "none" },
      settings: {
        memory: false,
        citations: false,
        requireApproval: true,
        allowNetwork: false,
      },
    }),
  });

  assert.equal(response.status, 200);
  const timeline = await readSseTimeline(response);
  const tokens = timeline.events
    .filter((event) => event.event === "token")
    .map((event) => event.data.text);
  assert.equal(tokens.join(""), "Solo stream.");
  assert.equal(providerRequest?.stream, true);
  assert.equal(providerRequest?.tools, undefined);
  assert.ok(
    timeline.doneAt - timeline.firstTokenAt > 200,
    `Expected provider tokens to lead completion; token=${timeline.firstTokenAt}, done=${timeline.doneAt}`,
  );
});
