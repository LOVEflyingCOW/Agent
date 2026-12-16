# Production Hardening Backlog

This document is the execution ledger for the 20 production-hardening items
requested on 2026-12-10. A checked item means the stated acceptance boundary
has executable evidence. A partial item remains open even when useful code
exists.

## Current Environment Evidence

Checked on 2026-12-10 with:

```powershell
docker version --format '{{json .Server}}'
```

Result:

```text
null
failed to connect to the docker API at
npipe:////./pipe/dockerDesktopLinuxEngine
```

The Docker CLI was present, but the Linux engine was unavailable on
2026-12-10. That historical blocker was resolved on 2026-12-16 by enabling the
WSL2 and Virtual Machine Platform features and restoring
`hypervisorlaunchtype auto`. Docker Engine 29.3.1 now reports Linux/amd64 with
16 logical CPUs. The real sandbox and specialist container tests both pass
locally; Podman remains unverified.

## Current Outcome

As of 2026-12-10:

- items 2 through 9 and 11 through 20 are complete within their documented
  boundaries;
- item 6 is complete with focused runtime and HTTP/SSE evidence in
  [16-METRICS-CONTRACT.md](16-METRICS-CONTRACT.md);
- item 5 is complete with real Edge, HTTP, SSE, SQLite, child-process,
  reload, resume, cancellation, and reaping evidence in
  [17-BROWSER-E2E.md](17-BROWSER-E2E.md);
- item 7 is complete with an owner-only worker inventory, health and
  capability inspection, signing-key and attestation state, disable and
  revocation actions, focused component tests, and browser evidence in the
  same E2E run;
- item 12 is complete because `taskGraph` is validated by Zod at the HTTP
  boundary and invalid graph payloads are tested;
- item 1 remains environment-blocked because no usable Docker Linux engine is
  available;
- item 8 is complete because all production server modules pass `tsc` with
  `checkJs`, strict null checking, and unknown catch variables, and the focused
  static check is part of the aggregate CI verification command;
- item 10 is configured because one workflow installs from the lockfile, runs
  `npm run verify`, audits production dependencies, uploads the build artifact,
  and exposes browser and real-container jobs behind explicit manual inputs.
  Hosted execution has not been observed;
- item 9 is complete because terminal completion and failure requests have a
  stable execution identity, exact replay without duplicate events, structural
  outcome comparison, conflict responses, and lost-response worker retry
  behavior covered by store, HTTP, and remote-worker tests;
- the workflow is configured but has not run on a hosted Git service because
  this workspace is not a Git repository;
- item 11 is complete: nine non-initial frontend surfaces are lazy loaded and
  the production build emits 31 chunks without a large-chunk warning;
- item 13 is complete: the exact empty-catch scan returns no matches and
  intentional best-effort catches are documented in
  [22-EMPTY-CATCH-AUDIT.md](22-EMPTY-CATCH-AUDIT.md);
- item 14 is complete: OpenAPI `0.4.0` documents 63 paths, 69 operations, and
  103 schemas, with response and route checks in
  [23-OPENAPI-RESPONSE-CONTRACTS.md](23-OPENAPI-RESPONSE-CONTRACTS.md);
- item 15 is complete: hybrid lexical and embedding retrieval has migration,
  local fallback, remote provider, and HTTP tests documented in
  [24-SEMANTIC-SEARCH.md](24-SEMANTIC-SEARCH.md);
- items 16 through 20 are complete as explicit architecture-boundary records:
  [25-RUNTIME-BOUNDARIES.md](25-RUNTIME-BOUNDARIES.md),
  [26-SANDBOX-BOUNDARIES.md](26-SANDBOX-BOUNDARIES.md),
  [27-ATTESTATION-BOUNDARIES.md](27-ATTESTATION-BOUNDARIES.md),
  [28-IDENTITY-TENANCY-BOUNDARIES.md](28-IDENTITY-TENANCY-BOUNDARIES.md), and
  [29-MULTIMODAL-PARSER-BOUNDARIES.md](29-MULTIMODAL-PARSER-BOUNDARIES.md).

## Priority Matrix

| #   | Priority         | Work item                            | Status                                         | Acceptance boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ---------------- | ------------------------------------ | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | P0 Security      | Real container sandbox verification  | Blocked                                        | Execute a real container, verify mount/user/network limits, verify cleanup after success, failure, and cancellation, and preserve command evidence.                                                                                                                                                                                                                                                                                                                                                |
| 2   | P0 Security      | Worker sandbox remote attestation    | Complete (software trust root)                 | Server-issued nonce, expiry, replay rejection, signed runtime claim, image digest binding, key revocation, and tests. This is software attestation unless a hardware root of trust is added.                                                                                                                                                                                                                                                                                                       |
| 3   | P0 Reliability   | Global concurrent access control     | Complete (single-host database boundary)       | Database-backed lease admission shared by all API processes, TTL cleanup, bounded release, explicit overload response, and tests.                                                                                                                                                                                                                                                                                                                                                                  |
| 4   | P0 Product       | Production-level identity capability | Complete (local identity boundary)             | Re-authentication, TOTP enrollment/verification, single-use TOTP steps, recovery codes, challenge attempt limits, session invalidation, account-level audit events, and tests. Email delivery, password-reset delivery, external IdPs, and enterprise federation remain separate boundaries.                                                                                                                                                                                                       |
| 5   | P1 Testing       | Browser-level E2E testing            | Complete (Edge on Windows)                     | Browser drives account creation, DAG submission, ordered workflow events, reload persistence, resume, cancellation, provider cleanup, and real child-process reaping against the production HTTP server.                                                                                                                                                                                                                                                                                           |
| 6   | P1 Observability | Runtime metric tracking              | Complete                                       | Queue depth, claim latency, lease expiry, retry and sandbox outcomes, admission saturation, SSE behavior, and worker saturation are exported and tested.                                                                                                                                                                                                                                                                                                                                           |
| 7   | P1 Product       | Worker management frontend           | Complete                                       | Owner can view health, capabilities, signing keys, and attestation; disable workers; revoke keys; and recover from partial trust-detail failures, with component and browser tests.                                                                                                                                                                                                                                                                                                                |
| 8   | P1 Code quality  | Server-side static type checking     | Complete                                       | `npm run typecheck:server` checks every production server module with `checkJs` and strict null checking; the aggregate CI workflow runs it on pushes and pull requests. Design and limitations are recorded in [18-SERVER-TYPE-CONTRACTS.md](18-SERVER-TYPE-CONTRACTS.md).                                                                                                                                                                                                                        |
| 9   | P1 Correctness   | Task retry idempotent contract       | Complete                                       | Stable execution key, exact terminal replay, conflict-aware duplicate outcomes, and identical remote-worker retry bodies prevent duplicate transitions and ambiguous retries. Executor-internal side effects still require their own idempotency keys.                                                                                                                                                                                                                                             |
| 10  | P1 Code quality  | CI pipeline                          | Configured, hosted run pending                 | `.github/workflows/ci.yml` runs locked install, type checks, backend tests, frontend tests, production build, production dependency audit, and artifact upload. Browser and real-container jobs are manually enabled and gated by mandatory verification. Type checking is the supported static gate; no ESLint policy is configured. Design and boundaries are recorded in [19-CI-PIPELINE.md](19-CI-PIPELINE.md). Hosted execution is unobserved because this workspace is not a Git repository. |
| 11  | P2 Performance   | Frontend bundle splitting            | Complete                                       | Agents, CodeDrawer, CommandPalette, Library, Projects, Settings, Workflows, Workers, and Workspace are lazy loaded. The production build emits 31 chunks with no large-chunk warning; the two main JavaScript chunks are 315.32 kB and 168.98 kB.                                                                                                                                                                                                                                                  |
| 12  | P2 API rigor     | taskGraph request-level schema       | Complete (HTTP boundary)                       | Zod validates topology shape, identifiers, dependency integrity, bounds, and rejects unsafe graph payloads at the HTTP boundary.                                                                                                                                                                                                                                                                                                                                                                   |
| 13  | P2 Observability | Empty catch hierarchical tracking    | Complete (audited boundary)                    | The exact empty-body scan returns no matches. Intentional non-empty suppression remains for terminal cleanup, disconnected SSE callbacks, stale filesystem entries, fallback parsing, and unavailable browser storage. The inventory and limits are in [22-EMPTY-CATCH-AUDIT.md](22-EMPTY-CATCH-AUDIT.md).                                                                                                                                                                                         |
| 14  | P2 Documentation | OpenAPI response schema              | Complete                                       | OpenAPI `0.4.0` has 63 paths, 69 operations, and 103 schemas. Tests resolve local references, enforce unique operation IDs, compare mounted routes, check core response media types and schemas, validate `ErrorEnvelope`, and inspect representative live envelopes. See [23-OPENAPI-RESPONSE-CONTRACTS.md](23-OPENAPI-RESPONSE-CONTRACTS.md).                                                                                                                                                    |
| 15  | P2 Capability    | Semantic search                      | Complete (hybrid local and optional remote)    | Retrieval combines lexical and embedding similarity. Migration 9 backfills existing chunks; local feature hashing works offline; remote OpenAI-compatible embeddings have bounded timeout and disclosed fallback; HTTP and relevance tests exist. See [24-SEMANTIC-SEARCH.md](24-SEMANTIC-SEARCH.md).                                                                                                                                                                                              |
| 16  | P3 Knowledge     | Multi-process runtime boundary       | Complete (knowledge record)                    | SQLite leases and admission coordinate API processes sharing one database. This is a single-host authority, not replicated HA. See [25-RUNTIME-BOUNDARIES.md](25-RUNTIME-BOUNDARIES.md).                                                                                                                                                                                                                                                                                                           |
| 17  | P3 Knowledge     | Sandbox isolation boundary           | Complete (knowledge record, live test blocked) | Docker/Podman command flags, fail-closed behavior, host/kernel and image-supply-chain limits, and the gated real-container evidence boundary are recorded in [26-SANDBOX-BOUNDARIES.md](26-SANDBOX-BOUNDARIES.md).                                                                                                                                                                                                                                                                                 |
| 18  | P3 Knowledge     | Attestation trust boundary           | Complete (software trust root)                 | Ed25519 claims bind a nonce, expiry, replay state, owner, and image digest. The record explicitly distinguishes this from TPM or measured-boot attestation in [27-ATTESTATION-BOUNDARIES.md](27-ATTESTATION-BOUNDARIES.md).                                                                                                                                                                                                                                                                        |
| 19  | P3 Knowledge     | Identity and tenancy boundary        | Complete (local identity boundary)             | Opaque sessions, CSRF, owner/viewer membership, TOTP, recovery codes, lockout, reauthentication, revocation, and audit are distinguished from email, federation, and full tenant-isolation work in [28-IDENTITY-TENANCY-BOUNDARIES.md](28-IDENTITY-TENANCY-BOUNDARIES.md).                                                                                                                                                                                                                         |
| 20  | P3 Knowledge     | Multimodal/parser boundary           | Complete (bounded attachment support)          | Six composer files, four MiB per file, twelve server records, conditional image submission, non-image naming without parsing, PDF preview without OCR, and knowledge limits are recorded in [29-MULTIMODAL-PARSER-BOUNDARIES.md](29-MULTIMODAL-PARSER-BOUNDARIES.md).                                                                                                                                                                                                                              |

## Execution Plan

1. Established this ledger and reran the baseline test/build/audit suite.
2. Implemented items 2 and 3 as durable contracts with migrations and HTTP
   tests.
3. Implemented the smallest defensible local identity slice for item 4.
4. Completed runtime evidence for item 6 and the deterministic schema boundary
   for item 12.
5. Completed browser E2E, the owner worker-management surface, repeatable
   server static type checking, the CI configuration, and task terminal
   idempotency.
6. Completed the empty-catch audit, OpenAPI response contracts, frontend code
   splitting, and hybrid semantic search.
7. Completed the architecture-boundary records for items 16 through 20.
8. Reconciled current-state documentation with schema `9`, OpenAPI `0.4.0`,
   the latest test counts, and the split frontend build.

## Design Rules

- A local in-memory counter is not global concurrency control.
- A self-declared `sandbox: "container"` capability is not attestation.
- A signed software claim is not hardware-backed attestation.
- A passing component test is not browser end-to-end coverage.
- A skipped Docker test is not real-container validation.
- A benchmark without percentile, error, cancellation, and cleanup evidence is
  not a load-capacity result.

## Verification Log

| Date       | Scope                          | Evidence                                                                                              | Result                                                                                                                                                                                                                             |
| ---------- | ------------------------------ | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-10 | Docker engine preflight        | `docker version --format '{{json .Server}}'`                                                          | Blocked: engine pipe unavailable                                                                                                                                                                                                   |
| 2026-12-16 | Docker engine + real containers | `docker info`; `node --test server/sandbox.test.mjs server/specialist-container.test.mjs`              | Passed: Engine 29.3.1 Linux/amd64, 16 CPUs; `node:24-slim` and `tandem-specialist:local`; 13/13 focused tests; no new stopped containers remained                                                            |
| 2026-12-10 | Backend regression             | `npm.cmd run verify`                                                                                  | 110 discovered, 109 passed, 0 failed, 1 gated Docker test skipped                                                                                                                                                                  |
| 2026-12-10 | Frontend unit/component tests  | `npm.cmd run test:web`                                                                                | 5 files, 23 tests passed                                                                                                                                                                                                           |
| 2026-12-10 | Production build               | `npm.cmd run build`                                                                                   | TypeScript and Vite build passed: 1,852 modules, 31 chunks, no large-chunk warning; main JS chunks 315.32 kB and 168.98 kB                                                                                                         |
| 2026-12-10 | Production dependency audit    | `npm.cmd audit --omit=dev`                                                                            | 0 vulnerabilities                                                                                                                                                                                                                  |
| 2026-12-10 | Browser DAG E2E                | `npm.cmd run test:e2e`                                                                                | Passed: five real PIDs, ordered events, reload persistence, failed-synthesis resume with attempt 2, cancellation cleanup, and all worker PIDs reaped                                                                               |
| 2026-12-10 | Browser DAG E2E + hydration    | `npm.cmd run test:e2e`                                                                                | Passed: workspace `ws-25da935534af453e9fbcaecbbcb18b17`, 5 persisted PIDs, 12 events, reload recovery after the hydration gate and `pagehide` snapshot write, resume attempt 2, cancellation cleanup, and worker reaping           |
| 2026-12-10 | Worker management UI           | `npm.cmd run test:web`, `npm.cmd run test:e2e`                                                        | 8 focused component tests passed; browser registered a worker, checked capabilities and missing attestation, disabled it through the UI, and confirmed backend removal                                                             |
| 2026-12-10 | Worker attestation             | `server/api.test.mjs` and `server/durable-runtime.test.mjs`                                           | Complete for software-signed claims: nonce, expiry, replay, substituted claims, signature, ownership, key revocation, and image binding tested                                                                                     |
| 2026-12-10 | Streaming admission            | `server/api.test.mjs` and `server/durable-runtime.test.mjs`                                           | Complete for SQLite-coordinated API processes: overload `429`, `Retry-After`, release, shared capacity, TTL cleanup, and owner checks tested                                                                                       |
| 2026-12-10 | Production identity            | `server/api.test.mjs` and `server/mfa.test.mjs`                                                       | Complete for the local identity boundary: recent reauthentication, TOTP RFC vector and encryption integrity, login challenge lockout, recovery-code login, one-time TOTP steps, session revocation, and account-level audit tested |
| 2026-12-10 | Durable runtime metrics        | `node --test server/durable-runtime.test.mjs`                                                         | 16 tests passed; workflow/task/attempt counts, retries, lease expiry, worker saturation, admission snapshots, claim latency, and sandbox outcomes covered                                                                          |
| 2026-12-10 | HTTP and SSE metrics           | `node --test server/api.test.mjs`                                                                     | 50 tests passed; admission, worker claim, SSE overflow, finish/close deduplication, admin authorization, provider failure, and cancellation covered                                                                                |
| 2026-12-10 | `taskGraph` HTTP validation    | `server/api.test.mjs`                                                                                 | Invalid topology, duplicate/invalid identifiers, cycles, dependency errors, bounds, and unknown fields rejected with HTTP `400` and field paths                                                                                    |
| 2026-12-10 | Server static types            | `npm.cmd run typecheck:server`                                                                        | Passed across all production `server/**/*.mjs` modules with `checkJs` and `strictNullChecks`                                                                                                                                       |
| 2026-12-10 | Aggregate static types         | `npm.cmd run typecheck`                                                                               | Passed for server JavaScript and both TypeScript project references                                                                                                                                                                |
| 2026-12-10 | Aggregate verification command | `npm.cmd run verify`                                                                                  | Server static checks passed; backend 110 discovered, 109 passed, 1 gated Docker test skipped; frontend 23 passed; production build passed                                                                                          |
| 2026-12-10 | CI workflow configuration      | `npx.cmd --yes prettier@3.6.2 --check .github/workflows/ci.yml`                                       | Format and syntax check passed                                                                                                                                                                                                     |
| 2026-12-10 | Production dependency audit    | `npm.cmd audit --omit=dev --audit-level=high`                                                         | 0 vulnerabilities                                                                                                                                                                                                                  |
| 2026-12-10 | Task terminal idempotency      | `node --test server/durable-runtime.test.mjs server/remote-worker.test.mjs`, focused HTTP replay test | 19 durable-runtime tests and 6 remote-worker tests passed; HTTP exact completion/failure replay and conflict semantics passed                                                                                                      |
| 2026-12-10 | Empty-catch audit              | `rg -n -U 'catch(?: \([^)]*\))? \{\s*\}' server src scripts`                                          | No matches; intentional non-empty suppression documented in [22-EMPTY-CATCH-AUDIT.md](22-EMPTY-CATCH-AUDIT.md)                                                                                                                     |
| 2026-12-10 | OpenAPI contracts              | `node --test server/openapi.test.mjs`                                                                 | Local references, unique operation IDs, exact mounted routes, core response schemas, `ErrorEnvelope`, examples, and representative live envelopes passed                                                                           |
| 2026-12-10 | Semantic search                | `node --test server/semantic-search.test.mjs`                                                         | Local embeddings, concept similarity, remote normalization, fallback, migration backfill, and HTTP retrieval passed                                                                                                                |
| 2026-12-10 | Frontend bundle split          | `npm.cmd run build`                                                                                   | Nine lazy surfaces; 31 chunks; no Vite large-chunk warning                                                                                                                                                                         |
| 2026-12-10 | Item 9 code formatting         | `npx prettier@3.6.2 --write <edited files>`                                                           | Edited JavaScript and declaration files formatted                                                                                                                                                                                  |
| 2026-12-10 | Item 9 production audit        | `npm.cmd audit --omit=dev --audit-level=high`                                                         | 0 vulnerabilities                                                                                                                                                                                                                  |
| 2026-12-10 | Hosted CI execution            | GitHub Actions                                                                                        | Not observed: workspace is not a Git repository; browser and container jobs remain manually dispatched                                                                                                                             |

## Remaining Work in Priority Order

1. Item 1: run the real container lifecycle test on a host with Docker or
   Podman. This is blocked, not waived.
2. Item 10: connect the workspace to a Git host and observe the configured CI
   workflow end to end. The workflow is configured but hosted execution has
   not been observed.
