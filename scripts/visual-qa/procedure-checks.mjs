import {
  clickElement,
  delay,
  evaluate,
  pressKey,
  setTextareaValue,
  waitForExpression,
} from "../lib/browser-cdp.mjs";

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

export async function inspectOverlayShortcutGuard(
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

export async function reviewProposalLifecycle(client) {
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

export async function verifySettingsKeyboardBehavior(client) {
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

export async function verifyCommandPaletteKeyboard(client) {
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
