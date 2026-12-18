# Semantic Search

## Status

Completed and strengthened on 2026-12-18 as production-hardening backlog item
15.

The implementation is hybrid retrieval, not a general-purpose vector database
and not a claim of strong semantic quality on every corpus.

## Implementation

Knowledge ingestion and query retrieval are implemented in
[server/semantic-search.mjs](../../server/semantic-search.mjs),
[server/database.mjs](../../server/database.mjs), and
[server/migrations.mjs](../../server/migrations.mjs).

The retrieval path combines:

- a deterministic lexical score;
- an embedding similarity score;
- a combined ranking score of
  `log1p(lexicalScore) * 1.8 + semanticScore * 8`;
- a candidate rule that keeps lexical matches or semantic scores at or above
  `0.08`.

The local provider is `local-feature-hash`, using model
`tandem-semantic-hash-v1` and `192` dimensions. It requires no network or
vector service.

The optional remote path uses an OpenAI-compatible embeddings endpoint. Its
default request timeout is `10s`, clamped from `100ms` to `60s`. Remote
failures return a disclosed local fallback instead of making knowledge search
unavailable.

Knowledge chunks target `900` characters with `120` characters of overlap.
Schema migration `9` adds embedding columns and backfills existing chunks with
local embeddings.

## Accepted Limits

- The local provider is feature hashing, not a trained semantic model.
- Hybrid scoring is tuned for small local corpora and has not been evaluated
  against a large relevance benchmark.
- Remote embeddings require a compatible endpoint and still depend on the
  lexical candidate path for some results.
- Embedding compatibility is bounded by provider, model, and dimension.
  Stored vectors that do not match the active contract are not treated as
  equivalent.
- There is no reranker, cross-encoder, OCR, or document-layout extraction.
- Search quality and latency depend on the indexed chunk size and database
  size.

## Alternatives Considered

| Alternative                                       | Benefit                                              | Cost or risk                                                                        | Decision                |
| ------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------- |
| Keep term-only retrieval                          | Simple and deterministic                             | Misses concept matches with little word overlap                                     | Replaced                |
| Require a remote embedding service                | Stronger general embeddings                          | Adds network dependency, credentials, cost, and an outage path to a local workspace | Rejected as the default |
| Add a vector database                             | Better scale and index options                       | Operationally heavy for the current single-host SQLite product                      | Deferred                |
| Use local hashing plus optional remote embeddings | Works offline and preserves a stronger optional path | Local quality is approximate; fallback must be disclosed                            | Chosen                  |

## Defects Learned

- Existing chunks needed a migration backfill; adding columns alone would
  leave old knowledge unsearchable.
- A provider or dimension mismatch can silently produce meaningless similarity
  scores, so compatibility is checked before vectors are compared.
- A remote embedding timeout must not make local retrieval disappear.
- A fallback is not useful if the response does not disclose that it was used.
- Hybrid scoring can make lexical and semantic results look equivalent unless
  both component scores are returned for inspection.
- A relevance test with only the intended document can pass even when the
  candidate threshold is too permissive. The HTTP test now inserts an unrelated
  billing document and proves that a registration-concept query returns the
  research document while excluding billing.

## Verified Evidence

Focused coverage was run with:

```powershell
node --test server/semantic-search.test.mjs
```

Result: 6 of 6 tests passed. The tests cover local embeddings, a small concept
map, remote request normalization, remote failure fallback, migration backfill,
and HTTP retrieval. The HTTP relevance assertion now includes an unrelated
billing-document distractor and requires it to be absent from the activation
query results.
The aggregate verification passed:

```text
npm.cmd run verify
Server static checks passed
Backend: 165 discovered, 156 passed, 0 failed, 9 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build: 1,852 modules, 32 chunks
Documentation audit: passed
```

## Mocked Evidence

Remote embedding success, malformed responses, and timeout fallback are
exercised with test servers and mocked `fetch` behavior. They are not evidence
that a real external embedding provider has been configured for this
workspace.

## Blocked or Unverified Evidence

- No live remote embedding provider was called from this environment.
- No large-corpus precision, recall, or latency benchmark is recorded.
- No semantic quality comparison against a human-labeled relevance set is
  recorded.
- No vector index or multi-host embedding service is implemented.

## Explicit Non-Claims

- This is not a universal semantic search engine.
- Local feature hashing is not a general neural embedding model.
- Search results are not guaranteed to be relevant merely because a score is
  returned.
- Hybrid retrieval does not provide OCR, image understanding, or arbitrary
  document extraction.
