import { createHash } from "node:crypto";

export const KNOWLEDGE_CHUNK_SIZE = 900;
export const KNOWLEDGE_CHUNK_OVERLAP = 120;
export const LOCAL_EMBEDDING_PROVIDER = "local-feature-hash";
export const LOCAL_EMBEDDING_MODEL = "tandem-semantic-hash-v1";
export const LOCAL_EMBEDDING_DIMENSIONS = 192;

const defaultRemoteModel = "text-embedding-3-small";
const defaultRemoteTimeoutMs = 10_000;
const maximumIndexedTerms = 64;

/**
 * @typedef {Object} RetrievalMetadata
 * @property {string} provider
 * @property {string} model
 * @property {number} dimensions
 * @property {string} requestedProvider
 * @property {boolean} fallback
 * @property {string | null} reason
 * @property {boolean} hybrid
 */

const stopWords = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "with",
]);

// This is a deliberately small concept lexicon, not a trained language model.
// It makes high-value product language overlap explicit and deterministic.
const conceptAliases = new Map(
  [
    ["signup", ["registration", "register", "onboarding", "onboard"]],
    ["registration", ["signup", "register", "onboarding", "onboard"]],
    ["register", ["signup", "registration", "onboarding", "onboard"]],
    ["onboarding", ["signup", "registration", "register", "onboard"]],
    ["login", ["signin", "authenticate", "authentication", "session"]],
    ["signin", ["login", "authenticate", "authentication", "session"]],
    ["logout", ["signout", "session", "revoke"]],
    ["signout", ["logout", "session", "revoke"]],
    ["retention", ["churn", "cohort", "renewal", "stickiness"]],
    ["churn", ["retention", "cancellation", "renewal"]],
    ["activation", ["onboarding", "first-value", "conversion"]],
    ["conversion", ["activation", "funnel", "checkout"]],
    ["funnel", ["conversion", "activation", "dropoff"]],
    ["failure", ["error", "incident", "fault", "exception"]],
    ["error", ["failure", "exception", "fault"]],
    ["recovery", ["restore", "resume", "fallback", "retry"]],
    ["resume", ["recovery", "restore", "checkpoint", "continue"]],
    ["checkpoint", ["resume", "snapshot", "replay"]],
    ["replay", ["event", "checkpoint", "resume"]],
    ["concurrency", ["parallel", "worker", "throughput"]],
    ["parallel", ["concurrency", "dag", "worker"]],
    ["worker", ["executor", "agent", "task"]],
    ["agent", ["assistant", "worker", "specialist"]],
    ["security", ["auth", "permission", "isolation", "sandbox"]],
    ["sandbox", ["container", "isolation", "security"]],
    ["multimodal", ["image", "audio", "vision", "document"]],
    ["image", ["vision", "multimodal", "picture"]],
    ["vision", ["image", "multimodal"]],
  ].map(([term, aliases]) => [term, new Set(aliases)]),
);

export function splitKnowledgeContent(content, options = {}) {
  const chunkSize = positiveInteger(
    options.chunkSize,
    KNOWLEDGE_CHUNK_SIZE,
    120,
    8_000,
  );
  const overlap = positiveInteger(
    options.overlap,
    KNOWLEDGE_CHUNK_OVERLAP,
    0,
    Math.floor(chunkSize / 2),
  );
  const normalized = String(content).replace(/\r\n/g, "\n").trim();
  if (normalized.length <= chunkSize) return normalized ? [normalized] : [];

  const chunks = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(start + chunkSize, normalized.length);
    if (end < normalized.length) {
      const boundary = Math.max(
        normalized.lastIndexOf("\n", end),
        normalized.lastIndexOf(". ", end),
      );
      if (boundary > start + chunkSize * 0.55) end = boundary + 1;
    }
    const chunk = normalized.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= normalized.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

export function tokenizeKnowledgeText(value, options = {}) {
  const limit = positiveInteger(
    options.limit,
    maximumIndexedTerms,
    1,
    maximumIndexedTerms,
  );
  return Array.from(
    new Set(
      String(value || "")
        .toLowerCase()
        .split(/[^a-z0-9\u3400-\u9fff]+/i)
        .map((term) => term.trim())
        .filter(
          (term) =>
            term.length > 0 &&
            (term.length >= 2 || /[\u3400-\u9fff]/.test(term)) &&
            !stopWords.has(term),
        ),
    ),
  ).slice(0, limit);
}

export function createLocalEmbedding(
  value,
  dimensions = LOCAL_EMBEDDING_DIMENSIONS,
) {
  const size = positiveInteger(
    dimensions,
    LOCAL_EMBEDDING_DIMENSIONS,
    32,
    4_096,
  );
  const vector = new Array(size).fill(0);
  const terms = tokenizeKnowledgeText(value);
  if (!terms.length) return vector;

  const weightedTerms = [];
  terms.forEach((term, index) => {
    weightedTerms.push([term, 1]);
    for (const alias of conceptAliases.get(term) || []) {
      weightedTerms.push([alias, 0.82]);
    }
    if (index > 0) {
      weightedTerms.push([`${terms[index - 1]} ${term}`, 0.45]);
    }
  });

  for (const [term, weight] of weightedTerms) {
    const digest = createHash("sha256").update(term).digest();
    const index = digest.readUInt32LE(0) % size;
    const sign = (digest[4] & 1) === 0 ? 1 : -1;
    vector[index] += sign * weight;
  }
  return normalizeEmbedding(vector);
}

export function normalizeEmbedding(vector, expectedDimensions = null) {
  if (!Array.isArray(vector) || !vector.length) {
    throw new TypeError("Embedding must be a non-empty numeric array.");
  }
  if (expectedDimensions && vector.length !== expectedDimensions) {
    throw new TypeError("Embedding dimensions do not match.");
  }
  const numbers = vector.map(Number);
  if (
    numbers.some((entry) => !Number.isFinite(entry)) ||
    numbers.every((entry) => entry === 0)
  ) {
    throw new TypeError("Embedding contains invalid numeric values.");
  }
  const magnitude = Math.sqrt(
    numbers.reduce((total, entry) => total + entry * entry, 0),
  );
  return numbers.map((entry) => entry / magnitude);
}

export function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return 0;
  if (!left.length || left.length !== right.length) return 0;
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = Number(left[index]);
    const rightValue = Number(right[index]);
    if (!Number.isFinite(leftValue) || !Number.isFinite(rightValue)) return 0;
    dot += leftValue * rightValue;
    leftMagnitude += leftValue * leftValue;
    rightMagnitude += rightValue * rightValue;
  }
  if (!leftMagnitude || !rightMagnitude) return 0;
  return dot / Math.sqrt(leftMagnitude * rightMagnitude);
}

export function countOccurrences(value, term) {
  let count = 0;
  let position = value.indexOf(term);
  while (position !== -1 && count < 20) {
    count += 1;
    position = value.indexOf(term, position + term.length);
  }
  return count;
}

export function buildKnowledgeSnippet(content, terms) {
  const lower = content.toLowerCase();
  const positions = terms
    .map((term) => lower.indexOf(term))
    .filter((position) => position >= 0);
  const first = positions.length ? Math.min(...positions) : 0;
  const start = Math.max(0, first - 140);
  const end = Math.min(content.length, first + 360);
  const prefix = start > 0 ? "... " : "";
  const suffix = end < content.length ? " ..." : "";
  return `${prefix}${content.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

export function createSemanticSearchService(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const config = resolveEmbeddingConfig(env);
  const describe = () => describeRetrieval(config, false, null);

  return {
    describe,
    async indexKnowledge(name, content) {
      const chunks = splitKnowledgeContent(content);
      if (!chunks.length) return { chunks: [], retrieval: describe() };
      const embeddingTexts = chunks.map((chunk) => `${name}\n${chunk}`);
      const result = await embedTexts(embeddingTexts, config, fetchImpl);
      return {
        chunks: chunks.map((chunk, index) => ({
          content: chunk,
          embedding: result.embeddings[index],
          embeddingProvider: result.retrieval.provider,
          embeddingModel: result.retrieval.model,
          embeddingDimension: result.retrieval.dimensions,
        })),
        retrieval: result.retrieval,
      };
    },
    async searchQuery(query) {
      const terms = tokenizeKnowledgeText(query);
      const localEmbedding = createLocalEmbedding(
        query,
        LOCAL_EMBEDDING_DIMENSIONS,
      );
      const result = await embedTexts([query], config, fetchImpl);
      return {
        terms,
        embedding: result.embeddings[0],
        localEmbedding,
        provider: result.retrieval.provider,
        model: result.retrieval.model,
        dimensions: result.retrieval.dimensions,
        retrieval: result.retrieval,
      };
    },
  };
}

async function embedTexts(texts, config, fetchImpl) {
  if (config.shouldUseRemote) {
    try {
      const embeddings = await requestRemoteEmbeddings(
        texts,
        config,
        fetchImpl,
      );
      return {
        embeddings,
        retrieval: describeRetrieval(config, false, null, {
          provider: "remote-openai-compatible",
          model: config.model,
          dimensions: embeddings[0]?.length || 0,
        }),
      };
    } catch (error) {
      return {
        embeddings: texts.map((text) =>
          createLocalEmbedding(text, config.localDimensions),
        ),
        retrieval: describeRetrieval(
          config,
          true,
          sanitizeEmbeddingFailure(error),
        ),
      };
    }
  }

  return {
    embeddings: texts.map((text) =>
      createLocalEmbedding(text, config.localDimensions),
    ),
    retrieval: describeRetrieval(
      config,
      config.requestedProvider === "remote",
      config.requestedProvider === "remote"
        ? "remote_embedding_not_configured"
        : null,
    ),
  };
}

async function requestRemoteEmbeddings(texts, config, fetchImpl) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch_unavailable");
  }
  const headers = { "Content-Type": "application/json" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const body = { model: config.model, input: texts };
  if (config.includeDimensions) body.dimensions = config.remoteDimensions;
  const response = await fetchImpl(config.endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!response?.ok) {
    const error = Object.assign(
      new Error(`embedding_http_${response?.status || 0}`),
      { code: `http_${response?.status || 0}` },
    );
    throw error;
  }
  const payload = await response.json();
  const data = Array.isArray(payload?.data) ? payload.data : null;
  if (!data || data.length !== texts.length) {
    throw new Error("invalid_embedding_response");
  }
  const ordered = [...data].sort(
    (left, right) => Number(left?.index || 0) - Number(right?.index || 0),
  );
  const dimensions = ordered[0]?.embedding?.length;
  if (!dimensions) throw new Error("invalid_embedding_response");
  return ordered.map((entry) =>
    normalizeEmbedding(entry.embedding, dimensions),
  );
}

function resolveEmbeddingConfig(env) {
  const requestedProvider = String(
    env.TANDEM_EMBEDDING_PROVIDER || "auto",
  ).toLowerCase();
  const localDimensions = boundedInteger(
    env.TANDEM_EMBEDDING_DIMENSIONS,
    32,
    4_096,
    LOCAL_EMBEDDING_DIMENSIONS,
  );
  const remoteDimensions = boundedInteger(
    env.TANDEM_EMBEDDING_DIMENSIONS,
    32,
    4_096,
    LOCAL_EMBEDDING_DIMENSIONS,
  );
  const baseUrl = optionalString(env.TANDEM_EMBEDDING_BASE_URL);
  const model = optionalString(env.TANDEM_EMBEDDING_MODEL);
  const shouldUseRemote =
    ["auto", "remote"].includes(requestedProvider) && Boolean(baseUrl && model);
  return {
    requestedProvider: ["local", "remote", "auto"].includes(requestedProvider)
      ? requestedProvider
      : "auto",
    shouldUseRemote,
    localDimensions,
    remoteDimensions,
    includeDimensions: Boolean(env.TANDEM_EMBEDDING_DIMENSIONS),
    endpoint: embeddingEndpoint(baseUrl),
    apiKey: optionalString(env.TANDEM_EMBEDDING_API_KEY),
    model: model || defaultRemoteModel,
    timeoutMs: boundedInteger(
      env.TANDEM_EMBEDDING_TIMEOUT_MS,
      100,
      60_000,
      defaultRemoteTimeoutMs,
    ),
  };
}

/**
 * @param {any} config
 * @param {boolean} fallback
 * @param {string | null} reason
 * @param {{ provider: string, model: string, dimensions: number } | null} [success]
 * @returns {RetrievalMetadata}
 */
function describeRetrieval(config, fallback, reason, success = null) {
  return {
    provider:
      success?.provider ||
      (fallback || !config.shouldUseRemote
        ? LOCAL_EMBEDDING_PROVIDER
        : "remote-openai-compatible"),
    model:
      success?.model ||
      (fallback || !config.shouldUseRemote
        ? LOCAL_EMBEDDING_MODEL
        : config.model),
    dimensions:
      success?.dimensions ||
      (fallback || !config.shouldUseRemote
        ? config.localDimensions
        : config.remoteDimensions),
    requestedProvider: config.requestedProvider,
    fallback: Boolean(fallback),
    reason: reason || null,
    hybrid: true,
  };
}

function embeddingEndpoint(baseUrl) {
  if (!baseUrl) return "";
  const normalized = baseUrl.replace(/\/+$/, "");
  return normalized.endsWith("/embeddings")
    ? normalized
    : `${normalized}/embeddings`;
}

function sanitizeEmbeddingFailure(error) {
  if (error?.name === "AbortError" || error?.name === "TimeoutError") {
    return "embedding_request_timeout";
  }
  if (typeof error?.code === "string" && error.code.startsWith("http_")) {
    return `embedding_request_${error.code}`;
  }
  if (error?.message === "invalid_embedding_response") {
    return "invalid_embedding_response";
  }
  return "embedding_request_failed";
}

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function positiveInteger(value, fallback, minimum, maximum) {
  return boundedInteger(value, minimum, maximum, fallback);
}

function boundedInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
