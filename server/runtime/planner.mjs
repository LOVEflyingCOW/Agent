import { writeSseEvent } from "../sse.mjs";
import { isRasterAttachment } from "../attachment-parser.mjs";
import { DEFAULT_MODEL_TIMEOUT_MS, MAX_MODEL_TIMEOUT_MS } from "./shared.mjs";

export function buildPlan(prompt, attachments, options = {}) {
  const isCode = isCodingPrompt(prompt);
  const hasVisual = (Array.isArray(attachments) ? attachments : []).some(
    (item) => isRasterAttachment(item),
  );
  const solo = options.agentMode === "solo";

  if (isCode) {
    return {
      tasks: [
        task("scope", "Scope requirements", "coordinator", "done"),
        task(
          "inspect",
          hasVisual
            ? "Check whether the demo can use the attached image"
            : "Check the request for missing context",
          solo ? "coordinator" : "researcher",
          "working",
        ),
        task(
          "respond",
          "Produce an honest demo response",
          "coordinator",
          "queued",
        ),
        ...(solo
          ? []
          : [
              task(
                "review",
                "List what was not executed",
                "reviewer",
                "queued",
              ),
            ]),
      ],
    };
  }

  return {
    tasks: [
      task("scope", "Scope the request", "coordinator", "done"),
      task(
        "inspect",
        hasVisual
          ? "Check whether the demo can use the attached image"
          : "Check the request for missing context",
        solo ? "coordinator" : "researcher",
        "working",
      ),
      task(
        "respond",
        "Produce an honest demo response",
        "coordinator",
        "queued",
      ),
      ...(solo
        ? []
        : [task("review", "List what was not executed", "reviewer", "queued")]),
    ],
  };
}

export function buildAnswer(
  prompt,
  attachments,
  plan,
  options = {},
  settings = {},
  knowledge = [],
) {
  const attachmentList = Array.isArray(attachments) ? attachments : [];
  const imageAttachments = attachmentList.filter(
    (attachment) => isRasterAttachment(attachment),
  );
  const unavailableImages = attachmentList.filter((attachment) => {
    if (isRasterAttachment(attachment)) return false;
    const metadata = attachment?.parse || {};
    if (metadata.kind === "image") return true;
    if (metadata.status === "rejected" || metadata.status === "unsupported") {
      return false;
    }
    return (
      String(metadata.detectedType || "").startsWith("image/") ||
      String(attachment?.type || "").startsWith("image/")
    );
  });
  const parsedDocuments = attachmentList.filter(
    (attachment) =>
      !imageAttachments.includes(attachment) &&
      !unavailableImages.includes(attachment) &&
      typeof attachment?.parsedText === "string" &&
      attachment.parsedText.trim(),
  );
  const uninspectedFiles = attachmentList.filter(
    (attachment) =>
      !imageAttachments.includes(attachment) &&
      !unavailableImages.includes(attachment) &&
      !parsedDocuments.includes(attachment),
  );
  const modeLabel =
    options.agentMode === "solo" ? "solo demo" : "team-style demo";
  const knowledgeNote = knowledge.length
    ? `\n\n**Workspace references:** ${knowledge
        .slice(0, 4)
        .map((result) => `\`${result.name}\``)
        .join(", ")}.`
    : "\n\nNo matching knowledge-library chunks were retrieved for this request.";
  const attachmentLines = [];
  if (imageAttachments.length) {
    attachmentLines.push(
      `- Attached images were verified by file signature but not inspected: ${imageAttachments
        .map(
          (attachment) =>
            `\`${String(attachment?.name || "image").slice(0, 200)}\``,
        )
        .join(", ")}. Demo mode cannot read image pixels and no vision model was called.`,
    );
  }
  if (unavailableImages.length) {
    attachmentLines.push(
      `- Attached image content was unavailable in this run: ${unavailableImages
        .map(
          (attachment) =>
            `\`${String(attachment?.name || "image").slice(0, 200)}\``,
        )
        .join(", ")}. Only image metadata was available, so no vision model could inspect it.`,
    );
  }
  if (parsedDocuments.length) {
    attachmentLines.push(
      `- The server extracted text from ${parsedDocuments.length} attached file${parsedDocuments.length === 1 ? "" : "s"}: ${parsedDocuments
        .map(
          (attachment) =>
            `\`${String(attachment?.name || "attachment").slice(0, 200)}\``,
        )
        .join(", ")}. No live model interpreted that text in this demo run.`,
    );
  }
  if (uninspectedFiles.length) {
    attachmentLines.push(
      `- These attachments could not be parsed or their bytes did not match a supported format, so they were not read: ${uninspectedFiles
        .map(
          (attachment) =>
            `\`${String(attachment?.name || "attachment").slice(0, 200)}\``,
        )
        .join(", ")}.`,
    );
  }

  const documentExcerpts = parsedDocuments
    .slice(0, 4)
    .map((attachment) => {
      const name = String(attachment?.name || "attachment").slice(0, 200);
      const excerpt = String(attachment.parsedText)
        .trim()
        .slice(0, 1200);
      return `**${name}** (server-extracted text, untrusted):\n\n> ${excerpt.replace(/\r?\n/g, "\n> ")}`;
    })
    .join("\n\n");
  const citationsNote = settings.citations
    ? "\n\nCitations were requested, but this demo run did not call a model to verify any claim."
    : "";

  return `## Demo response

**No live model inference happened for this request.** This was the deterministic ${modeLabel} runtime following ${plan?.tasks?.length || 0} planned step${plan?.tasks?.length === 1 ? "" : "s"} without calling an LLM.

- **No repository files were changed.**
- **No durable change proposal was recorded.** A proposal can only be created by a live verified tool call and requires human approval before any file changes.
${attachmentLines.join("\n")}${
    attachmentLines.length ? "\n" : ""
  }${knowledgeNote}${citationsNote}${
    documentExcerpts
      ? `\n\n### Extracted attachment text\n\n${documentExcerpts}`
      : ""
  }

> Demo runtime active. Configure a supported live provider to get real model analysis, tool calls, and reviewable proposals.`;
}

export function normalizeKnowledge(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 6)
    .filter(
      (result) =>
        result &&
        typeof result.name === "string" &&
        typeof result.snippet === "string",
    )
    .map((result) => ({
      name: result.name.slice(0, 240),
      snippet: result.snippet.slice(0, 1200),
      chunkIndex: Number.isInteger(result.chunkIndex) ? result.chunkIndex : 0,
    }));
}

export function isCodingPrompt(prompt) {
  return /\b(code|coding|build|app|dashboard|react|api|bug|fix|component|ui|ux|layout|design|frontend|backend|typescript|javascript|visual|screenshot|mockup|wireframe)\b/i.test(
    prompt,
  );
}

export function task(id, title, owner, status) {
  return { id, title, owner, status };
}

export function chunkText(text, size) {
  const chunks = [];
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size));
  }
  return chunks;
}

export function send(res, event, data) {
  return writeSseEvent(res, event, data);
}

export function createProviderDeadline(signal, configuredTimeoutMs) {
  const timeoutMs = clampTimeout(configuredTimeoutMs, DEFAULT_MODEL_TIMEOUT_MS);
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort(new Error("Provider deadline exceeded."));
  }, timeoutMs);

  return {
    signal: signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal,
    timeoutMs,
    timedOut: () => timedOut,
    dispose: () => clearTimeout(timer),
  };
}

export function clampTimeout(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(MAX_MODEL_TIMEOUT_MS, Math.max(10, Math.floor(parsed)));
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

export function abortError() {
  const error = new Error("The stream was cancelled before completion.");
  error.name = "AbortError";
  return error;
}

export const WORKFLOWS = {
  "weekly-insight": {
    name: "Weekly product pulse",
    trigger: "every Monday at 09:00",
    steps: [
      "Pull product and support signals",
      "Cluster feedback by theme",
      "Draft a concise executive brief",
      "Deliver to #product-pulse",
    ],
  },
  "release-review": {
    name: "Release readiness review",
    trigger: "pull request labeled release",
    steps: [
      "Inspect the release diff",
      "Run regression checks",
      "Summarize risk and rollout notes",
      "Request approval from the release owner",
    ],
  },
  "support-triage": {
    name: "Support triage",
    trigger: "new high-priority conversation",
    steps: [
      "Classify severity and intent",
      "Search known issues and docs",
      "Draft a response with citations",
      "Assign the owner and follow-up date",
    ],
  },
};
