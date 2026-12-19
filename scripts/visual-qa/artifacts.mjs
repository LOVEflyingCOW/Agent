import { writeFileSync } from "node:fs";
import {
  delay,
  evaluate,
  setViewport,
} from "../lib/browser-cdp.mjs";
import { requiredSelectors } from "./viewports.mjs";

export async function captureScreenshot(client, output) {
  const screenshot = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  writeFileSync(output, Buffer.from(screenshot.data, "base64"));
  return output;
}

export async function inspectViewport(client, viewport) {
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

  const output = await captureScreenshot(
    client,
    `tandem-final-${viewport.width}.png`,
  );
  return { ...result, output };
}

export async function captureExecutionGraphViewport(client, viewport) {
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

  const output = await captureScreenshot(
    client,
    `tandem-execution-graph-${viewport.width}.png`,
  );
  return { ...result, output };
}

export async function captureCodeHistoryViewport(client, viewport) {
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

  const output = await captureScreenshot(
    client,
    `tandem-code-history-${viewport.width}.png`,
  );
  return { ...result, output };
}
