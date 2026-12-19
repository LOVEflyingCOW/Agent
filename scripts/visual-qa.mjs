import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clickElement,
  createClient,
  createTarget,
  delay,
  findEdgeExecutable,
  navigate,
  setViewport,
  waitForBrowser,
  waitForExpression,
} from "./lib/browser-cdp.mjs";
import {
  createQaIdentity,
  registerQaAccount,
  verifyAuthScreen,
  waitForAuthenticatedWorkspace,
} from "./visual-qa/auth.mjs";
import {
  captureCodeHistoryViewport,
  captureExecutionGraphViewport,
  inspectViewport,
} from "./visual-qa/artifacts.mjs";
import {
  inspectOverlayShortcutGuard,
  reviewProposalLifecycle,
  verifyCommandPaletteKeyboard,
  verifySettingsKeyboardBehavior,
} from "./visual-qa/procedure-checks.mjs";
import { injectProcessRuntimePreview } from "./visual-qa/runtime-fixture.mjs";
import {
  captureProcessRuntimeViewport,
  openProcessRuntimePreview,
} from "./visual-qa/runtime-preview.mjs";
import { viewports } from "./visual-qa/viewports.mjs";

const appUrl = process.env.TANDEM_APP_URL || "http://127.0.0.1:8787";
const edgePath = findEdgeExecutable();

if (!edgePath) {
  throw new Error("Microsoft Edge was not found. Set EDGE_PATH to its executable.");
}

const qaIdentity = createQaIdentity();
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
  const registration = await registerQaAccount(client, qaIdentity);

  await navigate(client, appUrl);
  const workspace = await waitForAuthenticatedWorkspace(client, qaIdentity);
  const results = [];
  for (const viewport of viewports) {
    results.push(await inspectViewport(client, viewport));
  }
  await setViewport(client, desktopViewport);
  await delay(400);

  const processRuntimeFixture = await injectProcessRuntimePreview(client);
  await navigate(client, appUrl);
  await waitForAuthenticatedWorkspace(client, qaIdentity);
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
