import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clickElement,
  createClient,
  createTarget,
  delay,
  findEdgeExecutable,
  navigate,
  pressKey,
  setTextareaValue,
  waitForBrowser,
  waitForExpression,
} from "./lib/browser-cdp.mjs";
import {
  enableDagMode,
  openActivityForMessage,
  readRenderedPids,
  registerThroughUi,
  selectWorkflowConversation,
  verifyActivityPanel,
  verifyWorkerManagementUi,
  waitForAssistantText,
  waitForAuthenticatedWorkspace,
  waitForNewConversation,
} from "./browser-e2e/navigation.mjs";
import {
  assertProcessesReaped,
  closeServer,
  getFreePort,
  listen,
  removeDirectoryWithRetry,
  terminateProcessTree,
  waitForChildExit,
  waitForHttp,
} from "./browser-e2e/process-helpers.mjs";
import {
  createProviderHarness,
  expectedAnswer,
} from "./browser-e2e/provider.mjs";
import {
  createWorkflowApi,
  inspectPersistedConversation,
  runFailedDag,
  runSuccessfulDag,
} from "./browser-e2e/workflows.mjs";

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
const expectedRoles = [
  "researcher",
  "coder",
  "reviewer",
  "synthesizer",
];
const profileDir = mkdtempSync(join(tmpdir(), "tandem-browser-e2e-"));
const dataDir = mkdtempSync(join(tmpdir(), "tandem-browser-e2e-data-"));
const providerHarness = createProviderHarness();
const {
  state: providerState,
  heldResponses,
  server: provider,
} = providerHarness;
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
  await registerThroughUi(client, { email, password, displayName });
  await waitForAuthenticatedWorkspace(client);
  const workflowApi = createWorkflowApi(client, () => workspaceId);
  workspaceId = await workflowApi.resolveWorkspaceId();
  const workerManagement = await verifyWorkerManagementUi(
    client,
    workflowApi,
  );

  const successConversation = await runSuccessfulDag(client, {
    prompt: "Build a browser-verified durable DAG delivery plan.",
    workflowApi,
    provider: providerHarness,
    expectedAnswer,
    expectedRoles,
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
    workflowApi,
    successConversation,
    expectedAnswer,
    expectedRoles,
  );
  await navigate(client, appUrl);
  await waitForAuthenticatedWorkspace(client);
  await selectWorkflowConversation(
    client,
    workflowApi,
    successConversation.workflow.id,
  );
  await waitForAssistantText(client, expectedAnswer, "completed");
  const persistedAfterReload = await inspectPersistedConversation(
    workflowApi,
    persistedBeforeReload,
    expectedAnswer,
    expectedRoles,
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
    workflowApi,
    provider: providerHarness,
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

  await providerHarness.setMode("success");
  await clickElement(
    client,
    ".resume-workflow-button",
    "Resume the failed workflow",
  );
  await waitForAssistantText(client, expectedAnswer, "completed", 30_000);
  const resumedWorkflow = await workflowApi.waitForWorkflowStatus(
    failureConversation.workflow.id,
    "completed",
    30_000,
  );
  const resumedRun = await workflowApi.waitForRunForWorkflow(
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
  const resumedEvents = await workflowApi.fetchEvents(resumedWorkflow.id);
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
  await providerHarness.waitIdle(10_000);
  await assertProcessesReaped(
    resumedRun.specialistExecutions.map((item) => item.pid),
    "resumed workflow specialist processes",
  );

  await pressKey(client, "n", { ctrlKey: true });
  await waitForNewConversation(client);
  await providerHarness.setMode("delayed");
  const workflowIdsBeforeCancel = new Set(
    (await workflowApi.listWorkflows()).map((workflow) => workflow.id),
  );
  await enableDagMode(client);
  await setTextareaValue(
    client,
    'textarea[aria-label="Message the agent team"]',
    "Start a workflow and cancel it while specialist workers are active.",
  );
  await clickElement(client, 'button[aria-label="Send message"]', "Send message");

  const runningWorkflow = await workflowApi.waitForNewWorkflow(
    workflowIdsBeforeCancel,
    (workflow) => workflow.status === "running",
    20_000,
  );
  const runningPids = await workflowApi.waitForRunningPids(
    runningWorkflow,
    20_000,
  );
  if (!runningPids.length) {
    throw new Error("No running specialist PID was persisted before cancellation.");
  }
  await providerHarness.waitActivity(1, 10_000);

  await clickElement(client, 'button[aria-label="Stop"]', "Stop the workflow");
  const cancelledWorkflow = await workflowApi.waitForWorkflowStatus(
    runningWorkflow.id,
    "cancelled",
    20_000,
  );
  await waitForAssistantText(client, "", "cancelled", 15_000);
  await providerHarness.waitIdle(15_000);
  await assertProcessesReaped(
    runningPids,
    "cancelled workflow specialist processes",
  );

  const cancelledRun = await workflowApi.request(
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
