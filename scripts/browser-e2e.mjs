import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clickByText,
  clickElement,
  createClient,
  createTarget,
  delay,
  evaluate,
  findEdgeExecutable,
  navigate,
  pressKey,
  setInputValue,
  setTextareaValue,
  waitForBrowser,
  waitForExpression,
} from "./lib/browser-cdp.mjs";

const projectRoot = process.cwd();
const edgePath = findEdgeExecutable();
if (!edgePath) {
  throw new Error("Microsoft Edge was not found. Set EDGE_PATH to its executable.");
}

const email = `browser-e2e-${Date.now()}-${Math.floor(
  Math.random() * 1_000_000,
)}@example.com`;
const password = "TandemBrowserE2E2026!";
const displayName = "Browser E2E";
const expectedAnswer = "Browser E2E synthesis complete.";
const expectedRoles = [
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
];
const roleMarkers = new Map([
  ["researcher specialist in an isolated Tandem worker process", "researcher"],
  ["coder specialist in an isolated Tandem worker process", "coder"],
  ["reviewer specialist in an isolated Tandem worker process", "reviewer"],
  ["synthesizer specialist in an isolated Tandem worker process", "synthesizer"],
]);
const profileDir = mkdtempSync(join(tmpdir(), "tandem-browser-e2e-"));
const dataDir = mkdtempSync(join(tmpdir(), "tandem-browser-e2e-data-"));
const providerState = {
  mode: "success",
  activeRequests: 0,
  requestCount: 0,
  roleCounts: {
    researcher: 0,
    coder: 0,
    reviewer: 0,
    synthesizer: 0,
  },
};
const heldResponses = new Set();
const provider = createProviderServer();
const apiPort = await getFreePort();
const debugPort = await getFreePort();
let apiProcess = null;
let browserProcess = null;
let client = null;
let workspaceId = "";
let apiOutput = "";
let apiErrorOutput = "";

try {
  const providerAddress = await listen(provider);
  providerState.baseUrl = `http://127.0.0.1:${providerAddress.port}/v1`;

  apiProcess = spawn(process.execPath, ["server/index.mjs"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PORT: String(apiPort),
      HOST: "127.0.0.1",
      TANDEM_DATA_DIR: dataDir,
      TANDEM_MODEL_PROVIDER: "compatible",
      TANDEM_MODEL_BASE_URL: providerState.baseUrl,
      TANDEM_MODEL: "browser-e2e-model",
      TANDEM_MODEL_API_KEY: "browser-e2e-key",
      TANDEM_RATE_LIMIT_DISABLED: "1",
      TANDEM_TASK_GRAPH_MAX_ATTEMPTS: "1",
      TANDEM_MODEL_TIMEOUT_MS: "120000",
      TANDEM_SPECIALIST_TIMEOUT_MS: "180000",
      TANDEM_WORKER_READY_TIMEOUT_MS: "10000",
      TANDEM_HOUSEKEEPING_INTERVAL_MS: "60000",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  apiProcess.stdout.setEncoding("utf8");
  apiProcess.stderr.setEncoding("utf8");
  apiProcess.stdout.on("data", (chunk) => {
    apiOutput += chunk;
  });
  apiProcess.stderr.on("data", (chunk) => {
    apiErrorOutput += chunk;
  });

  await waitForHttp(`http://127.0.0.1:${apiPort}/api/health/ready`, 20_000);

  browserProcess = spawn(
    edgePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  await waitForBrowser(debugPort);
  const target = await createTarget(debugPort);
  client = createClient(target.webSocketDebuggerUrl);
  await client.send("Page.enable");
  await client.send("Runtime.enable");

  const appUrl = `http://127.0.0.1:${apiPort}`;
  await navigate(client, appUrl);
  await registerThroughUi(client);
  await waitForAuthenticatedWorkspace(client);
  workspaceId = await getWorkspaceId(client);
  const workerManagement = await verifyWorkerManagementUi(client);

  const successConversation = await runSuccessfulDag(client, {
    prompt: "Build a browser-verified durable DAG delivery plan.",
  });
  await openActivityForMessage(client, expectedAnswer);
  await verifyActivityPanel(client, successConversation.workflow, {
    expectedExecutionCount: 4,
  });
  await assertProcessesReaped(
    successConversation.run.specialistExecutions.map((item) => item.pid),
    "successful DAG specialist processes",
  );

  const persistedBeforeReload = await inspectPersistedConversation(
    client,
    successConversation,
  );
  await navigate(client, appUrl);
  await waitForAuthenticatedWorkspace(client);
  await selectWorkflowConversation(
    client,
    successConversation.workflow.id,
  );
  await waitForAssistantText(client, expectedAnswer, "completed");
  const persistedAfterReload = await inspectPersistedConversation(
    client,
    successConversation,
  );
  await openActivityForMessage(client, expectedAnswer);
  await verifyActivityPanel(client, persistedAfterReload.workflow, {
    expectedExecutionCount: 4,
  });
  const reloadPids = await readRenderedPids(client);
  if (
    reloadPids.length !== 4 ||
    reloadPids.some((pid) => !persistedAfterReload.pids.includes(pid))
  ) {
    throw new Error(
      `Reloaded process evidence did not retain the persisted PIDs: ${JSON.stringify({
        rendered: reloadPids,
        persisted: persistedAfterReload.pids,
      })}`,
    );
  }

  await pressKey(client, "n", { ctrlKey: true });
  await waitForNewConversation(client);
  const failureConversation = await runFailedDag(client, {
    prompt: "Exercise failed synthesis and durable resume.",
  });
  const failedSynthesis = failureConversation.run.specialistExecutions.find(
    (execution) =>
      execution.role === "synthesizer" &&
      execution.status === "failed" &&
      Number.isInteger(execution.pid) &&
      execution.pid > 0,
  );
  if (!failedSynthesis) {
    throw new Error(
      `The failed run did not retain the failed synthesizer process: ${JSON.stringify(
        failureConversation.run.specialistExecutions,
      )}`,
    );
  }
  await assertProcessesReaped(
    failureConversation.run.specialistExecutions.map((item) => item.pid),
    "failed workflow specialist processes",
  );
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".resume-workflow-button"))`,
    "the failed workflow resume action",
    10_000,
  );

  await setProviderMode("success");
  await clickElement(
    client,
    ".resume-workflow-button",
    "Resume the failed workflow",
  );
  await waitForAssistantText(client, expectedAnswer, "completed", 30_000);
  const resumedWorkflow = await waitForWorkflowStatus(
    client,
    failureConversation.workflow.id,
    "completed",
    30_000,
  );
  const resumedRun = await waitForRunForWorkflow(
    client,
    resumedWorkflow,
    (run) =>
      run.specialistExecutions.length === 4 &&
      run.specialistExecutions.every(
        (execution) => execution.status === "completed",
      ) &&
      run.specialistExecutions.some(
        (execution) => execution.role === "synthesizer",
      ),
    30_000,
  );
  const resumedSynthesis = resumedRun.specialistExecutions.find(
    (execution) => execution.role === "synthesizer",
  );
  if (!resumedSynthesis || resumedSynthesis.status !== "completed") {
    throw new Error("The resumed run did not complete the synthesizer.");
  }
  const resumedSynthesisTask = resumedWorkflow.tasks.find(
    (task) => task.key === "synthesize",
  );
  if (
    resumedSynthesisTask?.status !== "completed" ||
    resumedSynthesisTask.attemptCount !== 2
  ) {
    throw new Error(
      `The resumed synthesizer task did not record its second attempt: ${JSON.stringify(
        resumedSynthesisTask,
      )}`,
    );
  }
  if (resumedSynthesis.id !== failedSynthesis.id) {
    throw new Error(
      `The retry did not reuse the execution idempotency slot: ${JSON.stringify(
        {
          failedExecutionId: failedSynthesis.id,
          resumedExecutionId: resumedSynthesis.id,
        },
      )}`,
    );
  }
  const resumedEvents = await fetchWorkflowEvents(
    client,
    resumedWorkflow.id,
  );
  if (
    !resumedEvents.some((event) => event.type === "task.failed") ||
    !resumedEvents.some((event) => event.type === "workflow.resumed") ||
    !resumedEvents.some((event) => event.type === "workflow.completed")
  ) {
    throw new Error(
      `The resumed workflow lost its failed-attempt or recovery audit trail: ${JSON.stringify(
        resumedEvents.map((event) => event.type),
      )}`,
    );
  }
  await waitForProviderIdle(10_000);
  await assertProcessesReaped(
    resumedRun.specialistExecutions.map((item) => item.pid),
    "resumed workflow specialist processes",
  );

  await pressKey(client, "n", { ctrlKey: true });
  await waitForNewConversation(client);
  await setProviderMode("delayed");
  const workflowIdsBeforeCancel = new Set(
    (await listWorkflows(client)).map((workflow) => workflow.id),
  );
  await enableDagMode(client);
  await setTextareaValue(
    client,
    'textarea[aria-label="Message the agent team"]',
    "Start a workflow and cancel it while specialist workers are active.",
  );
  await clickElement(client, 'button[aria-label="Send message"]', "Send message");

  const runningWorkflow = await waitForNewWorkflow(
    client,
    workflowIdsBeforeCancel,
    (workflow) => workflow.status === "running",
    20_000,
  );
  const runningPids = await waitForRunningPids(
    client,
    runningWorkflow,
    20_000,
  );
  if (!runningPids.length) {
    throw new Error("No running specialist PID was persisted before cancellation.");
  }
  await waitForProviderActivity(1, 10_000);

  await clickElement(client, 'button[aria-label="Stop"]', "Stop the workflow");
  const cancelledWorkflow = await waitForWorkflowStatus(
    client,
    runningWorkflow.id,
    "cancelled",
    20_000,
  );
  await waitForAssistantText(client, "", "cancelled", 15_000);
  await waitForProviderIdle(15_000);
  await assertProcessesReaped(runningPids, "cancelled workflow specialist processes");

  const cancelledRun = await browserApi(
    client,
    `/api/agent-runs/${encodeURIComponent(cancelledWorkflow.agentRunId)}`,
  );
  if (!cancelledRun.ok) {
    throw new Error(
      `Could not reload the cancelled run: HTTP ${cancelledRun.status} ${JSON.stringify(cancelledRun.body)}`,
    );
  }
  const nonTerminalExecutions = cancelledRun.body.specialistExecutions.filter(
    (execution) => execution.status === "running",
  );
  if (nonTerminalExecutions.length) {
    throw new Error(
      `Cancelled workflow retained running execution rows: ${JSON.stringify(
        nonTerminalExecutions,
      )}`,
    );
  }

  console.log(
    JSON.stringify(
      {
        status: "passed",
        browser: edgePath,
        account: { email, displayName },
        workspaceId,
        workerManagement,
        successfulDag: {
          workflowId: successConversation.workflow.id,
          runId: successConversation.run.id,
          taskCount: successConversation.workflow.tasks.length,
          eventCount: successConversation.events.length,
          roles: successConversation.run.specialistExecutions.map(
            (execution) => execution.role,
          ),
          pids: persistedAfterReload.pids,
        },
        persistence: {
          answer: persistedAfterReload.answer,
          tasks: persistedAfterReload.workflow.tasks.length,
          events: persistedAfterReload.events.length,
          executions: persistedAfterReload.run.specialistExecutions.length,
          renderedPids: reloadPids,
        },
        resume: {
          workflowId: resumedWorkflow.id,
          executions: resumedRun.specialistExecutions.length,
          failedSynthesisPid: failedSynthesis.pid,
          synthesizerAttemptCount: resumedSynthesisTask.attemptCount,
        },
        cancellation: {
          workflowId: cancelledWorkflow.id,
          cancelledPids: runningPids,
          providerActiveRequests: providerState.activeRequests,
        },
        provider: {
          requestCount: providerState.requestCount,
          roleCounts: providerState.roleCounts,
        },
      },
      null,
      2,
    ),
  );
} catch (error) {
  if (apiOutput.trim()) {
    console.error(`API stdout:\n${apiOutput.trim()}`);
  }
  if (apiErrorOutput.trim()) {
    console.error(`API stderr:\n${apiErrorOutput.trim()}`);
  }
  throw error;
} finally {
  if (client) {
    try {
      await Promise.race([client.send("Browser.close"), delay(1_500)]);
    } catch {
      // Browser.close can close the debugging socket before it replies.
    }
    client.close();
  }
  if (browserProcess?.exitCode === null) {
    const exited = await waitForChildExit(browserProcess, 5_000);
    if (!exited) {
      await terminateProcessTree(browserProcess.pid);
      await waitForChildExit(browserProcess, 5_000);
    }
  }
  if (apiProcess?.exitCode === null) {
    const exited = await waitForChildExit(apiProcess, 5_000);
    if (!exited) {
      await terminateProcessTree(apiProcess.pid);
      await waitForChildExit(apiProcess, 5_000);
    }
  }
  for (const response of heldResponses) response.destroy();
  heldResponses.clear();
  await closeServer(provider);
  await removeDirectoryWithRetry(profileDir);
  await removeDirectoryWithRetry(dataDir);
}

function createProviderServer() {
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url || "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/v1/models") {
        jsonResponse(response, 200, {
          object: "list",
          data: [
            {
              id: "browser-e2e-model",
              object: "model",
              created: 0,
              owned_by: "tandem-browser-e2e",
            },
          ],
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/__mode") {
        const body = await readJsonBody(request);
        if (!["success", "failure", "delayed"].includes(body.mode)) {
          jsonResponse(response, 400, { error: "Unknown provider mode." });
          return;
        }
        providerState.mode = body.mode;
        jsonResponse(response, 200, { mode: providerState.mode });
        return;
      }
      if (request.method === "GET" && url.pathname === "/__state") {
        jsonResponse(response, 200, {
          mode: providerState.mode,
          activeRequests: providerState.activeRequests,
          requestCount: providerState.requestCount,
          roleCounts: providerState.roleCounts,
        });
        return;
      }
      if (
        request.method === "POST" &&
        url.pathname === "/v1/chat/completions"
      ) {
        await handleChatCompletion(request, response);
        return;
      }
      jsonResponse(response, 404, { error: "Not found." });
    } catch (error) {
      jsonResponse(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

async function handleChatCompletion(request, response) {
  const body = await readJsonBody(request);
  const role = detectRole(body.messages);
  if (!role) {
    jsonResponse(response, 400, {
      error: "The browser E2E provider could not identify the specialist role.",
    });
    return;
  }

  providerState.activeRequests += 1;
  providerState.requestCount += 1;
  providerState.roleCounts[role] += 1;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    providerState.activeRequests = Math.max(
      0,
      providerState.activeRequests - 1,
    );
    heldResponses.delete(response);
  };
  request.once("aborted", finish);
  response.once("close", finish);

  if (providerState.mode === "delayed") {
    heldResponses.add(response);
    return;
  }

  if (providerState.mode === "failure" && role === "synthesizer") {
    jsonResponse(response, 503, {
      error: { message: "Browser E2E synthesizer failure." },
    });
    finish();
    return;
  }

  if (role === "synthesizer") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    response.flushHeaders?.();
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "Browser E2E " } }],
      })}\n\n`,
    );
    await delay(40);
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "synthesis complete." } }],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
    finish();
    return;
  }

  jsonResponse(response, 200, {
    choices: [
      {
        message: {
          role: "assistant",
          content: `${role} Browser E2E complete.`,
        },
        finish_reason: "stop",
      },
    ],
  });
  finish();
}

function detectRole(messages) {
  const system = Array.isArray(messages)
    ? messages.find((message) => message?.role === "system")
    : null;
  const content = Array.isArray(system?.content)
    ? system.content
        .map((item) => (typeof item?.text === "string" ? item.text : ""))
        .join("\n")
    : String(system?.content || "");
  for (const [marker, role] of roleMarkers) {
    if (content.includes(marker)) return role;
  }
  return null;
}

async function registerThroughUi(browserClient) {
  await waitForExpression(
    browserClient,
    `Boolean(document.querySelector(".auth-shell") && document.querySelector(".auth-form"))`,
    "the authentication screen",
  );
  await clickElement(
    browserClient,
    ".auth-mode-switch button:last-child",
    "Create account",
  );
  await waitForExpression(
    browserClient,
    `document.querySelectorAll(".auth-form input").length === 3`,
    "the registration form",
  );
  await setInputValue(
    browserClient,
    'input[autocomplete="name"]',
    displayName,
  );
  await setInputValue(browserClient, 'input[type="email"]', email);
  await setInputValue(browserClient, 'input[type="password"]', password);
  await clickElement(browserClient, ".auth-submit", "Create account");
}

async function waitForAuthenticatedWorkspace(browserClient) {
  await waitForExpression(
    browserClient,
    `Boolean(
      document.querySelector(".workspace-switcher") &&
      document.querySelector(".conversation") &&
      document.querySelector(".composer") &&
      document.querySelector('textarea[aria-label="Message the agent team"]')
    )`,
    "the authenticated workspace",
    30_000,
    `({
      auth: Boolean(document.querySelector(".auth-shell")),
      alert: document.querySelector('[role="alert"]')?.textContent
        ?.replace(/\\s+/g, " ").trim() || ""
    })`,
  );
}

async function verifyWorkerManagementUi(browserClient) {
  const name = `Browser E2E worker ${Date.now()}`;
  const registration = await browserApi(browserClient, "/api/workers/register", {
    method: "POST",
    body: {
      name,
      leaseSeconds: 30,
      capabilities: {
        roles: ["coder", "reviewer"],
        labels: ["browser-e2e", "windows"],
        maxConcurrency: 2,
        sandbox: "container",
      },
    },
  });
  const workerId = registration.body?.worker?.id;
  if (registration.status !== 201 || !workerId) {
    throw new Error(
      `Could not register the browser E2E worker: HTTP ${registration.status} ${JSON.stringify(
        registration.body,
      )}`,
    );
  }

  await clickByText(
    browserClient,
    ".nav-item",
    "Workers",
    "the Workers navigation item",
  );
  await waitForExpression(
    browserClient,
    `Boolean(
      document.querySelector(".workers-view") &&
      [...document.querySelectorAll(".worker-row")].some(
        (row) => row.textContent?.includes(${JSON.stringify(name)})
      )
    )`,
    "the registered worker in the owner UI",
    10_000,
    `({
      workersView: Boolean(document.querySelector(".workers-view")),
      rows: [...document.querySelectorAll(".worker-row")]
        .map((row) => row.textContent?.replace(/\\s+/g, " ").trim() || "")
    })`,
  );
  const rowText = await evaluate(
    browserClient,
    `[...document.querySelectorAll(".worker-row")]
      .find((row) => row.textContent?.includes(${JSON.stringify(name)}))
      ?.textContent?.replace(/\\s+/g, " ").trim() || ""`,
  );
  if (
    !rowText.includes("Coder") ||
    !rowText.includes("Reviewer") ||
    !rowText.includes("browser-e2e") ||
    !rowText.includes("No current attestation")
  ) {
    throw new Error(
      `The worker management row did not expose the expected capability and trust state: ${rowText}`,
    );
  }

  await clickElement(
    browserClient,
    ".worker-row__footer .danger-quiet-button",
    "Disable the browser E2E worker",
  );
  await waitForExpression(
    browserClient,
    `Boolean(document.querySelector(".worker-confirm-modal"))`,
    "the worker disable confirmation",
    5_000,
  );
  await clickElement(
    browserClient,
    ".worker-confirm-modal .danger-quiet-button",
    "Confirm worker disable",
  );
  await waitForExpression(
    browserClient,
    `Boolean(
      document.querySelector(".workers-view") &&
      document.body.textContent?.includes("No remote workers registered") &&
      !document.body.textContent?.includes(${JSON.stringify(name)})
    )`,
    "the worker to disappear after disable",
    10_000,
  );
  const inventory = await browserApi(browserClient, "/api/workers");
  if (
    !inventory.ok ||
    !Array.isArray(inventory.body?.workers) ||
    inventory.body.workers.length !== 0
  ) {
    throw new Error(
      `The disabled worker remained in the owner inventory: HTTP ${inventory.status} ${JSON.stringify(
        inventory.body,
      )}`,
    );
  }

  await clickByText(
    browserClient,
    ".nav-item",
    "Tasks",
    "the Tasks navigation item",
  );
  await waitForAuthenticatedWorkspace(browserClient);
  return {
    workerId,
    capabilities: ["coder", "reviewer"],
    attestation: "missing",
    disabled: true,
  };
}

async function selectWorkflowConversation(browserClient, workflowId) {
  const response = await browserApi(browserClient, "/api/workspace");
  const conversations = Array.isArray(response.body?.state?.conversations)
    ? response.body.state.conversations
    : [];
  const conversation = conversations.find((candidate) =>
    Array.isArray(candidate.messages) &&
    candidate.messages.some((message) => message.workflowId === workflowId),
  );
  if (!response.ok || !conversation?.title) {
    throw new Error(
      `Could not find the persisted workflow conversation: HTTP ${response.status} ${JSON.stringify(
        response.body,
      )}`,
    );
  }
  await waitForExpression(
    browserClient,
    `[...document.querySelectorAll(".recent-item")].some(
      (button) => button.textContent?.trim().includes(${JSON.stringify(
        conversation.title,
      )})
    )`,
    "the persisted workflow conversation in the sidebar",
    10_000,
  );
  await clickByText(
    browserClient,
    ".recent-item",
    conversation.title,
    "the persisted workflow conversation",
  );
  await waitForExpression(
    browserClient,
    `document.querySelector(".conversation-heading h1")?.textContent
      ?.trim() === ${JSON.stringify(conversation.title)}`,
    "the persisted workflow conversation to open",
    10_000,
  );
}

async function getWorkspaceId(browserClient) {
  const response = await browserApi(browserClient, "/api/workspaces");
  const id = response.body?.workspaces?.[0]?.id;
  if (!response.ok || typeof id !== "string" || !id) {
    throw new Error(
      `Could not resolve the authenticated workspace: HTTP ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return id;
}

async function enableDagMode(browserClient) {
  await waitForExpression(
    browserClient,
    `[...document.querySelectorAll(".run-mode-option")].some(
      (button) =>
        button.textContent?.trim() === "DAG" &&
        !button.disabled
    )`,
    "the DAG run mode control",
    10_000,
    `({
      runModeControl: Boolean(document.querySelector(".run-mode-control")),
      options: [...document.querySelectorAll(".run-mode-option")].map(
        (button) => ({
          text: button.textContent?.trim(),
          disabled: button.disabled,
          pressed: button.getAttribute("aria-pressed")
        })
      )
    })`,
  );
  await clickByText(
    browserClient,
    ".run-mode-option",
    "DAG",
    "DAG run mode",
  );
  await waitForExpression(
    browserClient,
    `[...document.querySelectorAll(".run-mode-option")].some(
      (button) =>
        button.textContent?.trim() === "DAG" &&
        button.getAttribute("aria-pressed") === "true"
    )`,
    "DAG mode to become active",
  );
}

async function sendDagPrompt(browserClient, prompt) {
  await installChatDiagnostics(browserClient);
  await enableDagMode(browserClient);
  await setTextareaValue(
    browserClient,
    'textarea[aria-label="Message the agent team"]',
    prompt,
  );
  await clickElement(
    browserClient,
    'button[aria-label="Send message"]',
    "Send message",
  );
}

async function installChatDiagnostics(browserClient) {
  await evaluate(
    browserClient,
    `(() => {
      if (window.__tandemE2EChatDiagnostics) return true;
      const diagnostics = {
        requests: [],
        responses: []
      };
      window.__tandemE2EChatDiagnostics = diagnostics;
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof Request
              ? input.url
              : "";
        const isChatRequest = url.includes("/api/chat");
        if (isChatRequest && typeof init?.body === "string") {
          diagnostics.requests.push(init.body);
        }
        const response = await originalFetch(input, init);
        if (isChatRequest) {
          const clone = response.clone();
          clone.text().then(
            (text) => {
              diagnostics.responses.push({
                status: response.status,
                body: text.slice(0, 12_000)
              });
            },
            (error) => {
              diagnostics.responses.push({
                status: response.status,
                body: String(error)
              });
            }
          );
        }
        return response;
      };
      return true;
    })()`,
  );
}

async function runSuccessfulDag(browserClient, { prompt }) {
  await setProviderMode("success");
  const before = new Set(
    (await listWorkflows(browserClient)).map((workflow) => workflow.id),
  );
  await sendDagPrompt(browserClient, prompt);
  await waitForAssistantText(browserClient, expectedAnswer, "completed", 30_000);
  const workflow = await waitForNewWorkflow(
    browserClient,
    before,
    (item) => item.status === "completed",
    30_000,
  );
  const run = await waitForRunForWorkflow(
    browserClient,
    workflow,
    (item) =>
      item.specialistExecutions.length === 4 &&
      item.specialistExecutions.every(
        (execution) => execution.status === "completed",
      ),
    20_000,
  );
  const events = await fetchWorkflowEvents(browserClient, workflow.id);
  assertWorkflowShape(workflow, run, events);
  await waitForProviderIdle(10_000);
  return { workflow, run, events };
}

async function runFailedDag(browserClient, { prompt }) {
  await setProviderMode("failure");
  const before = new Set(
    (await listWorkflows(browserClient)).map((workflow) => workflow.id),
  );
  await sendDagPrompt(browserClient, prompt);
  await waitForAssistantText(browserClient, "", "failed", 30_000);
  const workflow = await waitForNewWorkflow(
    browserClient,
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
  await waitForProviderIdle(10_000);
  const run = await waitForRunForWorkflow(
    browserClient,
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

async function waitForAssistantText(
  browserClient,
  text,
  state,
  timeout = 20_000,
) {
  const stateClass =
    state === "completed"
      ? "message--assistant-completed"
      : state === "failed"
        ? "message--assistant-failed"
        : "message--assistant-cancelled";
  await waitForExpression(
    browserClient,
    `[...document.querySelectorAll(".message--assistant.${stateClass}")]
      .some((message) => {
        const content =
          message.querySelector(".markdown-body")?.textContent?.trim() || "";
        return content.includes(${JSON.stringify(text)});
      })`,
    `an assistant message in the ${state} state${
      text ? ` containing "${text}"` : ""
    }`,
    timeout,
    `({
      messages: [...document.querySelectorAll(".message--assistant")]
        .map((message) => ({
          className: message.className,
          text: message.querySelector(".markdown-body")?.textContent
            ?.replace(/\\s+/g, " ").trim() || ""
        })),
      chatDiagnostics: window.__tandemE2EChatDiagnostics || null
    })`,
  );
}

async function openActivityForMessage(browserClient, text) {
  const opened = await evaluate(
    browserClient,
    `(() => {
      const message = [...document.querySelectorAll(".message--assistant")]
        .find((item) =>
          (item.querySelector(".markdown-body")?.textContent || "")
            .includes(${JSON.stringify(text)})
        );
      if (!(message instanceof HTMLElement)) return false;
      const button = [...message.querySelectorAll(".message-sources button")]
        .find((item) =>
          item.textContent?.includes("View process activity")
        );
      if (!(button instanceof HTMLElement)) return false;
      button.click();
      return true;
    })()`,
  );
  if (!opened) {
    throw new Error(`Could not open process activity for "${text}".`);
  }
}

async function verifyActivityPanel(
  browserClient,
  workflow,
  { expectedExecutionCount },
) {
  await waitForExpression(
    browserClient,
    `Boolean(
      document.querySelector(".message-workflow-panel") &&
      document.querySelector(".message-workflow-events") &&
      document.querySelector(".message-runtime-panel") &&
      document.querySelectorAll(".message-runtime-execution").length === ${expectedExecutionCount}
    )`,
    "the durable workflow and process runtime panels",
    20_000,
    `({
      workflowPanel: Boolean(document.querySelector(".message-workflow-panel")),
      workflowEvents: Boolean(document.querySelector(".message-workflow-events")),
      runtimePanel: Boolean(document.querySelector(".message-runtime-panel")),
      executions: document.querySelectorAll(".message-runtime-execution").length
    })`,
  );
  const panelText = await evaluate(
    browserClient,
    `document.querySelector(".message-workflow-panel")?.textContent
      ?.replace(/\\s+/g, " ").trim() || ""`,
  );
  if (!panelText.includes("Durable workflow")) {
    throw new Error("The durable workflow panel did not render its heading.");
  }
  const runtimeText = await evaluate(
    browserClient,
    `document.querySelector(".message-runtime-panel")?.textContent
      ?.replace(/\\s+/g, " ").trim() || ""`,
  );
  if (!runtimeText.includes("Process-isolated DAG")) {
    throw new Error("The process-isolated DAG panel did not render.");
  }
  const renderedPids = await readRenderedPids(browserClient);
  const workflowPids = workflow.tasks
    .map((task) => task.executionId)
    .filter(Boolean);
  if (!renderedPids.length && workflowPids.length) {
    throw new Error("The runtime panel did not render any specialist PID.");
  }
}

async function readRenderedPids(browserClient) {
  const values = await evaluate(
    browserClient,
    `[...document.querySelectorAll(".message-runtime-execution")]
      .map((item) => {
        const match = item.textContent?.match(/PID\\s+(\\d+)/);
        return match ? Number(match[1]) : null;
      })
      .filter((value) => Number.isInteger(value) && value > 0)`,
  );
  return [...new Set(values)];
}

async function inspectPersistedConversation(browserClient, conversation) {
  const workflow = await fetchWorkflow(browserClient, conversation.workflow.id);
  const run = await fetchRun(browserClient, workflow.agentRunId);
  const events = await fetchWorkflowEvents(browserClient, workflow.id);
  assertWorkflowShape(workflow, run, events);
  return {
    workflow,
    run,
    events,
    answer: expectedAnswer,
    pids: run.specialistExecutions.map((execution) => execution.pid),
  };
}

function assertWorkflowShape(workflow, run, events) {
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

async function waitForNewConversation(browserClient) {
  await waitForExpression(
    browserClient,
    `Boolean(
      document.querySelector(".conversation") &&
      document.querySelector('textarea[aria-label="Message the agent team"]') &&
      !document.querySelector(".user-bubble")
    )`,
    "a blank conversation for the next scenario",
    10_000,
  );
}

async function listWorkflows(browserClient) {
  const response = await browserApi(
    browserClient,
    "/api/agent-workflows?limit=20",
  );
  if (!response.ok || !Array.isArray(response.body?.workflows)) {
    throw new Error(
      `Could not list workflows: HTTP ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body.workflows;
}

async function fetchWorkflow(browserClient, workflowId) {
  const response = await browserApi(
    browserClient,
    `/api/agent-workflows/${encodeURIComponent(workflowId)}`,
  );
  if (!response.ok) {
    throw new Error(
      `Could not load workflow ${workflowId}: HTTP ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}

async function fetchRun(browserClient, runId) {
  const response = await browserApi(
    browserClient,
    `/api/agent-runs/${encodeURIComponent(runId)}`,
  );
  if (!response.ok) {
    throw new Error(
      `Could not load run ${runId}: HTTP ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}

async function fetchWorkflowEvents(browserClient, workflowId) {
  const response = await browserApi(
    browserClient,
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
}

async function waitForNewWorkflow(
  browserClient,
  previousIds,
  predicate,
  timeout,
) {
  return waitForValue(
    async () => {
      const workflows = await listWorkflows(browserClient);
      return workflows.find(
        (workflow) =>
          !previousIds.has(workflow.id) && predicate(workflow),
      );
    },
    "a new workflow in the expected state",
    timeout,
  );
}

async function waitForWorkflowStatus(
  browserClient,
  workflowId,
  status,
  timeout,
) {
  return waitForValue(
    async () => {
      const workflow = await fetchWorkflow(browserClient, workflowId);
      return workflow.status === status ? workflow : null;
    },
    `workflow ${workflowId} to become ${status}`,
    timeout,
  );
}

async function waitForRunForWorkflow(
  browserClient,
  workflow,
  predicate,
  timeout,
) {
  if (!workflow.agentRunId) {
    throw new Error(`Workflow ${workflow.id} does not reference an agent run.`);
  }
  return waitForValue(
    async () => {
      const run = await fetchRun(browserClient, workflow.agentRunId);
      return predicate(run) ? run : null;
    },
    `run ${workflow.agentRunId} to persist the expected specialist evidence`,
    timeout,
  );
}

async function waitForRunningPids(browserClient, workflow, timeout) {
  return waitForValue(
    async () => {
      const run = await fetchRun(browserClient, workflow.agentRunId);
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
}

async function browserApi(browserClient, path, options = {}) {
  const method = options.method || "GET";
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
}

async function setProviderMode(mode) {
  const response = await fetch(`${providerState.baseUrl.replace("/v1", "")}/__mode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) {
    throw new Error(`Could not set provider mode: HTTP ${response.status}`);
  }
  providerState.mode = mode;
}

async function waitForProviderIdle(timeout) {
  await waitForValue(
    async () => providerState.activeRequests === 0,
    "all fake provider requests to finish",
    timeout,
  );
}

async function waitForProviderActivity(minimum, timeout) {
  await waitForValue(
    async () => providerState.activeRequests >= minimum,
    `at least ${minimum} active fake provider requests`,
    timeout,
  );
}

async function assertProcessesReaped(pids, label) {
  const normalized = [...new Set(pids)].filter(
    (pid) => Number.isInteger(pid) && pid > 0,
  );
  if (!normalized.length) {
    throw new Error(`No PIDs were captured for ${label}.`);
  }
  await waitForValue(
    async () => normalized.every((pid) => !isProcessAlive(pid)),
    `${label} to exit`,
    15_000,
  );
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function waitForValue(probe, label, timeout) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(150);
  }
  throw new Error(
    `Timed out waiting for ${label}.${
      lastError ? ` Last error: ${lastError.message}` : ""
    }`,
  );
}

async function getFreePort() {
  const server = createNetServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await closeServer(server);
  if (!port) throw new Error("Could not reserve a local test port.");
  return port;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The fake provider did not expose a TCP address.");
  }
  return address;
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

async function waitForHttp(url, timeout) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  throw new Error(
    `The API did not become ready at ${url}: ${
      lastError instanceof Error ? lastError.message : "unknown error"
    }`,
  );
}

async function waitForChildExit(child, timeout) {
  if (child.exitCode !== null) return true;
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    delay(timeout),
  ]);
  return child.exitCode !== null;
}

async function terminateProcessTree(pid) {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The process tree may already have exited.
      }
    }
    return;
  }

  await new Promise((resolve) => {
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.once("error", resolve);
    killer.once("exit", resolve);
  });
}

async function removeDirectoryWithRetry(directory) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 39) {
        console.warn(
          `Could not remove temporary directory ${directory}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }
      await delay(250);
    }
  }
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2_000_000) {
      throw new Error("The fake provider request exceeded 2 MB.");
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function jsonResponse(response, status, payload) {
  if (response.headersSent || response.destroyed) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}
