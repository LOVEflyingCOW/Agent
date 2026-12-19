import {
  delay,
  evaluate,
  setViewport,
  waitForExpression,
} from "../lib/browser-cdp.mjs";
import { captureScreenshot } from "./artifacts.mjs";

export async function openProcessRuntimePreview(client) {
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

export async function captureProcessRuntimeViewport(client, viewport) {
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

  const output = await captureScreenshot(
    client,
    `tandem-process-runtime-${viewport.width}.png`,
  );
  return { ...result, output };
}
