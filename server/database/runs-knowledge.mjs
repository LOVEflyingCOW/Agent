import {
  ApiError,
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL,
  LOCAL_EMBEDDING_PROVIDER,
  assertRunId,
  assertWorkspaceId,
  boundedJson,
  buildKnowledgeSnippet,
  clampInteger,
  cosineSimilarity,
  countOccurrences,
  createLocalEmbedding,
  localRetrievalMetadata,
  mapAgentRun,
  mapHandoff,
  mapSpecialistExecution,
  mapToolTrace,
  mapWorkflowRun,
  normalizeEmbedding,
  normalizeSteps,
  optionalString,
  parseJson,
  randomUUID,
  requiredString,
  roundScore,
  splitKnowledgeContent,
  sqliteText,
  tokenizeKnowledgeText,
  validEmbedding,
} from "./helpers.mjs";

export function implCreateWorkflowRun(store, workspaceId, input) {
  assertWorkspaceId(workspaceId);
  const workflowId = requiredString(input?.workflowId, "workflowId", 120);
  const workflowName = requiredString(
    input?.workflowName,
    "workflowName",
    180,
  );
  const trigger = requiredString(input?.trigger, "trigger", 500);
  const steps = normalizeSteps(input?.steps);
  const agentRunId = optionalString(input?.agentRunId, 80);
  if (agentRunId) assertRunId(agentRunId);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const runSteps = steps.map((label, index) => ({
    index,
    label,
    status: "queued",
  }));

  store.db
    .prepare(
      `INSERT INTO workflow_runs
        (id, workspace_id, agent_run_id, workflow_id, workflow_name, trigger, status, steps_json, result, started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, ?, NULL)`,
    )
    .run(
      id,
      workspaceId,
      agentRunId,
      workflowId,
      workflowName,
      trigger,
      JSON.stringify(runSteps),
      now,
    );

  return store.getWorkflowRun(workspaceId, id);
}

export function implUpdateWorkflowStep(store, workspaceId, runId, index, status) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  const stepIndex = Number(index);
  if (!Number.isInteger(stepIndex) || stepIndex < 0) {
    throw new ApiError(400, "The workflow step index is invalid.");
  }
  if (
    !["queued", "running", "done", "failed", "cancelled"].includes(status)
  ) {
    throw new ApiError(400, "The workflow step status is invalid.");
  }

  const row = store.db
    .prepare(
      `SELECT steps_json
       FROM workflow_runs
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .get(runId, workspaceId);
  if (!row) throw new ApiError(404, "Workflow run not found.");

  const parsedSteps = JSON.parse(
    sqliteText(row.steps_json, "workflow steps_json"),
  );
  if (!Array.isArray(parsedSteps)) {
    throw new ApiError(500, "The stored workflow steps are invalid.");
  }
  const steps = parsedSteps;
  if (!steps[stepIndex]) {
    throw new ApiError(400, "The workflow step does not exist.");
  }
  steps[stepIndex].status = status;
  store.db
    .prepare(
      "UPDATE workflow_runs SET steps_json = ? WHERE id = ? AND workspace_id = ?",
    )
    .run(JSON.stringify(steps), runId, workspaceId);
  return store.getWorkflowRun(workspaceId, runId);
}

export function implCompleteWorkflowRun(store, workspaceId, runId, input) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  const status = ["failed", "cancelled"].includes(input?.status)
    ? input.status
    : "completed";
  const result = optionalString(input?.result, 2000);
  const now = new Date().toISOString();
  const update = store.db
    .prepare(
      `UPDATE workflow_runs
       SET status = ?, result = ?, completed_at = ?
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .run(status, result, now, runId, workspaceId);
  if (!update.changes) throw new ApiError(404, "Workflow run not found.");
  return store.getWorkflowRun(workspaceId, runId);
}

export function implGetWorkflowRun(store, workspaceId, runId) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, workflow_id, workflow_name, trigger, status,
              steps_json, result, started_at, completed_at, agent_run_id
       FROM workflow_runs
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .get(runId, workspaceId);
  return row ? mapWorkflowRun(row) : null;
}

export function implListWorkflowRuns(store, workspaceId, workflowId = null, limit = 20) {
  assertWorkspaceId(workspaceId);
  const safeLimit = clampInteger(limit, 1, 100, 20);
  const rows = workflowId
    ? store.db
        .prepare(
          `SELECT id, workspace_id, workflow_id, workflow_name, trigger, status,
                  steps_json, result, started_at, completed_at, agent_run_id
           FROM workflow_runs
           WHERE workspace_id = ? AND workflow_id = ? AND deleted_at IS NULL
           ORDER BY started_at DESC
           LIMIT ?`,
        )
        .all(workspaceId, String(workflowId), safeLimit)
    : store.db
        .prepare(
          `SELECT id, workspace_id, workflow_id, workflow_name, trigger, status,
                  steps_json, result, started_at, completed_at, agent_run_id
           FROM workflow_runs
           WHERE workspace_id = ? AND deleted_at IS NULL
           ORDER BY started_at DESC
           LIMIT ?`,
        )
        .all(workspaceId, safeLimit);
  return rows.map(mapWorkflowRun);
}

/**
   * @param {string} workspaceId
   * @param {any} input
   * @param {any} [index]
   */
export function implIngestKnowledge(store, workspaceId, input, index = null) {
  assertWorkspaceId(workspaceId);
  const itemId = requiredString(input?.itemId, "itemId", 120);
  const name = requiredString(input?.name, "name", 240);
  const content = requiredString(input?.content, "content", 250_000, true);
  const chunks = splitKnowledgeContent(content);
  if (index?.chunks && index.chunks.length !== chunks.length) {
    throw new ApiError(400, "Knowledge embeddings do not match content.");
  }
  const preparedChunks = chunks.map((chunk, chunkIndex) => {
    const candidate = index?.chunks?.[chunkIndex];
    if (candidate && candidate.content !== chunk) {
      throw new ApiError(400, "Knowledge embeddings do not match content.");
    }
    let embedding;
    try {
      embedding = candidate?.embedding
        ? normalizeEmbedding(candidate.embedding)
        : createLocalEmbedding(
            `${name}\n${chunk}`,
            LOCAL_EMBEDDING_DIMENSIONS,
          );
    } catch {
      throw new ApiError(400, "Knowledge embedding is invalid.");
    }
    return {
      content: chunk,
      embedding,
      provider: candidate?.embeddingProvider || LOCAL_EMBEDDING_PROVIDER,
      model: candidate?.embeddingModel || LOCAL_EMBEDDING_MODEL,
      dimension: embedding.length,
    };
  });
  const now = new Date().toISOString();

  store.withTransaction(() => {
    store.db
      .prepare(
        `UPDATE knowledge_chunks
         SET deleted_at = ?
         WHERE workspace_id = ? AND item_id = ? AND deleted_at IS NULL`,
      )
      .run(now, workspaceId, itemId);
    const insert = store.db.prepare(
      `INSERT INTO knowledge_chunks
        (workspace_id, item_id, name, content, chunk_index, created_at,
         embedding_json, embedding_provider, embedding_model,
         embedding_dimension)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    preparedChunks.forEach((chunk, chunkIndex) => {
      insert.run(
        workspaceId,
        itemId,
        name,
        chunk.content,
        chunkIndex,
        now,
        JSON.stringify(chunk.embedding),
        chunk.provider,
        chunk.model,
        chunk.dimension,
      );
    });
  });

  return {
    itemId,
    name,
    chunks: preparedChunks.length,
    characters: content.length,
    indexedAt: now,
    retrieval: index?.retrieval || localRetrievalMetadata(),
  };
}

/**
   * @param {string} workspaceId
   * @param {string} query
   * @param {number} [limit]
   * @param {any} [retrieval]
   */
export function implSearchKnowledge(store, workspaceId, query, limit = 6, retrieval = null) {
  assertWorkspaceId(workspaceId);
  const normalizedQuery = requiredString(query, "query", 500, true);
  const safeLimit = clampInteger(limit, 1, 20, 6);
  const terms =
    Array.isArray(retrieval?.terms) && retrieval.terms.length
      ? retrieval.terms
      : tokenizeKnowledgeText(normalizedQuery);
  if (!terms.length) return [];
  const queryEmbedding = validEmbedding(retrieval?.embedding);
  const localQueryEmbedding =
    validEmbedding(retrieval?.localEmbedding) ||
    createLocalEmbedding(normalizedQuery, LOCAL_EMBEDDING_DIMENSIONS);
  const queryProvider = retrieval?.provider || LOCAL_EMBEDDING_PROVIDER;
  const queryModel = retrieval?.model || LOCAL_EMBEDDING_MODEL;
  const queryDimension =
    Number(retrieval?.dimensions) ||
    queryEmbedding?.length ||
    LOCAL_EMBEDDING_DIMENSIONS;
  const effectiveQueryEmbedding =
    queryEmbedding && queryEmbedding.length === queryDimension
      ? queryEmbedding
      : localQueryEmbedding;
  const effectiveProvider = queryEmbedding
    ? queryProvider
    : LOCAL_EMBEDDING_PROVIDER;
  const effectiveModel = queryEmbedding ? queryModel : LOCAL_EMBEDDING_MODEL;
  const effectiveDimension = queryEmbedding
    ? queryDimension
    : LOCAL_EMBEDDING_DIMENSIONS;

  const rows = store.db
    .prepare(
      `SELECT item_id, name, content, chunk_index, created_at,
              embedding_json, embedding_provider, embedding_model,
              embedding_dimension
       FROM knowledge_chunks
       WHERE workspace_id = ? AND deleted_at IS NULL`,
    )
    .all(workspaceId);

  return rows
    .map((row) => {
      const itemId = sqliteText(row.item_id, "knowledge item id");
      const name = sqliteText(row.name, "knowledge chunk name");
      const content = sqliteText(row.content, "knowledge chunk content");
      const chunkIndex = Number(row.chunk_index);
      const haystack = `${name}\n${content}`.toLowerCase();
      const lexicalScore = terms.reduce((total, term) => {
        const occurrences = countOccurrences(haystack, term);
        return (
          total +
          Math.min(occurrences, 8) *
            (name.toLowerCase().includes(term) ? 3 : 1)
        );
      }, 0);
      const storedEmbedding = validEmbedding(
        parseJson(row.embedding_json, null),
      );
      const storedDimension = Number(row.embedding_dimension) || 0;
      const compatible =
        storedEmbedding &&
        storedDimension === storedEmbedding.length &&
        row.embedding_provider === effectiveProvider &&
        row.embedding_model === effectiveModel &&
        storedDimension === effectiveDimension;
      const documentEmbedding =
        compatible && storedEmbedding
          ? storedEmbedding
          : createLocalEmbedding(
              `${name}\n${content}`,
              LOCAL_EMBEDDING_DIMENSIONS,
            );
      const selectedQueryEmbedding = compatible
        ? effectiveQueryEmbedding
        : localQueryEmbedding;
      const semanticScore = Math.max(
        0,
        cosineSimilarity(selectedQueryEmbedding, documentEmbedding),
      );
      const score = Math.log1p(lexicalScore) * 1.8 + semanticScore * 8;
      const embeddingProvider = compatible
        ? effectiveProvider
        : LOCAL_EMBEDDING_PROVIDER;
      const embeddingModel = compatible
        ? effectiveModel
        : LOCAL_EMBEDDING_MODEL;
      const embeddingDimension = compatible
        ? effectiveDimension
        : LOCAL_EMBEDDING_DIMENSIONS;
      return {
        itemId,
        name,
        chunkIndex,
        score: roundScore(score),
        lexicalScore: roundScore(lexicalScore),
        semanticScore: roundScore(semanticScore),
        snippet: buildKnowledgeSnippet(content, terms),
        indexedAt: row.created_at,
        embeddingProvider,
        embeddingModel,
        embeddingDimension,
      };
    })
    .filter(
      (result) => result.lexicalScore > 0 || result.semanticScore >= 0.08,
    )
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.lexicalScore - left.lexicalScore ||
        right.semanticScore - left.semanticScore ||
        left.itemId.localeCompare(right.itemId) ||
        left.chunkIndex - right.chunkIndex,
    )
    .slice(0, safeLimit);
}

export function implDeleteKnowledge(store, workspaceId, itemId) {
  assertWorkspaceId(workspaceId);
  const id = requiredString(itemId, "itemId", 120);
  const result = store.db
    .prepare(
      `UPDATE knowledge_chunks
       SET deleted_at = ?
       WHERE workspace_id = ? AND item_id = ? AND deleted_at IS NULL`,
    )
    .run(new Date().toISOString(), workspaceId, id);
  return result.changes > 0;
}

export function implCreateAgentRun(store, workspaceId, input) {
  assertWorkspaceId(workspaceId);
  const conversationId = optionalString(input?.conversationId, 120);
  const mode = requiredString(input?.mode, "mode", 20);
  if (!["live", "demo"].includes(mode)) {
    throw new ApiError(400, "The agent run mode is invalid.");
  }
  const provider = requiredString(input?.provider, "provider", 80);
  const model = requiredString(input?.model, "model", 160);
  const inputText = optionalString(input?.input, 120_000);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  store.db
    .prepare(
      `INSERT INTO agent_runs
        (id, workspace_id, conversation_id, mode, provider, model, status, input, result, error, tool_call_count, started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, NULL, 0, ?, NULL)`,
    )
    .run(
      id,
      workspaceId,
      conversationId,
      mode,
      provider,
      model,
      inputText,
      now,
    );

  return store.getAgentRun(workspaceId, id);
}

export function implCreateSpecialistExecution(store, workspaceId, runId, input) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  store.requireAgentRun(workspaceId, runId);
  const role = requiredString(input?.role, "role", 80);
  const sequence = clampInteger(input?.sequence, 0, 10_000, 0);
  const provider = requiredString(input?.provider, "provider", 80);
  const model = requiredString(input?.model, "model", 160);
  const pid =
    input?.pid === undefined || input?.pid === null
      ? null
      : clampInteger(input.pid, 1, Number.MAX_SAFE_INTEGER, null);
  const inputText = optionalString(input?.input, 120_000);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  const executionId = store.withTransaction(() => {
    const existing = store.db
      .prepare(
        `SELECT id
         FROM specialist_executions
         WHERE workspace_id = ? AND run_id = ? AND sequence = ?`,
      )
      .get(workspaceId, runId, sequence);
    if (existing) {
      store.db
        .prepare(
          `UPDATE specialist_executions
           SET role = ?, status = 'running', pid = ?, provider = ?, model = ?,
               input = ?, output = NULL, error = NULL, tool_call_count = 0,
               usage_json = NULL, started_at = ?, completed_at = NULL
           WHERE id = ? AND workspace_id = ? AND run_id = ?`,
        )
        .run(
          role,
          pid,
          provider,
          model,
          inputText,
          now,
          existing.id,
          workspaceId,
          runId,
        );
      return existing.id;
    }

    store.db
      .prepare(
        `INSERT INTO specialist_executions
          (id, workspace_id, run_id, role, sequence, status, pid, provider, model,
           input, output, error, tool_call_count, usage_json, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, NULL)`,
      )
      .run(
        id,
        workspaceId,
        runId,
        role,
        sequence,
        pid,
        provider,
        model,
        inputText,
        now,
      );
    return id;
  });

  return store.getSpecialistExecution(workspaceId, runId, executionId);
}

export function implFinishSpecialistExecution(store, workspaceId, runId, executionId, input = {}) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  const id = requiredString(executionId, "executionId", 120);
  const status = ["failed", "cancelled"].includes(input.status)
    ? input.status
    : "completed";
  const output = optionalString(input.output, 120_000);
  const error = optionalString(input.error, 4_000);
  const toolCallCount = clampInteger(input.toolCallCount, 0, 10_000, 0);
  const usageJson =
    input.usage === undefined || input.usage === null
      ? null
      : boundedJson(input.usage);
  const update = store.db
    .prepare(
      `UPDATE specialist_executions
       SET status = ?, output = ?, error = ?, tool_call_count = ?,
           usage_json = ?, completed_at = ?
       WHERE id = ? AND workspace_id = ? AND run_id = ?`,
    )
    .run(
      status,
      output,
      error,
      toolCallCount,
      usageJson,
      new Date().toISOString(),
      id,
      workspaceId,
      runId,
    );
  if (!update.changes) {
    throw new ApiError(404, "Specialist execution not found.");
  }
  return store.getSpecialistExecution(workspaceId, runId, id);
}

export function implRecordHandoff(store, workspaceId, runId, input) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  store.requireAgentRun(workspaceId, runId);
  const producerRole = requiredString(
    input?.producerRole,
    "producerRole",
    80,
  );
  const consumerRole = requiredString(
    input?.consumerRole,
    "consumerRole",
    80,
  );
  const sequence = clampInteger(input?.sequence, 0, 10_000, 0);
  const payloadJson = boundedJson(input?.payload ?? {});
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO handoffs
        (id, workspace_id, run_id, producer_role, consumer_role, sequence,
         payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      workspaceId,
      runId,
      producerRole,
      consumerRole,
      sequence,
      payloadJson,
      now,
    );
  return store.listHandoffs(workspaceId, runId).find(
    (handoff) => handoff.id === id,
  );
}

export function implFinishAgentRun(store, workspaceId, runId, input = {}) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  const status = ["failed", "cancelled"].includes(input.status)
    ? input.status
    : "completed";
  const result = optionalString(input.result, 120_000);
  const error = optionalString(input.error, 4_000);
  const toolCallCount = clampInteger(input.toolCallCount, 0, 10_000, 0);
  const update = store.db
    .prepare(
      `UPDATE agent_runs
       SET status = ?, result = ?, error = ?, tool_call_count = ?, completed_at = ?
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .run(
      status,
      result,
      error,
      toolCallCount,
      new Date().toISOString(),
      runId,
      workspaceId,
    );
  if (!update.changes) throw new ApiError(404, "Agent run not found.");
  return store.getAgentRun(workspaceId, runId);
}

export function implRecordToolStart(store, workspaceId, runId, input) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  store.requireAgentRun(workspaceId, runId);
  const executionId = input?.executionId
    ? requiredString(input.executionId, "executionId", 120)
    : null;
  if (executionId) {
    const execution = store.db
      .prepare(
        `SELECT id
         FROM specialist_executions
         WHERE id = ? AND workspace_id = ? AND run_id = ?`,
      )
      .get(executionId, workspaceId, runId);
    if (!execution) {
      throw new ApiError(404, "Specialist execution not found.");
    }
  }
  const callId = requiredString(input?.callId, "callId", 160);
  const name = requiredString(input?.name, "name", 120);
  const sequence = clampInteger(input?.sequence, 0, 10_000, 0);
  const argumentsJson = boundedJson(input?.arguments ?? {});
  const now = new Date().toISOString();

  store.db
    .prepare(
      `INSERT INTO tool_traces
        (workspace_id, run_id, execution_id, call_id, sequence, name, status,
         arguments_json, result_json, error, started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, NULL, ?, NULL)`,
    )
    .run(
      workspaceId,
      runId,
      executionId,
      callId,
      sequence,
      name,
      argumentsJson,
      now,
    );

  return store.getToolTrace(workspaceId, runId, callId);
}

export function implRecordToolEnd(store, workspaceId, runId, input) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  const callId = requiredString(input?.callId, "callId", 160);
  const status = ["completed", "failed", "denied"].includes(input?.status)
    ? input.status
    : "completed";
  const resultJson =
    input?.result === undefined ? null : boundedJson(input.result);
  const error = optionalString(input?.error, 4_000);
  const update = store.db
    .prepare(
      `UPDATE tool_traces
       SET status = ?, result_json = ?, error = ?, completed_at = ?
       WHERE workspace_id = ? AND run_id = ? AND call_id = ?`,
    )
    .run(
      status,
      resultJson,
      error,
      new Date().toISOString(),
      workspaceId,
      runId,
      callId,
    );
  if (!update.changes) throw new ApiError(404, "Tool trace not found.");
  return store.getToolTrace(workspaceId, runId, callId);
}

export function implGetAgentRun(store, workspaceId, runId) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, conversation_id, mode, provider, model, status,
              input, result, error, tool_call_count, started_at, completed_at
       FROM agent_runs
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .get(runId, workspaceId);
  if (!row) return null;
  const traces = store.db
    .prepare(
      `SELECT execution_id, call_id, sequence, name, status, arguments_json,
              result_json, error, started_at, completed_at
       FROM tool_traces
       WHERE workspace_id = ? AND run_id = ?
       ORDER BY sequence ASC, id ASC`,
    )
    .all(workspaceId, runId)
    .map(mapToolTrace);
  return {
    ...mapAgentRun(row),
    traces,
    specialistExecutions: store.listSpecialistExecutions(workspaceId, runId),
    handoffs: store.listHandoffs(workspaceId, runId),
  };
}

export function implGetSpecialistExecution(store, workspaceId, runId, executionId) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  const id = requiredString(executionId, "executionId", 120);
  const row = store.db
    .prepare(
      `SELECT id, workspace_id, run_id, role, sequence, status, pid, provider,
              model, input, output, error, tool_call_count, usage_json,
              started_at, completed_at
       FROM specialist_executions
       WHERE id = ? AND workspace_id = ? AND run_id = ?`,
    )
    .get(id, workspaceId, runId);
  return row ? mapSpecialistExecution(row) : null;
}

export function implListSpecialistExecutions(store, workspaceId, runId) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  return store.db
    .prepare(
      `SELECT id, workspace_id, run_id, role, sequence, status, pid, provider,
              model, input, output, error, tool_call_count, usage_json,
              started_at, completed_at
       FROM specialist_executions
       WHERE workspace_id = ? AND run_id = ?
       ORDER BY sequence ASC, started_at ASC`,
    )
    .all(workspaceId, runId)
    .map(mapSpecialistExecution);
}

export function implListHandoffs(store, workspaceId, runId) {
  assertWorkspaceId(workspaceId);
  assertRunId(runId);
  return store.db
    .prepare(
      `SELECT id, workspace_id, run_id, producer_role, consumer_role,
              sequence, payload_json, created_at
       FROM handoffs
       WHERE workspace_id = ? AND run_id = ?
       ORDER BY sequence ASC, created_at ASC`,
    )
    .all(workspaceId, runId)
    .map(mapHandoff);
}

export function implListAgentRuns(store, workspaceId, conversationId = null, limit = 20) {
  assertWorkspaceId(workspaceId);
  const safeLimit = clampInteger(limit, 1, 100, 20);
  const normalizedConversationId = conversationId
    ? requiredString(conversationId, "conversationId", 120)
    : null;
  const rows = normalizedConversationId
    ? store.db
        .prepare(
          `SELECT id, workspace_id, conversation_id, mode, provider, model, status,
                  input, result, error, tool_call_count, started_at, completed_at
           FROM agent_runs
           WHERE workspace_id = ? AND conversation_id = ?
             AND deleted_at IS NULL
           ORDER BY started_at DESC
           LIMIT ?`,
        )
        .all(workspaceId, normalizedConversationId, safeLimit)
    : store.db
        .prepare(
          `SELECT id, workspace_id, conversation_id, mode, provider, model, status,
                  input, result, error, tool_call_count, started_at, completed_at
           FROM agent_runs
           WHERE workspace_id = ? AND deleted_at IS NULL
           ORDER BY started_at DESC
           LIMIT ?`,
        )
        .all(workspaceId, safeLimit);
  return rows.map(mapAgentRun);
}
