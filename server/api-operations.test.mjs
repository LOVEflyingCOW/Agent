import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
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


test("startup recovery closes interrupted workflow, agent, step, and tool records", async (t) => {
  const fixture = await createFixture(t);
  const store = fixture.api.workspaceStore;
  const agentRun = store.createAgentRun(workspaceA, {
    conversationId: "recovery-conversation",
    mode: "demo",
    provider: "demo",
    model: "Tandem orchestrator",
    input: "Recover this interrupted run.",
  });
  const workflowRun = store.createWorkflowRun(workspaceA, {
    workflowId: "recovery-workflow",
    workflowName: "Recovery workflow",
    trigger: "restart test",
    steps: ["Already complete", "Still queued", "Still running"],
    agentRunId: agentRun.id,
  });
  store.updateWorkflowStep(workspaceA, workflowRun.id, 0, "done");
  store.updateWorkflowStep(workspaceA, workflowRun.id, 2, "running");
  store.recordToolStart(workspaceA, agentRun.id, {
    callId: "recovery-tool-call",
    name: "repository_tree",
    sequence: 1,
    arguments: { depth: 2 },
  });

  await fixture.restart();

  const recoveredAgent = await jsonRequest(
    fixture,
    `/api/agent-runs/${agentRun.id}`,
    workspaceA,
  );
  assert.equal(recoveredAgent.response.status, 200);
  assert.equal(recoveredAgent.body.status, "cancelled");
  assert.match(recoveredAgent.body.error, /restart/i);
  assert.equal(recoveredAgent.body.completedAt !== null, true);
  assert.equal(recoveredAgent.body.traces.length, 1);
  assert.equal(recoveredAgent.body.traces[0].status, "failed");
  assert.match(recoveredAgent.body.traces[0].error, /restart/i);
  assert.equal(recoveredAgent.body.traces[0].completedAt !== null, true);

  const recoveredRuns = await jsonRequest(
    fixture,
    "/api/workflow-runs",
    workspaceA,
  );
  assert.equal(recoveredRuns.response.status, 200);
  const recoveredWorkflow = recoveredRuns.body.runs.find(
    (run) => run.id === workflowRun.id,
  );
  assert.ok(recoveredWorkflow);
  assert.equal(recoveredWorkflow.status, "cancelled");
  assert.equal(recoveredWorkflow.completedAt !== null, true);
  assert.deepEqual(
    recoveredWorkflow.steps.map((step) => step.status),
    ["done", "cancelled", "cancelled"],
  );
});

test("planner HTTP runs are durable, tenant-scoped, and drive autonomous DAG chat", async (t) => {
  let plannerCalls = 0;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const system = body.messages.find((message) => message.role === "system");
    const systemContent =
      typeof system?.content === "string" ? system.content : "";
    if (systemContent.includes("autonomous planner")) {
      plannerCalls += 1;
      return completionResponse({
        role: "assistant",
        content: JSON.stringify({
          key: "autonomous-http",
          name: "Autonomous HTTP plan",
          version: 1,
          maxConcurrency: 2,
          nodes: [
            {
              key: "research",
              role: "researcher",
              title: "Research the request",
              input: { objective: "Explain the implementation." },
            },
            {
              key: "synthesize",
              role: "synthesizer",
              title: "Synthesize the answer",
              dependsOn: ["research"],
              input: { objective: "Explain the implementation." },
            },
          ],
          edges: [{ from: "research", to: "synthesize" }],
        }),
      });
    }
    const role = modelRequestRole(body);
    if (role === "researcher") {
      return completionResponse({
        role: "assistant",
        content: "The autonomous researcher inspected the durable conversation.",
      });
    }
    if (role === "synthesizer") {
      return delayedSseResponse(
        [
          sseData({ choices: [{ delta: { content: "Autonomous " } }] }),
          sseData({ choices: [{ delta: { content: "DAG answer." } }] }),
          sseData({
            choices: [{ delta: {}, finish_reason: "stop" }],
          }),
          "data: [DONE]\n\n",
        ],
        0,
      );
    }
    throw new Error(`Unexpected autonomous DAG role: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });

  const conversation = await jsonRequest(
    fixture,
    "/api/conversations",
    workspaceA,
    {
      method: "POST",
      body: {
        conversationId: "conversation-1",
        title: "Autonomous planner coverage",
      },
    },
  );
  assert.equal(conversation.response.status, 201);

  const standalone = await jsonRequest(
    fixture,
    "/api/planner/runs",
    workspaceA,
    {
      method: "POST",
      body: {
        prompt: "Plan the public autonomous workflow.",
        conversationId: "conversation-1",
      },
    },
  );
  assert.equal(
    standalone.response.status,
    201,
    JSON.stringify(standalone.body),
  );
  assert.equal(standalone.body.plannerRun.status, "completed");
  assert.equal(standalone.body.plannerRun.source, "model");
  assert.equal(standalone.body.graph.nodes.length, 2);

  const standaloneId = standalone.body.plannerRun.id;
  const fetched = await jsonRequest(
    fixture,
    `/api/planner/runs/${standaloneId}`,
    workspaceA,
  );
  assert.equal(fetched.response.status, 200);
  assert.equal(fetched.body.plannerRun.id, standaloneId);
  const listed = await jsonRequest(
    fixture,
    "/api/planner/runs?limit=20",
    workspaceA,
  );
  assert.equal(listed.response.status, 200);
  assert.ok(
    listed.body.plannerRuns.some((run) => run.id === standaloneId),
  );
  const crossTenant = await jsonRequest(
    fixture,
    `/api/planner/runs/${standaloneId}`,
    workspaceB,
  );
  assert.equal(crossTenant.response.status, 404);
  assert.equal(crossTenant.body.error.code, "not_found");

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...teamChatPayload(),
      message: "Autonomously plan and execute this public request.",
      options: {
        agentMode: "dag",
        contextMode: "workspace",
      },
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const planner = events.find((event) => event.event === "planner")?.data;
  const meta = events.find((event) => event.event === "meta")?.data;
  const done = events.find((event) => event.event === "done")?.data;
  const workflowEvents = events.filter(
    (event) => event.event === "workflow_event",
  );
  assert.ok(planner?.plannerRunId);
  assert.equal(planner.status, "completed");
  assert.equal(planner.source, "model");
  assert.equal(planner.taskCount, 2);
  assert.ok(meta?.workflowId);
  assert.equal(meta.topology, "dynamic");
  assert.equal(meta.taskCount, 2);
  assert.equal(done?.status, "completed");
  assert.equal(done?.runId, meta.runId);
  assert.ok(workflowEvents.length >= 4);
  assert.ok(
    events.findIndex((event) => event.event === "planner") <
      events.findIndex((event) => event.event === "workflow_event"),
  );
  assert.equal(
    events
      .filter((event) => event.event === "token")
      .map((event) => event.data.text)
      .join(""),
    "Autonomous DAG answer.",
  );

  const persistedPlanner = await jsonRequest(
    fixture,
    `/api/planner/runs/${planner.plannerRunId}`,
    workspaceA,
  );
  assert.equal(persistedPlanner.response.status, 200);
  assert.equal(persistedPlanner.body.plannerRun.status, "completed");
  assert.equal(persistedPlanner.body.plannerRun.graph.key, "autonomous-http");
  const persistedWorkflow = await jsonRequest(
    fixture,
    `/api/agent-workflows/${meta.workflowId}`,
    workspaceA,
  );
  assert.equal(persistedWorkflow.response.status, 200);
  assert.equal(persistedWorkflow.body.status, "completed");
  assert.equal(persistedWorkflow.body.graph.key, "autonomous-http");
  assert.equal(plannerCalls, 2);
});

test("provider downgrade and rollback are idempotent, authorized, and tenant-scoped", async (t) => {
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: {
      fetchImpl: async () => {
        throw new Error("Provider control routes must not call the model.");
      },
    },
  });

  const initial = await jsonRequest(
    fixture,
    "/api/providers/status",
    workspaceA,
  );
  assert.equal(initial.response.status, 200);
  assert.equal(initial.body.provider.mode, "live");
  assert.equal(initial.body.override, null);

  const viewerDowngrade = await fetch(
    `${fixture.baseUrl}/api/providers/downgrade`,
    {
      method: "POST",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: "Viewer must not change providers." }),
    },
  );
  assert.equal(viewerDowngrade.status, 403);

  const downgraded = await jsonRequest(
    fixture,
    "/api/providers/downgrade",
    workspaceA,
    {
      method: "POST",
      body: { reason: "Exercise the production fallback path." },
    },
  );
  assert.equal(downgraded.response.status, 200);
  assert.equal(downgraded.body.provider.mode, "demo");
  assert.equal(downgraded.body.override.mode, "demo");
  assert.equal(downgraded.body.transition.result, "applied");
  assert.equal(downgraded.body.transition.rollbackTarget.inherited, true);
  const transitionId = downgraded.body.transition.id;

  const repeatedDowngrade = await jsonRequest(
    fixture,
    "/api/providers/downgrade",
    workspaceA,
    {
      method: "POST",
      body: { reason: "A second downgrade should conflict." },
    },
  );
  assert.equal(repeatedDowngrade.response.status, 409);

  const crossTenantRollback = await jsonRequest(
    fixture,
    "/api/providers/rollback",
    workspaceB,
    {
      method: "POST",
      body: { transitionId, reason: "A different tenant must not roll back." },
    },
  );
  assert.equal(crossTenantRollback.response.status, 404);

  const workspaceBStatus = await jsonRequest(
    fixture,
    "/api/providers/status",
    workspaceB,
  );
  assert.equal(workspaceBStatus.body.provider.mode, "live");
  assert.equal(workspaceBStatus.body.override, null);
  const workspaceBTransitions = await jsonRequest(
    fixture,
    "/api/providers/transitions",
    workspaceB,
  );
  assert.deepEqual(workspaceBTransitions.body.transitions, []);

  const rolledBack = await jsonRequest(
    fixture,
    "/api/providers/rollback",
    workspaceA,
    {
      method: "POST",
      body: { transitionId, reason: "Restore the inherited live provider." },
    },
  );
  assert.equal(rolledBack.response.status, 200);
  assert.equal(rolledBack.body.provider.mode, "live");
  assert.equal(rolledBack.body.override, null);
  assert.equal(rolledBack.body.transition.result, "rolled_back");
  assert.equal(rolledBack.body.transition.rollbackOfTransitionId, transitionId);

  const repeatedRollback = await jsonRequest(
    fixture,
    "/api/providers/rollback",
    workspaceA,
    {
      method: "POST",
      body: { transitionId, reason: "A second rollback must conflict." },
    },
  );
  assert.equal(repeatedRollback.response.status, 409);
  const transitions = await jsonRequest(
    fixture,
    "/api/providers/transitions",
    workspaceA,
  );
  assert.deepEqual(
    transitions.body.transitions.map((transition) => transition.result),
    ["rolled_back", "applied"],
  );
});

test("dead-letter HTTP replay, ignore, authorization, and tenant isolation are durable", async (t) => {
  const fixture = await createFixture(t);
  const workflow = fixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "dead-letter-http",
      name: "Dead-letter HTTP",
      maxConcurrency: 1,
      nodes: [
        {
          key: "fail-once",
          role: "coder",
          title: "Fail into the dead-letter queue",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const claim = fixture.api.workspaceStore.claimReadyAgentTask(
    workspaceA,
    workflow.id,
    { workerId: "dead-letter-http-worker", roles: ["coder"] },
  );
  assert.ok(claim?.attempt?.leaseToken);
  const failed = fixture.api.workspaceStore.failAgentTaskAttempt(
    workspaceA,
    workflow.id,
    claim.attempt.id,
    claim.attempt.leaseToken,
    {
      workerId: "dead-letter-http-worker",
      error: "Deterministic dead-letter failure.",
    },
  );
  assert.equal(failed.exhausted, true);
  assert.ok(failed.deadLetter?.id);
  const deadLetterId = failed.deadLetter.id;

  const pending = await jsonRequest(
    fixture,
    "/api/dead-letters?status=pending",
    workspaceA,
  );
  assert.equal(pending.response.status, 200);
  assert.equal(pending.body.deadLetters.length, 1);
  assert.equal(pending.body.deadLetters[0].id, deadLetterId);

  const isolated = await jsonRequest(fixture, "/api/dead-letters", workspaceB);
  assert.equal(isolated.response.status, 200);
  assert.deepEqual(isolated.body.deadLetters, []);
  const crossTenantReplay = await jsonRequest(
    fixture,
    `/api/dead-letters/${deadLetterId}/replay`,
    workspaceB,
    { method: "POST", body: {} },
  );
  assert.equal(crossTenantReplay.response.status, 404);

  const viewerReplay = await fetch(
    `${fixture.baseUrl}/api/dead-letters/${deadLetterId}/replay`,
    {
      method: "POST",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
  );
  assert.equal(viewerReplay.status, 403);

  const replayed = await jsonRequest(
    fixture,
    `/api/dead-letters/${deadLetterId}/replay`,
    workspaceA,
    { method: "POST", body: {} },
  );
  assert.equal(replayed.response.status, 200);
  assert.equal(replayed.body.deadLetter.replayStatus, "replayed");
  assert.equal(replayed.body.deadLetter.retryCount, 1);
  const replayAgain = await jsonRequest(
    fixture,
    `/api/dead-letters/${deadLetterId}/replay`,
    workspaceA,
    { method: "POST", body: {} },
  );
  assert.equal(replayAgain.response.status, 200);
  assert.equal(replayAgain.body.deadLetter.replayStatus, "replayed");
  assert.equal(replayAgain.body.deadLetter.retryCount, 1);
  const ignoredAfterReplay = await jsonRequest(
    fixture,
    `/api/dead-letters/${deadLetterId}/ignore`,
    workspaceA,
    { method: "POST", body: {} },
  );
  assert.equal(ignoredAfterReplay.response.status, 409);

  const requeuedWorkflow = fixture.api.workspaceStore.getAgentWorkflow(
    workspaceA,
    workflow.id,
  );
  assert.equal(requeuedWorkflow.status, "running");
  assert.equal(requeuedWorkflow.tasks[0].status, "queued");
  assert.equal(requeuedWorkflow.tasks[0].maxAttempts, 2);
  const events = await jsonRequest(
    fixture,
    `/api/agent-workflows/${workflow.id}/events?limit=200`,
    workspaceA,
  );
  assert.equal(
    events.body.events.filter(
      (event) => event.type === "dead_letter.replayed",
    ).length,
    1,
  );
});

test("durable conversations retain ordered messages and stay tenant-scoped", async (t) => {
  const fixture = await createFixture(t);
  const created = await jsonRequest(
    fixture,
    "/api/conversations",
    workspaceA,
    {
      method: "POST",
      body: { conversationId: "durable-conversation", title: "Durable task" },
    },
  );
  assert.equal(created.response.status, 201);
  assert.equal(created.body.conversation.id, "durable-conversation");

  for (const message of ["First durable message.", "Second durable message."]) {
    const response = await fetch(`${fixture.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        ...workspaceHeaders(fixture, workspaceA),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...teamChatPayload(),
        conversationId: "durable-conversation",
        message,
        options: { agentMode: "solo", contextMode: "workspace" },
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
  }

  const messages = await jsonRequest(
    fixture,
    "/api/conversations/durable-conversation/messages?limit=50",
    workspaceA,
  );
  assert.equal(messages.response.status, 200);
  assert.equal(messages.body.messages.length, 4);
  assert.deepEqual(
    messages.body.messages.map((message) => message.role),
    ["user", "assistant", "user", "assistant"],
  );
  assert.deepEqual(
    messages.body.messages
      .filter((message) => message.role === "user")
      .map((message) => message.content),
    ["First durable message.", "Second durable message."],
  );
  assert.ok(
    messages.body.messages.every(
      (message) => message.workspaceId === workspaceA,
    ),
  );

  const crossTenantConversation = await jsonRequest(
    fixture,
    "/api/conversations/durable-conversation",
    workspaceB,
  );
  assert.equal(crossTenantConversation.response.status, 404);
  const crossTenantMessages = await jsonRequest(
    fixture,
    "/api/conversations/durable-conversation/messages",
    workspaceB,
  );
  assert.equal(crossTenantMessages.response.status, 404);
  const viewerRead = await fetch(
    `${fixture.baseUrl}/api/conversations/durable-conversation/messages`,
    { headers: fixture.viewerHeaders },
  );
  assert.equal(viewerRead.status, 200);
  assert.equal((await viewerRead.json()).messages.length, 4);
  const viewerRename = await fetch(
    `${fixture.baseUrl}/api/conversations/durable-conversation`,
    {
      method: "PATCH",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Viewer update" }),
    },
  );
  assert.equal(viewerRename.status, 403);
});

test("conversation memory retains older durable facts with bounded tenant isolation", async (t) => {
  const fixture = await createFixture(t);
  const conversationId = "long-memory-conversation";
  fixture.api.workspaceStore.ensureConversation(workspaceA, {
    conversationId,
    title: "Long-lived preferences",
  });
  const append = (role, content) =>
    fixture.api.workspaceStore.appendConversationMessage(
      workspaceA,
      conversationId,
      { role, content },
    );

  append("user", "My name is Alex and I work on Tandem.");
  append("assistant", "I will remember that context.");
  append("user", "I prefer VS Code for this project.");
  append("assistant", "I will keep that preference in mind.");
  for (let index = 0; index < 14; index += 1) {
    append("user", `Unrelated status update ${index + 1}.`);
    append("assistant", `Unrelated acknowledgement ${index + 1}.`);
  }

  const nameMemory = fixture.api.workspaceStore.getConversationMemory(
    workspaceA,
    conversationId,
    "What is my name?",
  );
  assert.ok(
    nameMemory.some((message) =>
      message.content.includes("My name is Alex"),
    ),
  );
  const editorMemory = fixture.api.workspaceStore.getConversationMemory(
    workspaceA,
    conversationId,
    "Which editor should I use?",
  );
  assert.ok(
    editorMemory.some((message) =>
      message.content.includes("I prefer VS Code"),
    ),
  );
  assert.ok(editorMemory.length <= 10);
  assert.ok(editorMemory.every((message) => message.content.length <= 900));
  assert.ok(
    editorMemory.reduce(
      (total, message) => total + message.content.length,
      0,
    ) <= 6_400,
  );
  assert.equal(
    new Set(editorMemory.map((message) => message.sequence)).size,
    editorMemory.length,
  );
  assert.throws(
    () =>
      fixture.api.workspaceStore.getConversationMemory(
        workspaceB,
        conversationId,
        "What is my name?",
      ),
    /Conversation not found/,
  );
});

test("chat HTTP path supplies older memory separately from recent history", async (t) => {
  let providerMessages = [];
  const fetchImpl = async (_url, options) => {
    providerMessages = JSON.parse(options.body).messages;
    return completionResponse({
      role: "assistant",
      content: "Your name is Alex.",
    });
  };
  const fixture = await createFixture(t, {
    env: liveProviderEnvironment(),
    apiOptions: { fetchImpl },
  });
  const conversationId = "http-memory-conversation";
  fixture.api.workspaceStore.ensureConversation(workspaceA, {
    conversationId,
    title: "HTTP memory",
  });
  const append = (role, content) =>
    fixture.api.workspaceStore.appendConversationMessage(
      workspaceA,
      conversationId,
      { role, content },
    );

  append("user", "My name is Alex and I work on Tandem.");
  append("assistant", "I will remember your name.");
  for (let index = 0; index < 12; index += 1) {
    append("user", `Unrelated message ${index + 1}.`);
    append("assistant", `Unrelated reply ${index + 1}.`);
  }

  const response = await fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      conversationId,
      message: "What is my name?",
      attachments: [],
      history: [],
      knowledge: [],
      options: { agentMode: "solo", contextMode: "workspace" },
      settings: {
        memory: true,
        citations: false,
        requireApproval: true,
        allowNetwork: false,
      },
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  assert.ok(events.some((event) => event.event === "done"));
  const systemContext = providerMessages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  assert.match(systemContext, /Earlier conversation memory retained/);
  assert.match(systemContext, /My name is Alex/);
  assert.match(systemContext, /not external documents/);
  assert.ok(
    providerMessages.some(
      (message) =>
        message.role === "user" && message.content === "What is my name?",
    ),
  );
});

test("prompt builder places conversation memory before recent history", () => {
  const messages = buildLiveMessages({
    prompt: "Which editor should I use?",
    history: [
      { role: "user", content: "Recent unrelated question." },
      { role: "assistant", content: "Recent unrelated answer." },
    ],
    memory: [
      {
        sequence: 3,
        role: "user",
        content: "I prefer VS Code for this project.",
        kind: "durable",
        score: 1,
      },
    ],
    config: { supportsVision: false },
  });
  const memoryIndex = messages.findIndex(
    (message) =>
      message.role === "system" &&
      String(message.content).includes("I prefer VS Code"),
  );
  const recentIndex = messages.findIndex(
    (message) =>
      message.role === "user" &&
      message.content === "Recent unrelated question.",
  );
  assert.ok(memoryIndex > 0);
  assert.ok(memoryIndex < recentIndex);
  assert.equal(messages.at(-1).content, "Which editor should I use?");
});

test("external metrics ingest, upsert, aggregate, authorize, and isolate by tenant", async (t) => {
  const fixture = await createFixture(t);
  const firstObservedAt = new Date(Date.now() - 2_000).toISOString();
  const secondObservedAt = new Date(Date.now() - 1_000).toISOString();

  const first = await jsonRequest(
    fixture,
    "/api/metrics/external",
    workspaceA,
    {
      method: "POST",
      body: {
        observedProcess: "api-1",
        observedAt: firstObservedAt,
        metrics: { requests: 10, queue: { depth: 2 } },
      },
    },
  );
  assert.equal(first.response.status, 201);
  assert.match(first.body.collectorId, /^external-user:/);
  assert.equal(first.body.snapshot.workspaceId, workspaceA);

  const second = await jsonRequest(
    fixture,
    "/api/metrics/external/collect",
    workspaceA,
    {
      method: "POST",
      body: {
        observedProcess: "api-1",
        observedAt: secondObservedAt,
        metrics: { requests: 20, queue: { depth: 4 } },
      },
    },
  );
  assert.equal(second.response.status, 201);
  const upserted = await jsonRequest(
    fixture,
    "/api/metrics/external",
    workspaceA,
    {
      method: "POST",
      body: {
        observedProcess: "api-1",
        observedAt: secondObservedAt,
        metrics: { requests: 25, queue: { depth: 6 } },
      },
    },
  );
  assert.equal(upserted.response.status, 201);
  assert.equal(upserted.body.snapshot.id, second.body.snapshot.id);
  assert.equal(upserted.body.snapshot.metrics.requests, 25);

  const snapshots = await jsonRequest(
    fixture,
    "/api/metrics/external?limit=20",
    workspaceA,
  );
  assert.equal(snapshots.response.status, 200);
  assert.equal(snapshots.body.snapshots.length, 2);
  const aggregate = await jsonRequest(
    fixture,
    "/api/metrics/external/aggregate?limit=20",
    workspaceA,
  );
  assert.equal(aggregate.response.status, 200);
  assert.equal(aggregate.body.snapshotCount, 2);
  assert.equal(aggregate.body.collectors.length, 1);
  assert.deepEqual(
    aggregate.body.metrics.find((metric) => metric.key === "requests"),
    {
      key: "requests",
      samples: 2,
      sum: 35,
      first: 10,
      min: 10,
      max: 25,
      last: 25,
    },
  );

  const viewerIngest = await fetch(
    `${fixture.baseUrl}/api/metrics/external/collect`,
    {
      method: "POST",
      headers: {
        ...fixture.viewerHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        observedProcess: "viewer-process",
        metrics: { requests: 1 },
      }),
    },
  );
  assert.equal(viewerIngest.status, 403);

  const workspaceBStatus = await jsonRequest(
    fixture,
    "/api/metrics/external",
    workspaceB,
  );
  assert.equal(workspaceBStatus.response.status, 200);
  assert.deepEqual(workspaceBStatus.body.snapshots, []);
  const workspaceBAggregate = await jsonRequest(
    fixture,
    "/api/metrics/external/aggregate",
    workspaceB,
  );
  assert.equal(workspaceBAggregate.response.status, 200);
  assert.equal(workspaceBAggregate.body.snapshotCount, 0);
  assert.deepEqual(workspaceBAggregate.body.metrics, []);
});
