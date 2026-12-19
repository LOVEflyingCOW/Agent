# P2 Production Hardening

## Status

Completed on 2026-12-18 within the acceptance boundaries recorded here.

This page closes the five P2 work items from
[15-PRODUCTION-HARDENING-BACKLOG.md](15-PRODUCTION-HARDENING-BACKLOG.md):

| P2 item | Outcome |
| --- | --- |
| Frontend bundle splitting | The authenticated workspace shell is lazy loaded separately from the public/auth shell. |
| Request-level `taskGraph` schema | The existing strict Zod boundary was audited and retained; HTTP rejection coverage remains in the API suite. |
| Empty-catch hierarchical tracking | ESLint now rejects empty catch bodies across server, frontend, and scripts instead of relying on a periodic text search. |
| OpenAPI response schemas | Every successful response with a body must declare a schema; `204 No Content` is the only accepted bodyless success. |
| Semantic search | Existing hybrid retrieval now has an HTTP relevance test that ranks the intended concept result ahead of an unrelated document. |

The P2 pass did not invent replacement subsystems where the existing
implementation already satisfied its contract. It closed verification gaps,
made the guards executable, and corrected documentation that had drifted from
the actual OpenAPI and build output.

## Implementation

### 11. Frontend bundle splitting

[src/App.tsx](../../src/App.tsx) previously imported `WorkspaceApp` eagerly.
That kept the authenticated workspace shell in the initial browser payload even
when the user was signed out.

`WorkspaceApp` is now loaded through `React.lazy` with an `AppLoading`
`Suspense` fallback. The existing view-level lazy boundaries inside
`WorkspaceApp` remain in place.

Measured production build:

```text
Modules transformed: 1,852
Chunks: 32
Initial entry JavaScript: 259.15 kB (81.22 kB gzip)
Initial shared JavaScript: 168.98 kB (51.44 kB gzip)
Lazy WorkspaceApp JavaScript: 54.74 kB (16.29 kB gzip)
Vite large-chunk warning: none
```

The previous initial entry bundle was `314.30 kB`. Moving only the workspace
shell reduced it by `55.15 kB` without weakening authentication or changing
the workspace behavior.

### 12. Request-level `taskGraph` schema

The existing [server/validation.mjs](../../server/validation.mjs) boundary is
strict and covers:

- graph identifiers, roles, edges, and node keys;
- duplicate, missing, self-referential, and cyclic dependencies;
- node, depth, dependency, concurrency, retry, timeout, and input bounds;
- unknown fields and sequence/depth consistency.

The HTTP suite includes direct rejection cases for invalid task graphs. This P2
audit found no missing schema work, so no duplicate validator was added.

### 13. Empty-catch hierarchical tracking

The previous evidence was a repository scan for text matching an empty body.
That catches one pattern, but it is not an executable syntax-aware guard.

[eslint.config.js](../../eslint.config.js) now enables:

```javascript
"no-empty": ["error", { allowEmptyCatch: false }]
```

for both JavaScript modules and TypeScript/React sources. The aggregate
`npm run verify` command runs ESLint, so a new empty catch fails the main gate.
Intentional best-effort catches remain non-empty and must state or otherwise
implement their fallback behavior.

### 14. OpenAPI response schemas

[server/openapi.mjs](../../server/openapi.mjs) currently reports:

```text
OpenAPI: 3.1.0
Document version: 0.5.0
Paths: 78
Operations: 88
Schemas: 130
```

[server/openapi.test.mjs](../../server/openapi.test.mjs) now checks every
2xx response:

- status `204` must have no declared response body;
- every other successful response must declare at least one media type;
- every declared success media type must contain a nonempty schema.

This replaces the weaker policy that required schemas only for selected core
operations. The route parity, unique operation ID, local reference,
`ErrorEnvelope`, examples, and representative live-envelope checks remain.

### 15. Semantic search

The hybrid retrieval implementation was already complete:

- deterministic local feature-hash embeddings;
- optional OpenAI-compatible remote embeddings with a bounded timeout;
- provider/model/dimension compatibility checks;
- lexical plus semantic ranking;
- migration backfill and disclosed local fallback.

The P2 gap was relevance evidence. The real
`GET /api/knowledge/search` test now ingests an unrelated billing document,
queries with `registration`, asserts a zero lexical score on the intended
activation document, and proves the billing distractor is not returned.

## Defects and Risks Found

| Finding | Why it mattered | Resolution |
| --- | --- | --- |
| The workspace shell was eager | Signed-out users downloaded authenticated workspace code before it could be used | Lazy-loaded `WorkspaceApp` behind `Suspense` |
| Empty-catch proof was documentation-only | A future empty catch could pass the aggregate gate | Added syntax-aware ESLint `no-empty` enforcement |
| OpenAPI docs said `0.4.0`, 63 paths, 69 operations, and 103 schemas | Current consumers would reason from stale metadata | Reconciled docs to `0.5.0`, 78 paths, 88 operations, and 130 schemas |
| Success-schema tests were selective | A new 2xx JSON operation could omit its body contract | Added universal success-response schema validation |
| Semantic HTTP test had no competing document | It proved retrieval existed, but not discrimination | Added an unrelated-document ranking assertion |
| `204 No Content` needed a deliberate exception | Requiring a schema for a response with no body would be incorrect | Encoded the exception and required no declared content |

## Why These Approaches

| Decision | Alternative | Why the current approach was selected |
| --- | --- | --- |
| Lazy-load the top-level workspace shell | Split every import inside the workspace again | The existing view-level split was already useful. The remaining first-load defect was the eager workspace shell itself. |
| Use ESLint `no-empty` | Maintain a custom regular-expression audit script | ESLint understands JavaScript and TypeScript syntax, runs in the existing gate, and does not create a second parser or maintenance surface. |
| Apply the OpenAPI rule to every 2xx response | Keep a hand-picked core-operation list | HTTP route parity already exists. Universal response checks close the corresponding response-contract gap. |
| Treat `204` as an explicit no-content case | Add a dummy `NoContent` schema | A schema for an absent response body would describe a contract the server does not send. |
| Add one competing document to the HTTP semantic test | Add a vector database or a large benchmark corpus | The feature's correctness defect was missing discrimination evidence, not an absent index. A focused test improves proof without changing the local-first architecture. |
| Retain the strict `taskGraph` validator | Generate a second request schema from OpenAPI | The runtime already has one authoritative Zod boundary. Duplicate validators would create drift. |

## Local Acceptance Evidence

The aggregate gate ran:

```powershell
npm.cmd run verify
```

Result:

```text
ESLint: passed
Server checked-JavaScript contracts: passed
TypeScript project references: passed
Backend: 172 discovered, 163 passed, 0 failed, 9 environment-gated skips
Frontend: 5 files, 26 tests passed, 0 failed
Build: 1,852 modules, 32 chunks, no large-chunk warning
Documentation links: 332 links across 55 Markdown files
```

Focused P2 checks:

```text
node --test server/openapi.test.mjs
6 tests passed

node --test server/semantic-search.test.mjs
6 tests passed

node --test server/api.test.mjs
60 tests passed
```

The 60-test result is historical: `server/api.test.mjs` was later split into
domain-specific `server/api-*.test.mjs` modules. Rerun the current complete
set with `npm.cmd run test:backend`.

The production browser E2E passed after the top-level chunk split:

```text
Browser: Microsoft Edge
Successful DAG: 4 tasks, 4 roles, 4 PIDs, 10 ordered events
Reload: answer, tasks, events, executions, and PIDs retained
Resume: synthesizer attempt 2 with reused execution identity
Cancellation: provider active requests 0 and worker PID reaped
Worker management: register, inspect, disable, and backend removal passed
```

## Hosted CI Evidence

Commit `44635be` was pushed to `p2-production-hardening` and triggered
[GitHub Actions CI run #8](https://github.com/LOVEflyingCOW/Agent/actions/runs/50219528262).

Observed result:

```text
Run ID: 50219528262
Conclusion: success
Verify: success
Distributed Compose Smoke: success
Browser E2E: skipped (workflow_dispatch-only suite)
Real Container Integration: skipped (workflow_dispatch-only suite)
Real Provider Distributed Smoke: skipped (workflow_dispatch-only suite)
```

This proves the pushed commit passed hosted static checks, backend and frontend
tests, the production build, the production dependency audit, and the
distributed Docker Compose smoke. The skipped suites require an explicit manual
dispatch and, for the live-provider suite, protected environment secrets; they
are not represented here as hosted successes.

## Verification Boundaries

- The frontend split changes transfer boundaries, not authorization. The server
  remains authoritative for every workspace operation.
- A successful schema declaration does not prove every runtime branch emits the
  documented shape; representative live envelopes remain separate evidence.
- The semantic test proves one deterministic concept/distractor pair. It is not
  a broad precision or recall benchmark.
- Local feature hashing is approximate and is not a trained neural embedding
  model.
- `no-empty` prevents syntactically empty catch bodies. It cannot determine
  whether every non-empty fallback is semantically appropriate.
- A skipped workflow-dispatch suite is intentional on a push run and does not
  provide evidence for its manually gated scenario.

## Files Added or Changed

```text
eslint.config.js
server/api.test.mjs (later split into server/api-*.test.mjs)
server/openapi.test.mjs
src/App.tsx
PROJECT_DOCUMENTATION/production-runtime-upgrade/22-EMPTY-CATCH-AUDIT.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/23-OPENAPI-RESPONSE-CONTRACTS.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/24-SEMANTIC-SEARCH.md
PROJECT_DOCUMENTATION/production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md
```

## How to Study This Iteration

1. Read the dynamic import in `src/App.tsx`, then inspect `dist/index.html` and
   identify which JavaScript files load before authentication.
2. Compare the `WorkspaceApp` chunk size with the previous `314.30 kB` initial
   entry and explain why chunk count alone is not a performance metric.
3. Open `server/validation.mjs` and trace one invalid DAG from the HTTP request
   test to its field-level rejection.
4. Temporarily add `catch {}` to a test file, run `npm run lint`, and confirm it
   fails. Remove the experiment afterward.
5. Run `node --test server/openapi.test.mjs` and explain why `204` is the only
   bodyless success in the current document.
6. Run the knowledge ingestion/search test and compare `lexicalScore`,
   `semanticScore`, and the final ranking score.
7. Run `npm.cmd run test:e2e` and confirm the lazy workspace chunk does not
   break sign-in, DAG streaming, reload, resume, or cancellation.

Next: [15-PRODUCTION-HARDENING-BACKLOG.md](15-PRODUCTION-HARDENING-BACKLOG.md).
