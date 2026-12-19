import {
  clickByText,
  clickElement,
  evaluate,
  setInputValue,
  setTextareaValue,
  waitForExpression,
} from "../lib/browser-cdp.mjs";

export async function registerThroughUi(
  browserClient,
  { email, password, displayName },
) {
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

export async function waitForAuthenticatedWorkspace(browserClient) {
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

export async function verifyWorkerManagementUi(browserClient, workflowApi) {
  const name = `Browser E2E worker ${Date.now()}`;
  const registration = await workflowApi.request("/api/workers/register", {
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
  const inventory = await workflowApi.request("/api/workers");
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

export async function selectWorkflowConversation(
  browserClient,
  workflowApi,
  workflowId,
) {
  const response = await workflowApi.request("/api/workspace");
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

export async function enableDagMode(browserClient) {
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

export async function sendDagPrompt(browserClient, prompt) {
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

export async function waitForAssistantText(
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

export async function openActivityForMessage(browserClient, text) {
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

export async function verifyActivityPanel(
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

export async function readRenderedPids(browserClient) {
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

export async function waitForNewConversation(browserClient) {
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
