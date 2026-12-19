import { messageTextWithAttachments } from "../attachment-parser.mjs";
import {
  ApiError,
  LOCAL_EMBEDDING_DIMENSIONS,
  assertWorkspaceId,
  boundedJson,
  boundedMemoryExcerpt,
  clampInteger,
  cosineSimilarity,
  createLocalEmbedding,
  isDurableConversationFact,
  mapConversation,
  mapConversationMessage,
  mapPlannerRun,
  optionalString,
  randomUUID,
  requiredIsoDate,
  requiredString,
  roundScore,
  tokenizeKnowledgeText,
  truncateToBudget,
} from "./helpers.mjs";

export function implListConversations(store, workspaceId, options = {}) {
  assertWorkspaceId(workspaceId);
  const limit = clampInteger(options.limit, 1, 100, 30);
  const before = options.before
    ? requiredIsoDate(options.before, "before").toISOString()
    : null;
  const includeArchived = options.includeArchived === true;
  const statusClause = includeArchived
    ? ""
    : "AND status = 'active'";
  return store.db
    .prepare(
      `SELECT id, workspace_id, title, status, summary, message_count,
              last_message_at, created_at, updated_at
       FROM conversations
       WHERE workspace_id = ? AND deleted_at IS NULL
         ${statusClause}
         ${before ? "AND updated_at < ?" : ""}
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`,
    )
    .all(
      workspaceId,
      ...(before ? [before] : []),
      limit,
    )
    .map(mapConversation);
}

export function implGetConversation(store, workspaceId, conversationId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(conversationId, "conversationId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, title, status, summary, message_count,
              last_message_at, created_at, updated_at
       FROM conversations
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .get(id, workspaceId);
  return row ? mapConversation(row) : null;
}

export function implEnsureConversation(store, workspaceId, input = {}) {
  assertWorkspaceId(workspaceId);
  const requestedId = optionalString(input.conversationId, 120);
  const title = requiredString(input.title || "New task", "title", 240);
  const now = new Date().toISOString();

  return store.withTransaction(() => {
    if (requestedId) {
      const existing = store.db
        .prepare(
          `SELECT id, workspace_id, title, status, summary, message_count,
                  last_message_at, created_at, updated_at
           FROM conversations
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .get(requestedId);
      if (existing && existing.workspace_id !== workspaceId) {
        throw new ApiError(409, "The conversation identifier is unavailable.");
      }
      if (existing) {
        if (existing.status === "active") {
          if (existing.title === "New task" && title !== existing.title) {
            store.db
              .prepare(
                `UPDATE conversations
                 SET title = ?, updated_at = ?
                 WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
              )
              .run(title, now, requestedId, workspaceId);
            return store.getConversation(workspaceId, requestedId);
          }
          return mapConversation(existing);
        }
        store.db
          .prepare(
            `UPDATE conversations
             SET status = 'active', title = ?, updated_at = ?
             WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
          )
          .run(title, now, requestedId, workspaceId);
        return store.getConversation(workspaceId, requestedId);
      }
    }

    const id = requestedId || randomUUID();

    store.db
      .prepare(
        `INSERT INTO conversations
          (id, workspace_id, title, status, summary, message_count,
           last_message_at, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, 'active', NULL, 0, NULL, ?, ?, NULL)`,
      )
      .run(id, workspaceId, title, now, now);
    return store.getConversation(workspaceId, id);
  });
}

export function implUpdateConversation(store, workspaceId, conversationId, input = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(conversationId, "conversationId", 120);
  return store.withTransaction(() => {
    const fields = [];
    const values = [];
    if (input.title !== undefined) {
      fields.push("title = ?");
      values.push(requiredString(input.title, "title", 240));
    }
    if (input.summary !== undefined) {
      fields.push("summary = ?");
      values.push(optionalString(input.summary, 8_000));
    }
    if (input.status !== undefined) {
      if (!["active", "archived"].includes(input.status)) {
        throw new ApiError(400, "The conversation status is invalid.");
      }
      fields.push("status = ?");
      values.push(input.status);
    }
    if (!fields.length) return store.getConversation(workspaceId, id);
    fields.push("updated_at = ?");
    values.push(new Date().toISOString());
    const result = store.db
      .prepare(
        `UPDATE conversations
         SET ${fields.join(", ")}
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .run(...values, id, workspaceId);
    if (result.changes !== 1) {
      throw new ApiError(404, "Conversation not found.");
    }
    return store.getConversation(workspaceId, id);
  });
}

export function implAppendConversationMessage(store, workspaceId, conversationId, input = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(conversationId, "conversationId", 120);
  const role = requiredString(input.role, "role", 20);
  if (!["user", "assistant", "system"].includes(role)) {
    throw new ApiError(400, "The conversation message role is invalid.");
  }
  const content =
    typeof input.content === "string" && input.content.length <= 120_000
      ? input.content
      : null;
  const attachments = Array.isArray(input.attachments)
    ? input.attachments.slice(0, 12)
    : [];
  const hasAttachmentMetadata = attachments.length > 0;
  if (
    content === null ||
    (role !== "assistant" &&
      !content.trim() &&
      !(role === "user" && hasAttachmentMetadata))
  ) {
    throw new ApiError(
      400,
      "The conversation message content is required and bounded.",
    );
  }
  const status = ["pending", "complete", "failed", "cancelled"].includes(
    input.status,
  )
    ? input.status
    : "complete";
  const attachmentsJson = boundedJson(attachments);
  if (attachmentsJson.length > 750_000) {
    throw new ApiError(413, "Conversation attachments are too large.");
  }
  const runId = optionalString(input.agentRunId, 120);
  const inputTokens = clampInteger(input.inputTokens, 0, 10_000_000, 0);
  const outputTokens = clampInteger(input.outputTokens, 0, 10_000_000, 0);
  const now = new Date().toISOString();

  return store.withTransaction(() => {
    const conversation = store.db
      .prepare(
        `SELECT id
         FROM conversations
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .get(id, workspaceId);
    if (!conversation) throw new ApiError(404, "Conversation not found.");
    const sequence =
      Number(
        store.db
          .prepare(
            `SELECT COALESCE(MAX(sequence), 0) + 1 AS next
             FROM conversation_messages
             WHERE workspace_id = ? AND conversation_id = ?`,
          )
          .get(workspaceId, id)?.next || 1,
      );
    const messageId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO conversation_messages
          (id, workspace_id, conversation_id, sequence, role, content,
           attachments_json, agent_run_id, input_tokens, output_tokens, status,
           error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        messageId,
        workspaceId,
        id,
        sequence,
        role,
        content,
        attachmentsJson,
        runId,
        inputTokens,
        outputTokens,
        status,
        optionalString(input.error, 8_000),
        now,
      );
    store.db
      .prepare(
        `UPDATE conversations
         SET message_count = message_count + 1, last_message_at = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      )
      .run(now, now, id, workspaceId);
    return store.getConversationMessage(workspaceId, messageId);
  });
}

export function implGetConversationMessage(store, workspaceId, messageId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(messageId, "messageId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, conversation_id, sequence, role, content,
              attachments_json, agent_run_id, input_tokens, output_tokens,
              status, error, created_at
       FROM conversation_messages
       WHERE id = ? AND workspace_id = ?`,
    )
    .get(id, workspaceId);
  return row ? mapConversationMessage(row) : null;
}

export function implUpdateConversationMessage(store, workspaceId, messageId, input = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(messageId, "messageId", 120);
  const fields = [];
  const values = [];
  if (input.content !== undefined) {
    if (typeof input.content !== "string" || input.content.length > 120_000) {
      throw new ApiError(400, "The conversation message content is invalid.");
    }
    fields.push("content = ?");
    values.push(input.content);
  }
  if (input.status !== undefined) {
    if (!["pending", "complete", "failed", "cancelled"].includes(input.status)) {
      throw new ApiError(400, "The conversation message status is invalid.");
    }
    fields.push("status = ?");
    values.push(input.status);
  }
  if (input.error !== undefined) {
    fields.push("error = ?");
    values.push(optionalString(input.error, 8_000));
  }
  if (input.inputTokens !== undefined) {
    fields.push("input_tokens = ?");
    values.push(clampInteger(input.inputTokens, 0, 10_000_000, 0));
  }
  if (input.outputTokens !== undefined) {
    fields.push("output_tokens = ?");
    values.push(clampInteger(input.outputTokens, 0, 10_000_000, 0));
  }
  if (!fields.length) return store.getConversationMessage(workspaceId, id);
  const result = store.db
    .prepare(
      `UPDATE conversation_messages
       SET ${fields.join(", ")}
       WHERE id = ? AND workspace_id = ?`,
    )
    .run(...values, id, workspaceId);
  if (result.changes !== 1) {
    throw new ApiError(404, "Conversation message not found.");
  }
  return store.getConversationMessage(workspaceId, id);
}

export function implListConversationMessages(store, workspaceId, conversationId, options = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(conversationId, "conversationId", 120);
  const limit = clampInteger(options.limit, 1, 200, 50);
  const beforeSequence = options.beforeSequence
    ? clampInteger(options.beforeSequence, 1, Number.MAX_SAFE_INTEGER, null)
    : null;
  if (!store.getConversation(workspaceId, id)) {
    throw new ApiError(404, "Conversation not found.");
  }
  const rows = store.db
    .prepare(
      `SELECT id, workspace_id, conversation_id, sequence, role, content,
              attachments_json, agent_run_id, input_tokens, output_tokens,
              status, error, created_at
       FROM conversation_messages
       WHERE workspace_id = ? AND conversation_id = ?
         ${beforeSequence ? "AND sequence < ?" : ""}
       ORDER BY sequence DESC
       LIMIT ?`,
    )
    .all(workspaceId, id, ...(beforeSequence ? [beforeSequence] : []), limit + 1);
  const hasMore = rows.length > limit;
  const messages = rows
    .slice(0, limit)
    .reverse()
    .map(mapConversationMessage);
  return {
    messages,
    hasMore,
    nextBeforeSequence: hasMore ? messages[0]?.sequence || null : null,
  };
}

export function implGetConversationHistory(store, workspaceId, conversationId, limit = 24) {
  const result = store.listConversationMessages(workspaceId, conversationId, {
    limit: clampInteger(limit, 1, 50, 24),
  });
  return result.messages.filter(
    (message) =>
      ["user", "assistant"].includes(message.role) &&
      message.status !== "pending" &&
      (message.content.trim() ||
        (Array.isArray(message.attachments) && message.attachments.length > 0)),
  );
}

export function implGetConversationMemory(store, workspaceId, conversationId, query, options = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(conversationId, "conversationId", 120);
  const conversation = store.getConversation(workspaceId, id);
  if (!conversation) throw new ApiError(404, "Conversation not found.");

  const recentLimit = clampInteger(options.recentLimit, 1, 50, 24);
  const scanLimit = clampInteger(options.scanLimit, 1, 200, 160);
  const maxRelevant = clampInteger(options.maxRelevant, 0, 12, 4);
  const maxDurable = clampInteger(options.maxDurable, 0, 12, 6);
  const maxItems = clampInteger(options.maxItems, 1, 20, 10);
  const maxChars = clampInteger(options.maxChars, 400, 16_000, 6_400);
  const excerptChars = clampInteger(
    options.excerptChars,
    160,
    2_000,
    900,
  );
  const recent = store.listConversationMessages(workspaceId, id, {
    limit: recentLimit,
  });
  const oldestRecentSequence = recent.messages[0]?.sequence;
  if (!oldestRecentSequence) return [];

  const older = store.listConversationMessages(workspaceId, id, {
    limit: scanLimit,
    beforeSequence: oldestRecentSequence,
  });
  const stable = older.messages.filter(
    (message) =>
      ["user", "assistant"].includes(message.role) &&
      message.status !== "pending" &&
      typeof message.content === "string" &&
      (message.content.trim() ||
        (Array.isArray(message.attachments) && message.attachments.length > 0)),
  );
  if (!stable.length) return [];

  const selected = new Map();
  const durableFacts = maxDurable
    ? stable
        .filter(
          (message) =>
            message.role === "user" &&
            isDurableConversationFact(
              messageTextWithAttachments(message, excerptChars * 2),
            ),
        )
        .slice(-maxDurable)
    : [];
  for (const message of durableFacts) {
    selected.set(message.sequence, {
      sequence: message.sequence,
      role: message.role,
      content: boundedMemoryExcerpt(
        messageTextWithAttachments(message, excerptChars * 2),
        excerptChars,
      ),
      kind: "durable",
      score: 1,
    });
  }

  const queryTerms = tokenizeKnowledgeText(query, { limit: 32 });
  const queryEmbedding = createLocalEmbedding(
    query,
    LOCAL_EMBEDDING_DIMENSIONS,
  );
  const ranked = stable
    .map((message) => {
      const messageText = messageTextWithAttachments(message, 16_000);
      const candidateTerms = new Set(
        tokenizeKnowledgeText(messageText, { limit: 64 }),
      );
      const lexicalMatches = queryTerms.filter((term) =>
        candidateTerms.has(term),
      ).length;
      const lexicalScore = queryTerms.length
        ? lexicalMatches / queryTerms.length
        : 0;
      const semanticScore = Math.max(
        0,
        cosineSimilarity(
          queryEmbedding,
          createLocalEmbedding(
            messageText,
            LOCAL_EMBEDDING_DIMENSIONS,
          ),
        ),
      );
      return {
        message,
        messageText,
        lexicalMatches,
        score: lexicalScore * 0.7 + semanticScore * 0.3,
      };
    })
    .filter(
      (candidate) =>
        candidate.lexicalMatches > 0 || candidate.score >= 0.16,
    )
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.message.sequence - left.message.sequence,
    )
    .slice(0, maxRelevant);
  for (const candidate of ranked) {
    if (selected.has(candidate.message.sequence)) continue;
    selected.set(candidate.message.sequence, {
      sequence: candidate.message.sequence,
      role: candidate.message.role,
      content: boundedMemoryExcerpt(
        candidate.messageText,
        excerptChars,
      ),
      kind: "relevant",
      score: roundScore(candidate.score),
    });
  }

  let remaining = maxChars;
  const bounded = [];
  for (const item of [...selected.values()]
    .sort((left, right) => left.sequence - right.sequence)
    .slice(0, maxItems)) {
    if (remaining < 160) break;
    const content = truncateToBudget(item.content, remaining);
    if (!content.trim()) continue;
    bounded.push({ ...item, content });
    remaining -= content.length;
  }
  return bounded;
}

export function implCreatePlannerRun(store, workspaceId, input = {}) {
  assertWorkspaceId(workspaceId);
  const id = randomUUID();
  const prompt = requiredString(input.prompt, "prompt", 120_000);
  const source = ["model", "fallback"].includes(input.source)
    ? input.source
    : "fallback";
  const conversationId = optionalString(input.conversationId, 120);
  if (conversationId && !store.getConversation(workspaceId, conversationId)) {
    throw new ApiError(404, "Conversation not found.");
  }
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO planner_runs
        (id, workspace_id, conversation_id, prompt, graph_json, source, status,
         provider, model, error, created_at, completed_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'running', ?, ?, NULL, ?, NULL)`,
    )
    .run(
      id,
      workspaceId,
      conversationId,
      prompt,
      source,
      optionalString(input.provider, 80),
      optionalString(input.model, 160),
      now,
    );
  return store.getPlannerRun(workspaceId, id);
}

export function implFinishPlannerRun(store, workspaceId, plannerRunId, input = {}) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(plannerRunId, "plannerRunId", 120);
  const status = ["completed", "failed"].includes(input.status)
    ? input.status
    : "completed";
  const graphJson =
    input.graph === undefined ? null : boundedJson(input.graph);
  const error = optionalString(input.error, 8_000);
  const source = ["model", "fallback"].includes(input.source)
    ? input.source
    : null;
  const update = store.db
    .prepare(
      `UPDATE planner_runs
       SET graph_json = ?, source = COALESCE(?, source), status = ?,
           error = ?, completed_at = ?
       WHERE id = ? AND workspace_id = ? AND status = 'running'`,
    )
    .run(
      graphJson,
      source,
      status,
      error,
      new Date().toISOString(),
      id,
      workspaceId,
    );
  if (!update.changes) {
    throw new ApiError(409, "The planner run is no longer running.");
  }
  return store.getPlannerRun(workspaceId, id);
}

export function implGetPlannerRun(store, workspaceId, plannerRunId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(plannerRunId, "plannerRunId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, conversation_id, prompt, graph_json, source,
              status, provider, model, error, created_at, completed_at
       FROM planner_runs
       WHERE id = ? AND workspace_id = ?`,
    )
    .get(id, workspaceId);
  return row ? mapPlannerRun(row) : null;
}

export function implListPlannerRuns(store, workspaceId, limit = 20) {
  assertWorkspaceId(workspaceId);
  return store.db
    .prepare(
      `SELECT id, workspace_id, conversation_id, prompt, graph_json, source,
              status, provider, model, error, created_at, completed_at
       FROM planner_runs
       WHERE workspace_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(workspaceId, clampInteger(limit, 1, 100, 20))
    .map(mapPlannerRun);
}
