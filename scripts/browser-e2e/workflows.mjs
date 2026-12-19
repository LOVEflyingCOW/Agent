import { evaluate } from "../lib/browser-cdp.mjs";
import {
  sendDagPrompt,
  waitForAssistantText,
} from "./navigation.mjs";
import { waitForValue } from "./process-helpers.mjs";

export function createWorkflowApi(browserClient, getWorkspaceIdValue) {
  const request = async (path, options = {}) => {
    const method = options.method || "GET";
    const workspaceId = getWorkspaceIdValue();
    return evaluate(
      browserClient,
      `(async () => {
        const csrfCookie = document.cookie
          .split("; ")
          .find((entry) => entry.startsWith("tandem_csrf="));
        const csrfToken = decodeURIComponent(
          csrfCookie?.split("=").slice(1).join("=") || ""
        );
        const headers = { Accept: "application/json" };
        if (${JSON.stringify(method)} !== "GET") {
          headers["X-CSRF-Token"] = csrfToken;
        }
        if (${JSON.stringify(options.body !== undefined)}) {
          headers["Content-Type"] = "application/json";
        }
        if (${JSON.stringify(workspaceId)}) {
          headers["X-Workspace-Id"] = ${JSON.stringify(workspaceId)};
        }
        const response = await fetch(${JSON.stringify(path)}, {
          method: ${JSON.stringify(method)},
          credentials: "same-origin",
          headers,
          body: ${
            options.body === undefined
              ? "undefined"
              : `JSON.stringify(${JSON.stringify(options.body)})`
          }
        });
        const text = await response.text();
        let body = null;
        if (text) {
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
        }
        return {
          ok: response.ok,
          status: response.status,
          body
        };
      })()`,
    );
  };

  const listWorkflows = async () => {
    const response = await request("/api/agent-workflows?limit=20");
    if (!response.ok || !Array.isArray(response.body?.workflows)) {
      throw new Error(
        `Could not list workflows: HTTP ${response.status} ${JSON.stringify(response.body)}`,
      );
    }
    return response.body.workflows;
  };

  const fetchWorkflow = async (workflowId) => {
    const response = await request(
      `/api/agent-workflows/${encodeURIComponent(workflowId)}`,
    );
    if (!response.ok) {
      throw new Error(
        `Could not load workflow ${workflowId}: HTTP ${response.status} ${JSON.stringify(response.body)}`,
      );
    }
    return response.body;
  };

  const fetchRun = async (runId) => {
    const response = await request(`/api/agent-runs/${encodeURIComponent(runId)}`);
    if (!response.ok) {
      throw new Error(
        `Could not load run ${runId}: HTTP ${response.status} ${JSON.stringify(response.body)}`,
      );
    }
    return response.body;
  };

  const fetchEvents = async (workflowId) => {
    const response = await request(
      `/api/agent-workflows/${encodeURIComponent(
        workflowId,
      )}/events?after=0&limit=2000`,
    );
    if (!response.ok || !Array.isArray(response.body?.events)) {
      throw new Error(
        `Could not load workflow events: HTTP ${response.status} ${JSON.stringify(response.body)}`,
      );
    }
    return response.body.events;
  };

  const waitForNewWorkflow = async (
    previousIds,
    predicate,
    timeout,
  ) =>
    waitForValue(
      async () => {
        const workflows = await listWorkflows();
        return workflows.find(
          (workflow) =>
            !previousIds.has(workflow.id) && predicate(workflow),
        );
      },
      "a new workflow in the expected state",
      timeout,
    );

  const waitForWorkflowStatus = async (workflowId, status, timeout) =>
    waitForValue(
      async () => {
        const workflow = await fetchWorkflow(workflowId);
        return workflow.status === status ? workflow : null;
      },
      `workflow ${workflowId} to become ${status}`,
      timeout,
    );

  const waitForRunForWorkflow = async (workflow, predicate, timeout) => {
    if (!workflow.agentRunId) {
      throw new Error(`Workflow ${workflow.id} does not reference an agent run.`);
    }
    return waitForValue(
      async () => {
        const run = await fetchRun(workflow.agentRunId);
        return predicate(run) ? run : null;
      },
      `run ${workflow.agentRunId} to persist the expected specialist evidence`,
      timeout,
    );
  };

  const waitForRunningPids = async (workflow, timeout) =>
    waitForValue(
      async () => {
        const run = await fetchRun(workflow.agentRunId);
        const pids = run.specialistExecutions
          .filter(
            (execution) =>
              execution.status === "running" &&
              Number.isInteger(execution.pid) &&
              execution.pid > 0,
          )
          .map((execution) => execution.pid);
        return pids.length ? [...new Set(pids)] : null;
      },
      "running specialist PIDs to be persisted",
      timeout,
    );

  const resolveWorkspaceId = async () => {
    const response = await request("/api/workspaces");
    const id = response.body?.workspaces?.[0]?.id;
    if (!response.ok || typeof id !== "string" || !id) {
      throw new Error(
        `Could not resolve the authenticated workspace: HTTP ${response.status} ${JSON.stringify(response.body)}`,
      );
    }
    return id;
  };

  return {
    request,
    listWorkflows,
    fetchWorkflow,
    fetchRun,
    fetchEvents,
    waitForNewWorkflow,
    waitForWorkflowStatus,
    waitForRunForWorkflow,
    waitForRunningPids,
    resolveWorkspaceId,
  };
}

export function assertWorkflowShape(workflow, run, events, expectedRoles) {
  if (
    workflow.graph?.key !== "autonomous-fallback" ||
    workflow.graph?.nodes?.length !== 4 ||
    workflow.graph?.edges?.length !== 3
  ) {
    throw new Error(
      `The default DAG shape changed: ${JSON.stringify(workflow.graph)}`,
    );
  }
  if (
    workflow.tasks.length !== 4 ||
    workflow.tasks.some((task) => task.status !== "completed")
  ) {
    throw new Error(
      `The workflow did not persist four completed tasks: ${JSON.stringify(
        workflow.tasks,
      )}`,
    );
  }
  const executionRoles = run.specialistExecutions
    .slice()
    .sort((left, right) => left.sequence - right.sequence)
    .map((execution) => execution.role);
  const pids = run.specialistExecutions.map((execution) => execution.pid);
  if (
    run.specialistExecutions.length !== 4 ||
    executionRoles.join("|") !== expectedRoles.join("|") ||
    run.specialistExecutions.some((execution) => execution.status !== "completed") ||
    new Set(pids).size !== 4 ||
    pids.some((pid) => !Number.isInteger(pid) || pid <= 0)
  ) {
    throw new Error(
      `The specialist execution evidence is invalid: ${JSON.stringify({
        executionRoles,
        pids,
        executions: run.specialistExecutions,
      })}`,
    );
  }
  if (
    events.length < 10 ||
    events.some(
      (event, index) =>
        index > 0 && event.sequence <= events[index - 1].sequence,
    )
  ) {
    throw new Error(
      `Workflow event sequences are not strictly increasing: ${JSON.stringify(
        events.map((event) => event.sequence),
      )}`,
    );
  }
  if (
    !events.some((event) => event.type === "workflow.started") ||
    !events.some((event) => event.type === "task.started") ||
    !events.some((event) => event.type === "task.completed") ||
    !events.some((event) => event.type === "workflow.completed")
  ) {
    throw new Error("The workflow event stream is missing lifecycle evidence.");
  }
}

export async function inspectPersistedConversation(
  workflowApi,
  conversation,
  expectedAnswer,
  expectedRoles,
) {
  const workflow = await workflowApi.fetchWorkflow(conversation.workflow.id);
  const run = await workflowApi.fetchRun(workflow.agentRunId);
  const events = await workflowApi.fetchEvents(workflow.id);
  assertWorkflowShape(workflow, run, events, expectedRoles);
  return {
    workflow,
    run,
    events,
    answer: expectedAnswer,
    pids: run.specialistExecutions.map((execution) => execution.pid),
  };
}

export async function runSuccessfulDag(
  browserClient,
  { prompt, workflowApi, provider, expectedAnswer, expectedRoles },
) {
  await provider.setMode("success");
  const before = new Set(
    (await workflowApi.listWorkflows()).map((workflow) => workflow.id),
  );
  await sendDagPrompt(browserClient, prompt);
  await waitForAssistantText(browserClient, expectedAnswer, "completed", 30_000);
  const workflow = await workflowApi.waitForNewWorkflow(
    before,
    (item) => item.status === "completed",
    30_000,
  );
  const run = await workflowApi.waitForRunForWorkflow(
    workflow,
    (item) =>
      item.specialistExecutions.length === 4 &&
      item.specialistExecutions.every(
        (execution) => execution.status === "completed",
      ),
    20_000,
  );
  const events = await workflowApi.fetchEvents(workflow.id);
  assertWorkflowShape(workflow, run, events, expectedRoles);
  await provider.waitIdle(10_000);
  return { workflow, run, events };
}

export async function runFailedDag(
  browserClient,
  { prompt, workflowApi, provider },
) {
  await provider.setMode("failure");
  const before = new Set(
    (await workflowApi.listWorkflows()).map((workflow) => workflow.id),
  );
  await sendDagPrompt(browserClient, prompt);
  await waitForAssistantText(browserClient, "", "failed", 30_000);
  const workflow = await workflowApi.waitForNewWorkflow(
    before,
    (item) => item.status === "failed",
    30_000,
  );
  const failedTasks = workflow.tasks.filter(
    (task) => task.status === "failed",
  );
  if (
    failedTasks.length !== 1 ||
    failedTasks[0].key !== "synthesize" ||
    !String(failedTasks[0].error || "").includes("Browser E2E synthesizer failure")
  ) {
    throw new Error(
      `The failed DAG did not isolate the synthesizer failure: ${JSON.stringify(
        failedTasks,
      )}`,
    );
  }
  await provider.waitIdle(10_000);
  const run = await workflowApi.waitForRunForWorkflow(
    workflow,
    (item) =>
      item.specialistExecutions.length === 4 &&
      item.specialistExecutions.some(
        (execution) =>
          execution.role === "synthesizer" &&
          execution.status === "failed",
      ),
    20_000,
  );
  return { workflow, run };
}
