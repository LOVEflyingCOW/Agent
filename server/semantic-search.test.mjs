import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  applyMigrations,
  CURRENT_SCHEMA_VERSION,
} from "./migrations.mjs";
import {
  cosineSimilarity,
  createLocalEmbedding,
  createSemanticSearchService,
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL,
  LOCAL_EMBEDDING_PROVIDER,
  splitKnowledgeContent,
} from "./semantic-search.mjs";

test("knowledge chunking is bounded and preserves overlap", () => {
  const content = `${"first section ".repeat(50)}\n${"second section ".repeat(
    50,
  )}`;
  const chunks = splitKnowledgeContent(content, {
    chunkSize: 200,
    overlap: 30,
  });

  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 200));
  const suffix = chunks[0].slice(-20);
  assert.ok(chunks[1].includes(suffix));
});

test("local embeddings recognize a small product-language concept map", () => {
  const signup = createLocalEmbedding("self-service signup flow");
  const registration = createLocalEmbedding(
    "new account registration and onboarding",
  );
  const unrelated = createLocalEmbedding(
    "SQLite write-ahead log checkpoint latency",
  );

  assert.ok(
    cosineSimilarity(signup, registration) >
      cosineSimilarity(signup, unrelated),
  );
});

test("semantic service uses the local provider without remote configuration", async () => {
  const service = createSemanticSearchService({
    env: { TANDEM_EMBEDDING_PROVIDER: "auto" },
    fetchImpl: async () => {
      throw new Error("remote fetch should not run");
    },
  });
  const index = await service.indexKnowledge(
    "Signup notes",
    "Registration recovery guidance.",
  );
  const query = await service.searchQuery("signup");

  assert.equal(index.retrieval.provider, LOCAL_EMBEDDING_PROVIDER);
  assert.equal(index.retrieval.model, LOCAL_EMBEDDING_MODEL);
  assert.equal(index.retrieval.dimensions, LOCAL_EMBEDDING_DIMENSIONS);
  assert.equal(index.retrieval.fallback, false);
  assert.equal(query.embedding.length, LOCAL_EMBEDDING_DIMENSIONS);
  assert.ok(cosineSimilarity(query.embedding, index.chunks[0].embedding) > 0);
});

test("remote OpenAI-compatible embeddings are requested and normalized", async () => {
  let request;
  const service = createSemanticSearchService({
    env: {
      TANDEM_EMBEDDING_PROVIDER: "auto",
      TANDEM_EMBEDDING_BASE_URL: "https://embeddings.example.test/v1",
      TANDEM_EMBEDDING_MODEL: "embed-test",
      TANDEM_EMBEDDING_API_KEY: "secret",
      TANDEM_EMBEDDING_DIMENSIONS: "32",
    },
    fetchImpl: async (url, options) => {
      request = { url, options };
      const first = new Array(32).fill(0);
      first[0] = 3;
      first[31] = 4;
      const second = new Array(32).fill(0);
      second[1] = 5;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: [
              { index: 0, embedding: first },
              { index: 1, embedding: second },
            ],
          };
        },
      };
    },
  });

  const index = await service.indexKnowledge(
    "Release notes",
    `${"A".repeat(600)}. ${"B".repeat(600)}.`,
  );

  assert.equal(request.url, "https://embeddings.example.test/v1/embeddings");
  assert.equal(request.options.headers.Authorization, "Bearer secret");
  assert.equal(JSON.parse(request.options.body).dimensions, 32);
  assert.equal(index.chunks.length, 2);
  assert.equal(index.chunks[0].embedding.length, 32);
  assert.equal(index.chunks[0].embedding[0], 0.6);
  assert.equal(index.chunks[0].embedding[31], 0.8);
  assert.equal(index.retrieval.provider, "remote-openai-compatible");
  assert.equal(index.retrieval.fallback, false);
});

test("remote embedding failures return a disclosed local fallback", async () => {
  const service = createSemanticSearchService({
    env: {
      TANDEM_EMBEDDING_PROVIDER: "remote",
      TANDEM_EMBEDDING_BASE_URL: "https://embeddings.example.test/v1",
      TANDEM_EMBEDDING_MODEL: "embed-test",
    },
    fetchImpl: async () => {
      throw new Error("network included secret-token");
    },
  });

  const result = await service.searchQuery("registration");

  assert.equal(result.retrieval.provider, LOCAL_EMBEDDING_PROVIDER);
  assert.equal(result.retrieval.requestedProvider, "remote");
  assert.equal(result.retrieval.fallback, true);
  assert.equal(result.retrieval.reason, "embedding_request_failed");
  assert.equal(result.embedding.length, LOCAL_EMBEDDING_DIMENSIONS);
});

test("schema migration 9 backfills existing knowledge chunks", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "tandem-semantic-"));
  const databasePath = path.join(directory, "upgrade.sqlite");
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE knowledge_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        name TEXT NOT NULL,
        content TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        deleted_at TEXT
      );
    `);
    const insertMigration = db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
    );
    for (let version = 1; version <= 8; version += 1) {
      insertMigration.run(
        version,
        `migration-${version}`,
        new Date().toISOString(),
      );
    }
    db.prepare(
      `INSERT INTO knowledge_chunks
        (workspace_id, item_id, name, content, chunk_index, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "workspace-upgrade",
      "legacy-item",
      "Legacy notes",
      "Existing registration guidance.",
      0,
      new Date().toISOString(),
    );

    const info = applyMigrations(db);
    const row = db
      .prepare(
        `SELECT embedding_json, embedding_provider, embedding_model,
                embedding_dimension
         FROM knowledge_chunks`,
      )
      .get();

    assert.equal(info.version, CURRENT_SCHEMA_VERSION);
    assert.equal(info.current, true);
    assert.equal(row.embedding_provider, LOCAL_EMBEDDING_PROVIDER);
    assert.equal(row.embedding_model, LOCAL_EMBEDDING_MODEL);
    assert.equal(row.embedding_dimension, LOCAL_EMBEDDING_DIMENSIONS);
    assert.equal(
      JSON.parse(row.embedding_json).length,
      LOCAL_EMBEDDING_DIMENSIONS,
    );
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
