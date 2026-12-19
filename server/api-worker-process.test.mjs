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


test("worker HTTP protocol replays exact terminal outcomes without duplicate events", async (t) => {
  const fixture = await createFixture(t);
  const registration = await jsonRequest(
    fixture,
    "/api/workers/register",
    workspaceA,
    {
      method: "POST",
      body: {
        name: "Idempotency worker",
        leaseSeconds: 30,
        capabilities: {
          roles: ["coder"],
          maxConcurrency: 1,
          sandbox: "process-only",
        },
      },
    },
  );
  assert.equal(registration.response.status, 201);
  const token = registration.body.token;

  const completionWorkflow = fixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "http-idempotent-completion",
      name: "HTTP idempotent completion",
      maxConcurrency: 1,
      nodes: [
        {
          key: "http-complete",
          role: "coder",
          title: "Complete exactly once",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const completionClaim = await workerRequest(fixture, token, {
    route: "/tasks/claim",
    body: { workflowId: completionWorkflow.id, roles: ["coder"] },
  });
  assert.equal(completionClaim.response.status, 201);
  const completionBody = {
    workflowId: completionWorkflow.id,
    leaseToken: completionClaim.body.attempt.leaseToken,
    output: {
      summary: "same",
      details: { passed: true, files: ["a.mjs"] },
    },
  };
  const completed = await workerRequest(fixture, token, {
    route: `/attempts/${completionClaim.body.attempt.id}/complete`,
    body: completionBody,
  });
  assert.equal(completed.response.status, 200);
  assert.equal(completed.body.replayed, false);
  assert.equal(completed.body.workflow.status, "completed");

  const completionReplay = await workerRequest(fixture, token, {
    route: `/attempts/${completionClaim.body.attempt.id}/complete`,
    body: {
      workflowId: completionWorkflow.id,
      leaseToken: completionClaim.body.attempt.leaseToken,
      output: {
        details: { files: ["a.mjs"], passed: true },
        summary: "same",
      },
    },
  });
  assert.equal(completionReplay.response.status, 200);
  assert.equal(completionReplay.body.replayed, true);
  assert.deepEqual(completionReplay.body.event, completed.body.event);
  const conflictingCompletion = await workerRequest(fixture, token, {
    route: `/attempts/${completionClaim.body.attempt.id}/complete`,
    body: {
      ...completionBody,
      output: { summary: "different" },
    },
  });
  assert.equal(conflictingCompletion.response.status, 409);
  assert.equal(
    conflictingCompletion.body.error.details.code,
    "task_attempt_outcome_conflict",
  );
  const completionEvents = await workerRequest(fixture, token, {
    route: `/workflows/${completionWorkflow.id}/events`,
    method: "GET",
  });
  assert.equal(completionEvents.response.status, 200);
  assert.equal(
    completionEvents.body.events.filter(
      (event) => event.type === "task.completed",
    ).length,
    1,
  );

  const failureWorkflow = fixture.api.workspaceStore.createAgentWorkflow(
    workspaceA,
    {
      key: "http-idempotent-failure",
      name: "HTTP idempotent failure",
      maxConcurrency: 1,
      nodes: [
        {
          key: "http-fail",
          role: "coder",
          title: "Fail exactly once",
          sequence: 1,
          maxAttempts: 1,
        },
      ],
      edges: [],
    },
  );
  const failureClaim = await workerRequest(fixture, token, {
    route: "/tasks/claim",
    body: { workflowId: failureWorkflow.id, roles: ["coder"] },
  });
  const failureBody = {
    workflowId: failureWorkflow.id,
    leaseToken: failureClaim.body.attempt.leaseToken,
    error: "Deterministic execution failure.",
    cancelled: false,
  };
  const failed = await workerRequest(fixture, token, {
    route: `/attempts/${failureClaim.body.attempt.id}/fail`,
    body: failureBody,
  });
  assert.equal(failed.response.status, 200);
  assert.equal(failed.body.replayed, false);
  assert.equal(failed.body.workflow.status, "failed");

  const failureReplay = await workerRequest(fixture, token, {
    route: `/attempts/${failureClaim.body.attempt.id}/fail`,
    body: failureBody,
  });
  assert.equal(failureReplay.response.status, 200);
  assert.equal(failureReplay.body.replayed, true);
  assert.deepEqual(failureReplay.body.event, failed.body.event);
  const conflictingFailure = await workerRequest(fixture, token, {
    route: `/attempts/${failureClaim.body.attempt.id}/fail`,
    body: {
      ...failureBody,
      error: "A different terminal failure.",
    },
  });
  assert.equal(conflictingFailure.response.status, 409);
  assert.equal(
    conflictingFailure.body.error.details.code,
    "task_attempt_outcome_conflict",
  );
  const failureEvents = await workerRequest(fixture, token, {
    route: `/workflows/${failureWorkflow.id}/events`,
    method: "GET",
  });
  assert.equal(
    failureEvents.body.events.filter((event) => event.type === "task.failed")
      .length,
    1,
  );
});

test("parent process denies unauthorized worker tool requests", async (t) => {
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
      if (!hasToolResult(body)) {
        return completionResponse(
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "reviewer-propose-call",
                type: "function",
                function: {
                  name: "repository_propose",
                  arguments: JSON.stringify({
                    files: [
                      {
                        path: "src/unauthorized.ts",
                        content: "export const unauthorized = true;\n",
                      },
                    ],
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
        content: "Review complete after the denied edit attempt.",
      });
    }
    if (role === "synthesizer") {
      return completionResponse({
        role: "assistant",
        content: "Final answer.",
      });
    }
    throw new Error(`Unexpected specialist role in provider request: ${role}`);
  };
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      NODE_ENV: "test",
      TANDEM_WORKER_TOOL_POLICY_FAULT_ROLE: "reviewer",
    },
    apiOptions: { fetchImpl },
  });

  const response = await teamChat(fixture);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const denied = events.find(
    (event) => event.event === "tool_end" && event.data.status === "denied",
  )?.data;
  assert.ok(denied);
  assert.match(denied.error, /not authorized/);
  assert.ok(denied.executionId);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  const reviewerExecution = persisted.body.specialistExecutions.find(
    (execution) => execution.role === "reviewer",
  );
  assert.ok(reviewerExecution);
  assert.equal(denied.executionId, reviewerExecution.id);
  assert.equal(persisted.body.traces.length, 1);
  assert.equal(persisted.body.traces[0].status, "denied");
  assert.equal(persisted.body.traces[0].executionId, reviewerExecution.id);

  const proposals = await jsonRequest(
    fixture,
    "/api/repository/proposals",
    workspaceA,
  );
  assert.equal(proposals.body.proposals.length, 0);
});

test("a forced specialist crash fails the run without hanging", async (t) => {
  const fetchImpl = async () => {
    return completionResponse({
      role: "assistant",
      content: "Researcher evidence before the coder crash.",
    });
  };
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      NODE_ENV: "test",
      TANDEM_WORKER_FAULT_ROLE: "coder",
    },
    apiOptions: { fetchImpl },
  });

  const response = await teamChat(fixture);
  const events = parseSse(await response.text());
  const meta = events.find((event) => event.event === "meta")?.data;
  const error = events.find((event) => event.event === "error")?.data;
  assert.match(error.message, /Coder worker exited unexpectedly.*code 17/);
  assert.equal(fixture.api.activeRuns.size, 0);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${meta.runId}`,
    workspaceA,
  );
  assert.equal(persisted.body.status, "failed");
  assert.deepEqual(
    persisted.body.specialistExecutions.map((execution) => [
      execution.role,
      execution.status,
    ]),
    [
      ["researcher", "completed"],
      ["coder", "failed"],
    ],
  );
  assert.match(persisted.body.specialistExecutions[1].error, /code 17/);
});

test("cancelling a team run terminates its active specialist worker", async (t) => {
  const fetchImpl = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => {
          const error = new Error("Provider request cancelled.");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  const fixture = await createFixture(t, {
    env: {
      ...liveProviderEnvironment(),
      TANDEM_MODEL_TIMEOUT_MS: "10000",
    },
    apiOptions: { fetchImpl },
  });
  const controller = new AbortController();
  const responsePromise = fetch(`${fixture.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      ...workspaceHeaders(fixture, workspaceA),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(teamChatPayload()),
    signal: controller.signal,
  }).catch((error) => error);

  await waitFor(() => fixture.api.activeRuns.size === 1);
  const runId = [...fixture.api.activeRuns.keys()][0];
  let execution;
  await waitFor(async () => {
    const stored = await jsonRequest(
      fixture,
      `/api/agent-runs/${runId}`,
      workspaceA,
    );
    execution = stored.body.specialistExecutions[0];
    return Boolean(execution?.pid);
  }, 5_000);
  assert.ok(execution);
  assert.equal(execution.status, "running");
  assert.equal(processIsRunning(execution.pid), true);

  controller.abort();
  await responsePromise;
  await waitFor(() => fixture.api.activeRuns.size === 0, 5_000);
  await waitFor(() => processIsRunning(execution.pid) === false, 5_000);

  const persisted = await jsonRequest(
    fixture,
    `/api/agent-runs/${runId}`,
    workspaceA,
  );
  assert.equal(persisted.body.status, "cancelled");
  assert.equal(persisted.body.specialistExecutions.length, 1);
  assert.equal(persisted.body.specialistExecutions[0].status, "cancelled");
});
