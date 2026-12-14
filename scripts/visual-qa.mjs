import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clickElement,
  createClient,
  createTarget,
  delay,
  evaluate,
  findEdgeExecutable,
  navigate,
  pressKey,
  setTextareaValue,
  setViewport,
  waitForBrowser,
  waitForExpression,
} from "./lib/browser-cdp.mjs";

const appUrl = process.env.TANDEM_APP_URL || "http://127.0.0.1:8787";
const edgePath = findEdgeExecutable();

if (!edgePath) {
  throw new Error("Microsoft Edge was not found. Set EDGE_PATH to its executable.");
}

const viewports = [
  { name: "desktop", width: 1440, height: 1000, mobile: false },
  { name: "mobile", width: 390, height: 844, mobile: true },
];
const requiredSelectors = [
  ".topbar",
  ".conversation",
  ".user-bubble",
  ".artifact-card",
  ".composer",
];
const qaDisplayName = "Visual QA";
const qaPassword = "TandemVisualQA2026!";
const qaEmail = `visual-qa-${Date.now()}-${Math.floor(
  Math.random() * 1_000_000,
)}@example.com`;
const qaBootstrapEmail = `visual-qa-bootstrap-${Date.now()}-${Math.floor(
  Math.random() * 1_000_000,
)}@example.com`;
const profileDir = mkdtempSync(join(tmpdir(), "tandem-visual-qa-"));
const port = 9200 + Math.floor(Math.random() * 500);
const browser = spawn(
  edgePath,
  [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ],
  { stdio: "ignore", windowsHide: true },
);

async function verifyAuthScreen(client) {
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".auth-shell") && document.querySelector(".auth-form"))`,
    "the authentication screen",
  );
  const loginView = await evaluate(
    client,
    `(() => {
      const tabs = [...document.querySelectorAll(".auth-mode-switch button")];
      return {
        heading: document.querySelector(".auth-panel h2")?.textContent?.trim() || "",
        tabs: tabs.map((tab) => tab.textContent?.trim()),
        fieldCount: document.querySelectorAll(".auth-form input").length
      };
    })()`,
  );
  if (
    loginView.heading !== "Sign in to Tandem" ||
    !loginView.tabs.includes("Sign in") ||
    !loginView.tabs.includes("Create account") ||
    loginView.fieldCount !== 2
  ) {
    throw new Error(`Unexpected login screen: ${JSON.stringify(loginView)}`);
  }

  const switched = await evaluate(
    client,
    `(() => {
      const button = [...document.querySelectorAll(".auth-mode-switch button")]
        .find((item) => item.textContent?.trim() === "Create account");
      if (!button) return false;
      button.click();
      return true;
    })()`,
  );
  if (!switched) throw new Error("Could not open the registration form.");
  await waitForExpression(
    client,
    `document.querySelectorAll(".auth-form input").length === 3`,
    "the registration form",
    5_000,
  );
  const registerView = await evaluate(
    client,
    `(() => ({
      heading: document.querySelector(".auth-panel h2")?.textContent?.trim() || "",
      labels: [...document.querySelectorAll(".auth-form label > span")]
        .map((label) => label.textContent?.trim())
    }))()`,
  );
  if (
    registerView.heading !== "Start a workspace" ||
    !["Display name", "Email", "Password"].every((label) =>
      registerView.labels.includes(label),
    )
  ) {
    throw new Error(
      `Unexpected registration screen: ${JSON.stringify(registerView)}`,
    );
  }
  return { login: loginView, register: registerView };
}

async function registerAccount(client, email, displayName) {
  return evaluate(
    client,
    `(async () => {
      const response = await fetch("/api/auth/register", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          displayName: ${JSON.stringify(displayName)},
          email: ${JSON.stringify(email)},
          password: ${JSON.stringify(qaPassword)}
        })
      });
      const payload = await response.json().catch(() => ({}));
      return {
        ok: response.ok,
        status: response.status,
        email: payload.user?.email || "",
        displayName: payload.user?.displayName || "",
        workspaceCount: payload.workspaces?.length ?? -1,
        message: payload.error?.message || payload.message || ""
      };
    })()`,
  );
}

async function logoutAccount(client) {
  return evaluate(
    client,
    `(async () => {
      const csrfCookie = document.cookie
        .split("; ")
        .find((entry) => entry.startsWith("tandem_csrf="));
      const csrfToken = decodeURIComponent(csrfCookie?.split("=").slice(1).join("=") || "");
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "X-CSRF-Token": csrfToken
        }
      });
      return response.ok;
    })()`,
  );
}

async function registerQaAccount(client) {
  let registration = await registerAccount(client, qaEmail, qaDisplayName);
  let expectedEmail = qaEmail;
  if (!registration.ok) {
    throw new Error(
      `Could not register the visual QA account: HTTP ${
        registration.status
      } ${registration.message || ""}`.trim(),
    );
  }

  // The first account in an older database can claim legacy anonymous
  // workspaces. Use it only as a bootstrap account so the final QA account
  // still exercises automatic starter-workspace creation.
  if (registration.workspaceCount > 0) {
    if (!(await logoutAccount(client))) {
      throw new Error("Could not log out the legacy-workspace bootstrap account.");
    }
    registration = await registerAccount(client, qaBootstrapEmail, qaDisplayName);
    expectedEmail = qaBootstrapEmail;
    if (!registration.ok || registration.workspaceCount !== 0) {
      throw new Error(
        `The final QA account did not start without a workspace: ${JSON.stringify(
          registration,
        )}`,
      );
    }
  }

  if (
    registration.email !== expectedEmail ||
    registration.displayName !== qaDisplayName ||
    registration.workspaceCount !== 0
  ) {
    throw new Error(
      `Registration returned an unexpected account: ${JSON.stringify(registration)}`,
    );
  }
  return registration;
}

async function waitForAuthenticatedWorkspace(client) {
  await waitForExpression(
    client,
    `Boolean(
      document.querySelector(".workspace-switcher") &&
      document.querySelector(".topbar") &&
      document.querySelector(".conversation") &&
      document.querySelector(".composer")
    )`,
    "the authenticated workspace shell",
    30_000,
  );
  await delay(800);
  const workspace = await evaluate(
    client,
    `(() => ({
      name: document.querySelector(".workspace-switcher__copy > span")?.textContent?.trim() || "",
      account: document.querySelector(".sidebar-account__copy > span")?.textContent?.trim() || "",
      email: document.querySelector(".sidebar-account__copy small")?.textContent?.trim() || "",
      authority: document.querySelector(".sidebar-access-row")?.textContent?.replace(/\\s+/g, " ").trim() || ""
    }))()`,
  );
  if (
    !workspace.name ||
    workspace.account !== qaDisplayName ||
    workspace.email !== qaEmail
  ) {
    throw new Error(
      `The starter workspace was not restored for the QA account: ${JSON.stringify(
        workspace,
      )}`,
    );
  }
  return workspace;
}

async function inspectViewport(client, viewport) {
  await setViewport(client, viewport);
  await delay(800);

  const expression = `(() => {
    const selectors = ${JSON.stringify(requiredSelectors)};
    const viewportWidth = window.innerWidth;
    const boxes = selectors.map((selector) => {
      const element = document.querySelector(selector);
      if (!element) return { selector, missing: true };
      const rect = element.getBoundingClientRect();
      return {
        selector,
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        clipped: rect.left < -1 || rect.right > viewportWidth + 1
      };
    });
    return {
      viewportWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      boxes,
      title: document.title
    };
  })()`;
  const evaluation = await client.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
  });
  const result = evaluation.result.value;
  if (!result?.title.includes("Tandem")) {
    throw new Error(`The app did not render for ${viewport.name}.`);
  }

  const problems = result.boxes.filter(
    (box) => box.missing || box.clipped || box.width <= 0,
  );
  if (problems.length) {
    throw new Error(
      `${viewport.name} layout overflow: ${JSON.stringify(problems)}`,
    );
  }
  if (result.documentWidth > result.viewportWidth + 1) {
    throw new Error(
      `${viewport.name} document width ${result.documentWidth} exceeds ${result.viewportWidth}.`,
    );
  }

  const screenshot = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  const output = `tandem-final-${viewport.width}.png`;
  writeFileSync(output, Buffer.from(screenshot.data, "base64"));
  return { ...result, output };
}

async function injectProcessRuntimePreview(client) {
  const injection = await evaluate(
    client,
    `(async () => {
      const csrfCookie = document.cookie
        .split("; ")
        .find((entry) => entry.startsWith("tandem_csrf="));
      const csrfToken = decodeURIComponent(
        csrfCookie?.split("=").slice(1).join("=") || ""
      );
      const workspaceListResponse = await fetch("/api/workspaces", {
        headers: { Accept: "application/json" }
      });
      const workspaceList = await workspaceListResponse.json();
      const workspaceId = workspaceList.workspaces?.[0]?.id;
      if (!workspaceListResponse.ok || !workspaceId) {
        return {
          ok: false,
          status: workspaceListResponse.status,
          message: "No authenticated workspace was available."
        };
      }
      const headers = {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
        "x-workspace-id": workspaceId
      };
      const recordResponse = await fetch("/api/workspace", { headers });
      const record = await recordResponse.json();
      if (!recordResponse.ok || !record?.state?.conversations?.length) {
        return {
          ok: false,
          status: recordResponse.status,
          message: record?.error?.message || "Workspace snapshot was unavailable."
        };
      }

      const state = structuredClone(record.state);
      const conversation =
        state.conversations.find(
          (item) => item.id === state.activeConversationId
        ) || state.conversations[0];
      const timestamp = new Date().toISOString();
      const runId = "qa-process-run";
      const roles = ["researcher", "coder", "reviewer", "synthesizer"];
      const roleNames = ["Researcher", "Coder", "Reviewer", "Synthesizer"];
      const roleModels = [
        "research-model",
        "coding-model",
        "review-model",
        "synthesis-model"
      ];
      const executionIds = roles.map((role) => "qa-execution-" + role);
      const pids = [41001, 41002, 41003, 41004];
      const specialistExecutions = roles.map((role, index) => ({
        id: executionIds[index],
        workspaceId,
        runId,
        role,
        sequence: index + 1,
        status: "completed",
        pid: pids[index],
        provider: "qa-provider",
        model: roleModels[index],
        input: roleNames[index] + " input",
        output: roleNames[index] + " completed its assigned stage.",
        error: null,
        toolCallCount: index === 0 ? 2 : index === 1 ? 1 : index === 2 ? 1 : 0,
        usage: null,
        startedAt: timestamp,
        completedAt: timestamp
      }));
      const handoffs = roles.slice(0, 3).map((role, index) => ({
        id: "qa-handoff-" + (index + 1),
        workspaceId,
        runId,
        producerRole: role,
        consumerRole: roles[index + 1],
        sequence: index + 1,
        payload: {
          task: roleNames[index] + " handoff",
          output: roleNames[index] + " evidence passed to " + roleNames[index + 1] + ".",
          toolCallCount: specialistExecutions[index].toolCallCount,
          usage: null
        },
        preview:
          roleNames[index] + " evidence passed to " + roleNames[index + 1] + ".",
        toolCallCount: specialistExecutions[index].toolCallCount,
        createdAt: timestamp
      }));
      const toolActivities = [
        {
          callId: "qa-tool-1",
          sequence: 1,
          name: "repository_tree",
          status: "completed",
          executionId: executionIds[0],
          arguments: { depth: 2 },
          result: { files: ["src/App.tsx", "server/app.mjs"] },
          durationMs: 42
        },
        {
          callId: "qa-tool-2",
          sequence: 2,
          name: "repository_read",
          status: "completed",
          executionId: executionIds[0],
          arguments: { path: "server/app.mjs" },
          result: { content: "Repository evidence loaded." },
          durationMs: 24
        },
        {
          callId: "qa-tool-3",
          sequence: 3,
          name: "repository_propose",
          status: "completed",
          executionId: executionIds[1],
          arguments: { files: ["src/example.ts"] },
          result: { proposalId: "qa-proposal" },
          durationMs: 31
        },
        {
          callId: "qa-tool-4",
          sequence: 4,
          name: "repository_read",
          status: "completed",
          executionId: executionIds[2],
          arguments: { path: "src/example.ts" },
          result: { content: "Review evidence loaded." },
          durationMs: 17
        }
      ];
      conversation.messages.push(
        {
          id: "qa-process-user",
          role: "user",
          content: "Show the process-isolated specialist evidence.",
          createdAt: timestamp
        },
        {
          id: "qa-process-assistant",
          role: "assistant",
          content:
            "The process-isolated run completed. Researcher, Coder, Reviewer, and Synthesizer executed in separate worker processes, with three persisted handoffs.",
          createdAt: timestamp,
          runId,
          durationMs: 1280,
          toolCallCount: 4,
          toolActivities,
          specialistExecutions,
          handoffs,
          pending: false,
          cancelled: false,
          failed: false
        }
      );
      conversation.updatedAt = timestamp;
      if (Array.isArray(state.agents)) {
        const modelByRole = Object.fromEntries(
          roles.map((role, index) => [role, roleModels[index]])
        );
        state.agents = state.agents.map((agent) =>
          modelByRole[agent.id]
            ? { ...agent, model: modelByRole[agent.id] }
            : agent
        );
      }

      const saveResponse = await fetch("/api/workspace", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          state,
          revision: record.revision
        })
      });
      const savePayload = await saveResponse.json();
      return {
        ok: saveResponse.ok,
        status: saveResponse.status,
        workspaceId,
        revision: savePayload.revision,
        message: savePayload?.error?.message || ""
      };
    })()`,
  );
  if (!injection.ok) {
    throw new Error(
      `Could not inject the process runtime QA fixture: ${JSON.stringify(
        injection,
      )}`,
    );
  }
  return injection;
}

async function openProcessRuntimePreview(client) {
  const opened = await evaluate(
    client,
    `(() => {
      const messages = [...document.querySelectorAll(".message--assistant")];
      const message = [...messages]
        .reverse()
        .find((item) =>
          item.textContent?.includes("process-isolated run completed")
        );
      if (!(message instanceof HTMLElement)) return false;
      const button = [...message.querySelectorAll("button")].find((item) =>
        item.textContent?.includes("View process activity")
      );
      if (!(button instanceof HTMLElement)) return false;
      button.click();
      return true;
    })()`,
  );
  if (!opened) {
    throw new Error("Could not open the process runtime evidence panel.");
  }
  await waitForExpression(
    client,
    `Boolean(
      document.querySelector(".message-runtime-panel") &&
      document.querySelectorAll(".message-runtime-execution").length === 4 &&
      document.querySelectorAll(".message-handoff-row").length === 3
    )`,
    "the process runtime evidence panel",
  );
  await ensureProcessPanelVisible(client);
}

async function ensureProcessPanelVisible(client) {
  const geometry = await evaluate(
    client,
    `(async () => {
      const panel = document.querySelector(".message-runtime-panel");
      const scroll = panel?.closest(".chat-scroll");
      const composer = document.querySelector(".composer");
      if (!(panel instanceof HTMLElement) || !(scroll instanceof HTMLElement)) {
        return { missing: true };
      }
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      );
      const scrollRect = scroll.getBoundingClientRect();
      const composerRect = composer?.getBoundingClientRect();
      const availableBottom = composerRect
        ? Math.min(window.innerHeight, composerRect.top)
        : window.innerHeight;
      const availableHeight = Math.max(
        120,
        availableBottom - scrollRect.top - 16
      );
      let panelRect = panel.getBoundingClientRect();
      const centeredTop =
        scrollRect.top +
        8 +
        Math.max(0, (availableHeight - panelRect.height) / 2);
      scroll.scrollTop += panelRect.top - centeredTop;
      panelRect = panel.getBoundingClientRect();
      if (panelRect.bottom > availableBottom - 8) {
        scroll.scrollTop += panelRect.bottom - availableBottom + 8;
      }
      panelRect = panel.getBoundingClientRect();
      if (panelRect.top < scrollRect.top + 1) {
        scroll.scrollTop -= scrollRect.top + 1 - panelRect.top;
      }
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      );
      return { missing: false };
    })()`,
  );
  if (geometry.missing) {
    throw new Error("The process runtime panel could not be positioned.");
  }
  await delay(250);
}

async function captureProcessRuntimeViewport(client, viewport) {
  await setViewport(client, viewport);
  await delay(700);
  await ensureProcessPanelVisible(client);
  const result = await evaluate(
    client,
    `(() => {
      const panel = document.querySelector(".message-runtime-panel");
      const badge = document.querySelector(".message-process-badge");
      const composer = document.querySelector(".composer");
      const agentNames = [...document.querySelectorAll(".agent-copy strong")]
        .map((item) => item.textContent?.trim() || "");
      const executions = [...document.querySelectorAll(
        ".message-runtime-execution"
      )];
      const handoffs = [...document.querySelectorAll(".message-handoff-row")];
      if (!(panel instanceof HTMLElement)) return { missing: true };
      const panelRect = panel.getBoundingClientRect();
      const badgeRect = badge?.getBoundingClientRect();
      const composerRect = composer?.getBoundingClientRect();
      return {
        missing: false,
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        panel: {
          left: Math.round(panelRect.left),
          right: Math.round(panelRect.right),
          top: Math.round(panelRect.top),
          bottom: Math.round(panelRect.bottom),
          width: Math.round(panelRect.width),
          height: Math.round(panelRect.height)
        },
        composerTop: composerRect ? Math.round(composerRect.top) : null,
        badgeVisible: Boolean(
          badgeRect && badgeRect.width > 0 && badgeRect.height > 0
        ),
        agentNames,
        executionCount: executions.length,
        handoffCount: handoffs.length,
        pids: executions.map((item) =>
          item.textContent?.match(/PID \\d+/)?.[0] || ""
        ),
        executionIds: executions.map(
          (item) => item.querySelector(".runtime-id")?.textContent?.trim() || ""
        ),
        models: executions.map(
          (item) => item.querySelector(".runtime-model")?.textContent?.trim() || ""
        )
      };
    })()`,
  );
  if (result.missing) {
    throw new Error(`The process runtime panel is missing at ${viewport.width}px.`);
  }
  if (
    result.documentWidth > result.viewportWidth + 1 ||
    result.panel.left < -1 ||
    result.panel.right > result.viewportWidth + 1 ||
    result.panel.width > result.viewportWidth + 1 ||
    result.panel.top < -1 ||
    (result.composerTop !== null && result.panel.bottom > result.composerTop - 1)
  ) {
    throw new Error(
      `The process runtime panel overflowed at ${viewport.width}px: ${JSON.stringify(
        result,
      )}`,
    );
  }
  if (
    !result.badgeVisible ||
    result.executionCount !== 4 ||
    result.handoffCount !== 3 ||
    result.pids.some((pid) => !pid) ||
    result.executionIds.some((executionId) => !executionId) ||
    result.models.join("|") !==
      ["research-model", "coding-model", "review-model", "synthesis-model"].join("|")
  ) {
    throw new Error(
      `The process runtime evidence is incomplete: ${JSON.stringify(result)}`,
    );
  }
  const requiredAgentNames = ["Researcher", "Coder", "Reviewer", "Synthesizer"];
  const staleAgentNames = ["Iris", "Kai", "Noa", "Solein", "Solen", "Mara"];
  if (
    requiredAgentNames.some((name) => !result.agentNames.includes(name)) ||
    staleAgentNames.some((name) => result.agentNames.includes(name))
  ) {
    throw new Error(
      `The live agent panel contains stale role labels: ${JSON.stringify(
        result.agentNames,
      )}`,
    );
  }

  const screenshot = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  const output = `tandem-process-runtime-${viewport.width}.png`;
  writeFileSync(output, Buffer.from(screenshot.data, "base64"));
  return { ...result, output };
}

async function captureExecutionGraphViewport(client, viewport) {
  await setViewport(client, viewport);
  await delay(500);
  const result = await evaluate(
    client,
    `(() => {
      const page = document.querySelector(".agents-view");
      const scroll = document.querySelector(".agents-view .page-scroll");
      if (!(page instanceof HTMLElement)) return { missing: true };
      if (scroll instanceof HTMLElement) scroll.scrollTop = 0;
      const cards = [...document.querySelectorAll(".agents-view .agent-card")];
      const names = cards.map(
        (card) => card.querySelector("header strong")?.textContent?.trim() || ""
      );
      const models = cards.map(
        (card) => card.querySelector(".agent-model-route strong")?.textContent?.trim() || ""
      );
      const cardRects = cards.map((card) => {
        const rect = card.getBoundingClientRect();
        return { left: Math.round(rect.left), right: Math.round(rect.right) };
      });
      const text = page.textContent || "";
      return {
        missing: false,
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        heading: page.querySelector("h1")?.textContent?.trim() || "",
        names,
        models,
        cardRects,
        hasAddCard: Boolean(page.querySelector(".agent-add-card")),
        hasCreateAction: /New specialist|Add a specialist|Configure agent/.test(text),
        hasStaleNames: /\\b(Mara|Iris|Kai|Noa|Solen|Solein)\\b/.test(text),
        contractActionCount: [...page.querySelectorAll("button")].filter(
          (button) => button.textContent?.includes("View execution contract")
        ).length
      };
    })()`,
  );
  if (result.missing) {
    throw new Error("The execution graph page is missing.");
  }
  const expectedNames = ["Researcher", "Coder", "Reviewer", "Synthesizer"];
  const expectedModels = [
    "research-model",
    "coding-model",
    "review-model",
    "synthesis-model",
  ];
  if (
    result.heading !== "Four forked specialists" ||
    result.documentWidth > result.viewportWidth + 1 ||
    result.names.join("|") !== expectedNames.join("|") ||
    result.models.join("|") !== expectedModels.join("|") ||
    result.cardRects.some(
      (rect) => rect.left < -1 || rect.right > result.viewportWidth + 1,
    ) ||
    result.hasAddCard ||
    result.hasCreateAction ||
    result.hasStaleNames ||
    result.contractActionCount !== 4
  ) {
    throw new Error(
      `The execution graph page is inconsistent at ${viewport.width}px: ${JSON.stringify(
        result,
      )}`,
    );
  }

  const screenshot = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  const output = `tandem-execution-graph-${viewport.width}.png`;
  writeFileSync(output, Buffer.from(screenshot.data, "base64"));
  return { ...result, output };
}

async function clickTab(client, tabName) {
  const clicked = await evaluate(
    client,
    `(() => {
      const tab = [...document.querySelectorAll(".code-tabs [role='tab']")]
        .find((item) => item.textContent?.trim() === ${JSON.stringify(tabName)});
      if (!(tab instanceof HTMLElement)) return false;
      tab.click();
      return true;
    })()`,
  );
  if (!clicked) throw new Error(`Could not open the ${tabName} code tab.`);
  await delay(250);
}

async function openArtifactDrawer(client) {
  await clickElement(client, ".artifact-card", "the artifact review card");
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".code-drawer[role='dialog']"))`,
    "the code review drawer",
  );
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".code-editor"))`,
    "the code editor",
  );
}

async function inspectOverlayShortcutGuard(
  client,
  overlayName,
  expectedDialogSelector,
) {
  const before = await evaluate(
    client,
    `({ recentItems: document.querySelectorAll(".recent-item").length })`,
  );
  await pressKey(client, "k", { ctrlKey: true });
  const afterCommand = await evaluate(
    client,
    `({
      dialogs: document.querySelectorAll(
        '[role="dialog"][aria-modal="true"]'
      ).length,
      expectedOverlay: Boolean(document.querySelector(${JSON.stringify(
        expectedDialogSelector,
      )})),
      commandOpen: Boolean(document.querySelector(".command-palette"))
    })`,
  );
  if (
    afterCommand.dialogs !== 1 ||
    !afterCommand.expectedOverlay ||
    afterCommand.commandOpen
  ) {
    throw new Error(
      `Ctrl+K stacked an overlay while ${overlayName} was open: ${JSON.stringify(
        afterCommand,
      )}`,
    );
  }

  await pressKey(client, "n", { ctrlKey: true });
  const afterNewTask = await evaluate(
    client,
    `({
      dialogs: document.querySelectorAll(
        '[role="dialog"][aria-modal="true"]'
      ).length,
      expectedOverlay: Boolean(document.querySelector(${JSON.stringify(
        expectedDialogSelector,
      )})),
      recentItems: document.querySelectorAll(".recent-item").length
    })`,
  );
  if (
    afterNewTask.dialogs !== 1 ||
    !afterNewTask.expectedOverlay ||
    afterNewTask.recentItems !== before.recentItems
  ) {
    throw new Error(
      `Ctrl+N changed workspace state while ${overlayName} was open: ${JSON.stringify(
        afterNewTask,
      )}`,
    );
  }
  return { before, afterCommand, afterNewTask };
}

async function captureCodeHistoryViewport(client, viewport) {
  await setViewport(client, viewport);
  await delay(700);
  const result = await evaluate(
    client,
    `(() => {
      const dialog = document.querySelector(".code-drawer");
      const history = document.querySelector(".proposal-history");
      const quota = document.querySelector(".proposal-quota");
      if (!(dialog instanceof HTMLElement) || !(history instanceof HTMLElement)) {
        return { missing: true };
      }
      const dialogRect = dialog.getBoundingClientRect();
      const historyRect = history.getBoundingClientRect();
      const quotaRect = quota?.getBoundingClientRect();
      return {
        missing: false,
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        dialog: {
          left: Math.round(dialogRect.left),
          right: Math.round(dialogRect.right),
          width: Math.round(dialogRect.width),
          height: Math.round(dialogRect.height)
        },
        history: {
          left: Math.round(historyRect.left),
          right: Math.round(historyRect.right),
          width: Math.round(historyRect.width)
        },
        quotaVisible: Boolean(quotaRect && quotaRect.width > 0 && quotaRect.height > 0),
        statuses: [...document.querySelectorAll(".proposal-status")]
          .map((item) => item.textContent?.trim() || ""),
        auditEventCount: document.querySelectorAll(
          ".proposal-history-card__audit li"
        ).length
      };
    })()`,
  );
  if (result.missing) {
    throw new Error(`The code history view is missing at ${viewport.width}px.`);
  }
  if (
    result.documentWidth > result.viewportWidth + 1 ||
    result.dialog.left < -1 ||
    result.dialog.right > result.viewportWidth + 1 ||
    result.dialog.width > result.viewportWidth + 1 ||
    result.history.left < -1 ||
    result.history.right > result.viewportWidth + 1
  ) {
    throw new Error(
      `Code history overflowed at ${viewport.width}px: ${JSON.stringify(
        result,
      )}`,
    );
  }
  if (
    !result.quotaVisible ||
    !result.statuses.includes("Rejected") ||
    !result.statuses.includes("Applied") ||
    result.auditEventCount < 3
  ) {
    throw new Error(
      `The proposal lifecycle evidence is incomplete: ${JSON.stringify(
        result,
      )}`,
    );
  }

  const screenshot = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  const output = `tandem-code-history-${viewport.width}.png`;
  writeFileSync(output, Buffer.from(screenshot.data, "base64"));
  return { ...result, output };
}

async function reviewProposalLifecycle(client) {
  const rejectedDraft = [
    "export function InsightBoard() {",
    '  return <section data-qa="rejected-draft">Rejected review</section>;',
    "}",
    "",
  ].join("\n");
  const appliedDraft = [
    "export function InsightBoard() {",
    '  return <section data-qa="applied-draft">Applied review</section>;',
    "}",
    "",
  ].join("\n");

  await openArtifactDrawer(client);
  await setTextareaValue(client, ".code-editor", rejectedDraft);
  await clickElement(client, ".ask-team-button", "Prepare proposal");
  await waitForExpression(
    client,
    `document.querySelector(".ask-team-button")?.textContent?.includes(
      "Refresh proposal"
    )`,
    "the first proposal to be prepared",
  );

  await clickTab(client, "History");
  await waitForExpression(
    client,
    `Boolean(
      document.querySelector(".proposal-quota") &&
      document.querySelector(".proposal-status--pending") &&
      document.querySelector(".proposal-history-card__audit li")
    )`,
    "the pending proposal history",
    20_000,
    `({
      drawerOpen: Boolean(document.querySelector(".code-drawer")),
      selectedTab: document.querySelector(".code-tabs [aria-selected='true']")
        ?.textContent?.trim() || "",
      historyOpen: Boolean(document.querySelector(".proposal-history")),
      quotaOpen: Boolean(document.querySelector(".proposal-quota")),
      statuses: [...document.querySelectorAll(".proposal-status")]
        .map((item) => item.textContent?.trim() || ""),
      cards: document.querySelectorAll(".proposal-history-card").length,
      auditEvents: document.querySelectorAll(
        ".proposal-history-card__audit li"
      ).length,
      historyError: document.querySelector(".proposal-history__error")
        ?.textContent?.replace(/\\s+/g, " ").trim() || ""
    })`,
  );
  const pending = await evaluate(
    client,
    `({
      quotaText: document.querySelector(".proposal-quota")?.textContent
        ?.replace(/\\s+/g, " ").trim() || "",
      status: document.querySelector(".proposal-status")?.textContent?.trim() || "",
      auditEvents: document.querySelectorAll(
        ".proposal-history-card__audit li"
      ).length
    })`,
  );
  if (
    !pending.quotaText.includes("Repository capacity") ||
    pending.status !== "Pending" ||
    pending.auditEvents < 1
  ) {
    throw new Error(
      `The pending proposal history is incomplete: ${JSON.stringify(pending)}`,
    );
  }

  await clickElement(
    client,
    ".proposal-reject-button",
    "Reject proposal the first time",
  );
  await waitForExpression(
    client,
    `document.querySelector(".proposal-reject-button")
      ?.textContent?.includes("Confirm reject")`,
    "the rejection confirmation state",
  );
  const confirmation = await evaluate(
    client,
    `document.querySelector(".proposal-reject-button")?.textContent
      ?.replace(/\\s+/g, " ").trim() || ""`,
  );
  if (!confirmation.includes("Confirm reject")) {
    throw new Error("The first rejection click did not request confirmation.");
  }
  await clickElement(
    client,
    ".proposal-reject-button",
    "Confirm proposal rejection",
  );
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".proposal-status--rejected"))`,
    "the rejected proposal state",
  );

  await clickTab(client, "Edit");
  await setTextareaValue(client, ".code-editor", appliedDraft);
  await clickElement(client, ".ask-team-button", "Prepare the second proposal");
  await waitForExpression(
    client,
    `document.querySelector(".ask-team-button")?.textContent?.includes(
      "Refresh proposal"
    )`,
    "the second proposal to be prepared",
  );
  await clickElement(
    client,
    ".approval-check input",
    "the proposal approval checkbox",
  );
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".apply-button:not([disabled])"))`,
    "the approved proposal to become applicable",
  );
  await clickElement(client, ".apply-button", "Apply proposal");
  await waitForExpression(
    client,
    `!document.querySelector(".apply-button") ||
      !document.querySelector(".apply-button")?.textContent?.includes("Applying")`,
    "the proposal apply operation",
    30_000,
  );
  await clickTab(client, "History");
  await waitForExpression(
    client,
    `Boolean(
      document.querySelector(".proposal-status--rejected") &&
      document.querySelector(".proposal-status--applied")
    )`,
    "the rejected and applied proposal states",
  );

  const lifecycle = await evaluate(
    client,
    `([...document.querySelectorAll(".proposal-history-card")].map((card) => ({
      status: card.querySelector(".proposal-status")?.textContent?.trim() || "",
      auditEvents: card.querySelectorAll(".proposal-history-card__audit li").length,
      files: [...card.querySelectorAll(".proposal-history-card__files span")]
        .map((item) => item.textContent?.trim())
    })))`,
  );
  if (
    lifecycle.length < 2 ||
    !lifecycle.some((item) => item.status === "Rejected" && item.auditEvents >= 1) ||
    !lifecycle.some((item) => item.status === "Applied" && item.auditEvents >= 2)
  ) {
    throw new Error(
      `The proposal lifecycle evidence is incomplete: ${JSON.stringify(
        lifecycle,
      )}`,
    );
  }
  return { pending, confirmation, lifecycle };
}

async function verifySettingsKeyboardBehavior(client) {
  const opened = await evaluate(
    client,
    `(() => {
      const button = [...document.querySelectorAll(
        ".sidebar-footer-actions button"
      )].find((item) => item.textContent?.trim() === "Settings");
      if (!(button instanceof HTMLElement)) return false;
      button.focus();
      button.click();
      return true;
    })()`,
  );
  if (!opened) throw new Error("Could not open Settings.");
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".settings-modal[role='dialog']"))`,
    "the settings dialog",
  );
  const focusInside = await evaluate(
    client,
    `document.querySelector(".settings-modal")?.contains(document.activeElement) || false`,
  );
  if (!focusInside) throw new Error("Settings did not receive initial focus.");

  const shortcutGuard = await inspectOverlayShortcutGuard(
    client,
    "Settings",
    ".settings-modal",
  );
  await pressKey(client, "Escape");
  await waitForExpression(
    client,
    `!document.querySelector(".settings-modal")`,
    "Settings to close with Escape",
  );
  await delay(250);
  const focusRestored = await evaluate(
    client,
    `(() => {
      const active = document.activeElement;
      return (
        active instanceof HTMLButtonElement &&
        active.textContent?.trim() === "Settings" &&
        Boolean(active.closest(".sidebar-footer-actions"))
      );
    })()`,
  );
  if (!focusRestored) {
    throw new Error("Settings did not restore focus to its trigger.");
  }
  return { focusInside, focusRestored, shortcutGuard };
}

async function verifyCommandPaletteKeyboard(client) {
  await pressKey(client, "k", { ctrlKey: true });
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".command-palette[role='dialog']"))`,
    "the command palette",
  );
  const initial = await evaluate(
    client,
    `({
      focusedSearch:
        document.activeElement === document.querySelector(".command-palette input"),
      active: document.querySelector(".command-palette input")
        ?.getAttribute("aria-activedescendant") || ""
    })`,
  );
  if (!initial.focusedSearch || initial.active !== "command-option-new-task") {
    throw new Error(
      `The command palette did not initialize correctly: ${JSON.stringify(initial)}`,
    );
  }

  await pressKey(client, "ArrowDown");
  const afterDown = await evaluate(
    client,
    `document.querySelector(".command-palette input")
      ?.getAttribute("aria-activedescendant") || ""`,
  );
  await pressKey(client, "End");
  const afterEnd = await evaluate(
    client,
    `document.querySelector(".command-palette input")
      ?.getAttribute("aria-activedescendant") || ""`,
  );
  await pressKey(client, "Home");
  const afterHome = await evaluate(
    client,
    `document.querySelector(".command-palette input")
      ?.getAttribute("aria-activedescendant") || ""`,
  );
  if (
    afterDown !== "command-option-research-brief" ||
    afterEnd !== "command-option-settings" ||
    afterHome !== "command-option-new-task"
  ) {
    throw new Error(
      `Command palette keyboard navigation failed: ${JSON.stringify({
        afterDown,
        afterEnd,
        afterHome,
      })}`,
    );
  }

  for (let index = 0; index < 4; index += 1) {
    await pressKey(client, "ArrowDown");
  }
  const selected = await evaluate(
    client,
    `document.querySelector(".command-palette input")
      ?.getAttribute("aria-activedescendant") || ""`,
  );
  if (selected !== "command-option-agents") {
    throw new Error(`Unexpected command selection: ${selected}`);
  }
  await pressKey(client, "Enter");
  await waitForExpression(
    client,
    `!document.querySelector(".command-palette") &&
      Boolean(document.querySelector(".agents-view"))`,
    "Enter to activate the agent navigation command",
  );
  return { initial, afterDown, afterEnd, afterHome, selected };
}

let client;
try {
  await waitForBrowser(port);
  const target = await createTarget(port);
  client = createClient(target.webSocketDebuggerUrl);
  await client.send("Page.enable");
  await client.send("Runtime.enable");

  const desktopViewport = viewports[0];
  await setViewport(client, desktopViewport);
  await navigate(client, appUrl);
  const auth = await verifyAuthScreen(client);
  const registration = await registerQaAccount(client);

  await navigate(client, appUrl);
  const workspace = await waitForAuthenticatedWorkspace(client);
  const results = [];
  for (const viewport of viewports) {
    results.push(await inspectViewport(client, viewport));
  }
  await setViewport(client, desktopViewport);
  await delay(400);

  const processRuntimeFixture = await injectProcessRuntimePreview(client);
  await navigate(client, appUrl);
  await waitForAuthenticatedWorkspace(client);
  await openProcessRuntimePreview(client);
  const processRuntimeViewports = [];
  for (const viewport of viewports) {
    processRuntimeViewports.push(
      await captureProcessRuntimeViewport(client, viewport),
    );
  }
  await setViewport(client, desktopViewport);
  await delay(400);

  const proposalLifecycle = await reviewProposalLifecycle(client);
  const codeHistoryViewports = [];
  for (const viewport of viewports) {
    codeHistoryViewports.push(
      await captureCodeHistoryViewport(client, viewport),
    );
  }
  await setViewport(client, desktopViewport);
  await delay(400);

  const codeDrawerShortcutGuard = await inspectOverlayShortcutGuard(
    client,
    "the code drawer",
    ".code-drawer",
  );
  await clickElement(client, ".code-close", "Close code review");
  await waitForExpression(
    client,
    `!document.querySelector(".code-drawer")`,
    "the code drawer to close",
  );

  const settingsKeyboard = await verifySettingsKeyboardBehavior(client);
  const commandPaletteKeyboard = await verifyCommandPaletteKeyboard(client);
  const executionGraphViewports = [];
  for (const viewport of viewports) {
    executionGraphViewports.push(
      await captureExecutionGraphViewport(client, viewport),
    );
  }
  await setViewport(client, desktopViewport);
  await delay(400);
  console.log(
    JSON.stringify(
      {
        auth,
        account: {
          email: registration.email,
          displayName: registration.displayName,
          workspacesAtRegistration: registration.workspaceCount,
        },
        workspace,
        viewports: results,
        processRuntimeFixture,
        processRuntimeViewports,
        proposalLifecycle,
        codeHistoryViewports,
        codeDrawerShortcutGuard,
        settingsKeyboard,
        commandPaletteKeyboard,
        executionGraphViewports,
      },
      null,
      2,
    ),
  );
} finally {
  if (client) {
    try {
      await Promise.race([client.send("Browser.close"), delay(1_500)]);
    } catch {
      // The debugging socket may close before Browser.close returns.
    }
    client.close();
  }
  if (browser.exitCode === null) browser.kill();
  await Promise.race([
    new Promise((resolve) => browser.once("exit", resolve)),
    delay(2_000),
  ]);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      rmSync(profileDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt === 11) {
        console.warn(
          `Visual QA passed, but the temporary Edge profile could not be removed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        break;
      }
      await delay(250);
    }
  }
}
