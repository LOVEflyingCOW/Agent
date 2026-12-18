# Final Production Audit And Hardening

## Status

Audit date: 2026-12-18

Release decision: **substantially hardened single-host production deployment
candidate**. The application is suitable for a controlled single-host
deployment after the deployment checklist below is completed. It is not
multi-host high availability, a formally audited security product, or a
capacity guarantee for an arbitrary machine.

The final audit found and fixed one functional regression in the distributed
smoke path, closed one hosted-CI test-gating gap, and reconciled documentation
that had drifted from the current runtime. The aggregate local gate,
production build, browser E2E, embedded PostgreSQL suite, real Docker sandbox
suites, and Compose smoke all passed on this source tree. The optional hosted
browser, real-container, and protected live-provider jobs were intentionally
skipped by their workflow gates during the final hosted run and remain
unclaimed as hosted successes.

This page is the current release record. Pages that describe schema `3`,
`schema version 9`, or earlier test counts are historical unless their notice
explicitly says otherwise.

## Final Verification

The following commands were run from the project root on Windows PowerShell
with Node.js 24 and Docker Desktop's Linux engine available:

| Command | Result |
| --- | --- |
| `npm.cmd run verify` | Passed. ESLint, server checked-JavaScript contracts, TypeScript project references, backend tests, frontend tests, production build, and documentation links passed. |
| `npm.cmd run test:backend` | 172 discovered, 163 passed, 9 environment-gated skips, 0 failed. |
| `npm.cmd run test:web` | 5 files passed, 26 tests passed, 0 failed. |
| `npm.cmd run test:distributed` | 32 discovered, 27 passed, 5 PostgreSQL-gated skips, 0 failed. The skipped contracts were exercised separately against PostgreSQL. |
| `npm.cmd run test:postgres:embedded` | 12 passed, 0 failed. Includes distributed store, HTTP/configuration, credential-separation, RLS, and effect-recovery contracts. |
| `npm.cmd run test:e2e` | Passed in headless Microsoft Edge. Covered the production frontend, DAG persistence, reload, resume, replay, cancellation cleanup, worker management, and process reaping. |
| `node --test server/sandbox.test.mjs` | 11 passed with Docker and with rootless Podman using `TANDEM_SANDBOX_TEST_IMAGE=node:24-slim`; 0 skipped. |
| `node --test server/specialist-container.test.mjs` | 5 passed with `TANDEM_SPECIALIST_TEST_IMAGE=tandem-specialist:local`; 0 skipped. |
| `docker compose config --quiet` | Passed. |
| `npm.cmd run verify:compose-scopes` | Passed. Migration and runtime database credentials, provider keys, and worker metrics tokens remain scoped to their intended services. |
| `npm.cmd run smoke:distributed` | Passed against the running Compose stack: 19 tasks, `worker-a`/`worker-b`/`worker-c`, 40 REST events, 40 SSE events, replay after sequence 20, sandbox cleanup, cancellation, and dead-letter persistence. |
| `npm.cmd audit --omit=dev --audit-level=high` | 0 vulnerabilities in production dependencies. |
| `npm.cmd run audit:docs` | 346 links across 56 Markdown files passed after the final index update. |
| Hosted run [`50237498230`](https://github.com/LOVEflyingCOW/Agent/actions/runs/50237498230) | Attached to commit `cbe9920167a668f7334f53d95717de1fe23aad63`. `Verify` and `Distributed Compose Smoke` passed; the three protected/optional jobs were skipped by their workflow gates. |
| `git diff --check` | Passed with no whitespace errors. |

The build output from the aggregate gate was:

```text
Modules transformed: 1,852
Chunks: 32
Initial entry: 259.15 kB (81.22 kB gzip)
Shared chunk: 168.98 kB (51.44 kB gzip)
Lazy WorkspaceApp chunk: 54.74 kB (16.29 kB gzip)
Vite large-chunk warning: none
```

## Environment-Gated And Unverified Checks

These are not failures hidden behind a passing aggregate command. They are
checks whose evidence depends on an environment, a protected secret, or a
different deployment topology.

| Boundary | Current evidence | Release interpretation |
| --- | --- | --- |
| Normal backend suite | 9 skips are intentional gates for PostgreSQL, real Docker containers, and specialist images. | The corresponding enabled suites were run separately and passed locally. |
| PostgreSQL | The embedded PostgreSQL suite passed 12/12. The normal suite skips PostgreSQL contracts without `TANDEM_TEST_POSTGRES_URL`. | Single-host PostgreSQL behavior is locally verified. Multi-host failover and HA are not verified. |
| Container sandbox | Real local tests passed 11/11 on Docker 29.3.1 and on rootless Podman 5.8.10/5.8.11. | Both local runtimes are verified. Other storage drivers and hosted Podman execution are not verified. |
| Specialist container | Real local specialist-container tests passed 5/5. | The local image path is verified. Remote multi-host image distribution is not verified. |
| Live provider DAG | The protected smoke exists and refuses offline/demo configuration. | It was not dispatched or observed in this audit. No live-provider distributed success is claimed. |
| Hosted browser/container jobs | Hosted run `50237498230` skipped `Browser E2E`, `Real Container Integration`, and `Real Provider Distributed Smoke`. | No hosted success is claimed for those protected or optional paths. Local equivalents are recorded separately. |
| TPM or hardware attestation | Worker claims use software Ed25519 attestations. | TPM, TEE, or hardware-rooted attestation is not implemented or verified. |
| Formal security audit | Local tests exercise policy boundaries and sandbox construction. | No external audit, penetration test, or formal certification exists. |
| Exactly-once external effects | Durable operation keys and request hashes prevent duplicate local workflow creation and provider-effect replay. | Exactly-once external side effects still require the receiver to enforce the same idempotency key. |
| Capacity | Stress scripts and host-specific measurements exist. | No service-level agreement or capacity guarantee is established for another host, provider, image, or network. |

## Defects Found During The Final Audit

### 1. Distributed smoke exceeded the graph concurrency contract

The smoke graph requested `maxConcurrency: 19`, while the runtime graph limit is
8. The request was therefore invalid and could not prove the distributed
fan-out path.

Resolution:

- `scripts/smoke-distributed.mjs` derives the smoke concurrency from
  `TASK_GRAPH_LIMITS.maxConcurrency`.
- `server/distributed-http.test.mjs` now contains an HTTP regression test for
  the exact 19-task smoke shape.
- The live Compose smoke completed 19 tasks through three workers and replayed
  events after sequence 20.

The important lesson is that a load test must use the same public validation
boundary as a real client. A test that bypasses or accidentally violates the
contract is not evidence for the product path.

### 2. Documentation described the wrong schema and credentials

Several current-facing pages still described PostgreSQL schema `3`, local
schema `9`, `TANDEM_DATABASE_URL`, and older test counts. That contradicted the
actual runtime:

- local SQLite schema: `11`;
- distributed PostgreSQL schema: `6`;
- bootstrap migration credential: `TANDEM_PG_MIGRATION_URL`;
- runtime-only database credential: `TANDEM_PG_RUNTIME_URL`;
- runtime role: `TANDEM_PG_RUNTIME_ROLE`;
- workers receive no database URL and no model-provider key.

Resolution: current-facing README, start page, runtime indexes, Windows
runbook, verification pages, CI page, backlog implementation, build log,
distributed implementation page, P2 closeout, and learning notices now point
to this page and use the current values. Historical pages are retained with
their historical notices rather than silently rewritten. The final
repository-contained documentation audit passed `346` links across `56`
Markdown files.

### 3. Credential and tenant boundaries needed executable proof

The final hardening work keeps migration authority in the one-shot bootstrap
service and gives runtime services only the restricted database role.
Compose rendering is checked by `scripts/verify-compose-credential-scope.mjs`.
The test verifies that:

- migration credentials are present only in the bootstrap service;
- runtime credentials are present only in runtime services;
- workers contain no PostgreSQL or provider secret;
- worker metrics use a separate token from public API authentication.

The PostgreSQL suite also exercises workspace-scoped rate limits, runtime role
checks, and worker token resolution against an embedded database.

### 4. Durable request identity and replay needed explicit contracts

Workflow creation, worker claims, completion/failure, idempotency keys, and
event replay are now tested through the HTTP path rather than only through
store methods. Unexpected server errors are sanitized, request bodies are
validated, and stream leases are released on cancellation or buffered-write
failure.

The remaining external-effect limitation is intentionally visible: the
repository can provide stable operation keys, but it cannot make a third-party
API exactly-once if that receiver does not deduplicate.

### 5. Standard verification omitted the distributed configuration suite

`test:distributed` included `server/distributed/configuration.test.mjs`, but
the hosted CI workflow runs `npm run verify`, whose backend command originally
matched only `server/*.test.mjs`. The configuration checks therefore passed
locally but were not guaranteed by the routine hosted gate.

Resolution:

- `test:backend` now runs both `server/*.test.mjs` and the distributed
  configuration suite.
- `npm.cmd run verify` now discovers 172 backend tests: 163 passed and the
  same 9 environment-gated PostgreSQL, Docker, and specialist-image tests were
  skipped.
- The configuration tests remain independent of a live PostgreSQL server, so
  the standard gate stays deterministic while still checking production
  credential and runtime boundaries.

## Why This Architecture

The present design is deliberately narrower than a general multi-host agent
platform.

| Decision | Alternative | Why the current design was selected |
| --- | --- | --- |
| Local SQLite default with an optional PostgreSQL profile | Require PostgreSQL and a queue for every local run | The product needs a simple, inspectable single-process path for development and one-host operation. The distributed path is opt-in. |
| PostgreSQL for distributed control state | In-memory queues or file-based coordination between replicas | Leases, retries, ordered events, cancellation, idempotency, and recovery need durable transactional state shared by more than one process. |
| Separate API, workers, repository authority, and sandbox broker | One process that owns every capability | Provider credentials, repository writes, and Docker control have different trust and failure boundaries. Splitting them reduces the blast radius and makes ownership testable. |
| Worker claims with fenced leases | Dispatch work once from an API process | A worker can crash after receiving work. Leases make recovery explicit and prevent an expired worker from silently committing later. |
| Durable ordered events with cursor replay | Best-effort in-memory SSE only | Long-lived agent sessions need reconnect and resume behavior. The cursor is a state replay contract, not deterministic model-token replay. |
| Repository authority as a single logical writer | Let every worker write the repository concurrently | A serialized writer makes baseline checks and multi-file apply behavior understandable. It trades throughput for a clear correctness boundary. |
| Broker-mediated Docker execution | Give every worker the Docker socket | Docker control is effectively host authority. One broker limits which process can create, inspect, stop, and clean containers. |
| Software worker attestation | Claim hardware-rooted attestation without a TEE | The current deployment has no hardware trust root. A software claim is honest and testable; TPM-backed claims would be an unsupported assertion. |
| One-host Compose profile | Premature multi-host scheduler and managed database | HA, failover, distributed scheduling, and cross-host networking are separate operational products, not a checkbox in an MVP. |

The architecture is therefore multi-process and distributed-control-plane on
one host, not “fake agents” simulated by prompt labels. The local mode uses
real child processes; the distributed mode uses real independent worker
containers, shared PostgreSQL state, fenced claims, and broker-owned sandbox
execution.

## Deployment Checklist

Before calling a deployment operational:

1. Set `TANDEM_ENV=production` and replace every development token and
   placeholder password with a unique secret from a secret manager.
2. Put a TLS-terminating reverse proxy or managed gateway in front of the API.
3. Keep `TANDEM_PG_MIGRATION_URL` in a one-shot bootstrap job only. Give API,
   repository-authority, and sandbox-broker only `TANDEM_PG_RUNTIME_URL`.
4. Keep `TANDEM_MODEL_API_KEY` in API replicas only. Never pass it to workers
   or the sandbox broker.
5. Use a pinned sandbox image from `TANDEM_SANDBOX_ALLOWED_IMAGES`; do not
   permit arbitrary worker-supplied mounts or runtime flags.
6. Restrict the Docker socket to the sandbox broker host user and verify
   container cleanup on cancellation.
7. Configure the public token or workspace-token map, metrics token, worker
   tokens, internal token, and CORS/origin policy.
8. Back up PostgreSQL, repository volumes, transaction journals, and sandbox
   snapshots independently. Do not copy only SQLite's main file while it is
   live.
9. Export `/metrics` to an external collector, alert on lease expiry, worker
   saturation, dead letters, provider failures, and SSE cleanup failures.
10. Run a restore drill, a provider rollback drill, and a cancellation drill
    before accepting real traffic.

## Honest Release Boundary

Use this wording when presenting the project:

> Tandem is a hardened single-host agent workspace with real process
> isolation, durable DAG execution, authenticated workers, replay and resume,
> PostgreSQL-backed distributed control state, and broker-mediated Docker
> sandboxing. It is production-oriented and locally verified, but it is not
> marketed as multi-host HA, formally audited, or exactly-once against
> third-party systems.

Do not claim any of the following without new evidence:

- multi-host PostgreSQL failover or high availability;
- TPM, TEE, or hardware-backed worker attestation;
- hosted Podman execution success;
- a formal security audit or compliance certification;
- exactly-once external provider effects without receiver idempotency;
- a successful protected live-provider distributed run;
- optional hosted browser or container job success;
- capacity guarantees beyond the measured host-specific experiments.

## Reading Order After This Audit

1. [00-BUILD-LOG.md](00-BUILD-LOG.md) for the engineering chronology.
2. [33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md](33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md)
   for the service topology and failure boundaries.
3. [17-BROWSER-E2E.md](17-BROWSER-E2E.md) for the user-visible DAG path.
4. [18-SERVER-TYPE-CONTRACTS.md](18-SERVER-TYPE-CONTRACTS.md) for checked
   JavaScript limits.
5. [15-PRODUCTION-HARDENING-BACKLOG.md](15-PRODUCTION-HARDENING-BACKLOG.md) for
   the original work ledger.
6. [09-BUG-HISTORY.md](09-BUG-HISTORY.md) for the broader bug record.

## Hosted Final Rerun

Commit `cbe9920167a668f7334f53d95717de1fe23aad63` was pushed to
`p2-production-hardening` and triggered GitHub Actions run
[`50237498230`](https://github.com/LOVEflyingCOW/Agent/actions/runs/50237498230).

| Job | Job ID | Observed result |
| --- | --- | --- |
| `Verify` | `154941879289` | Completed successfully. Ran dependency installation, static checks, tests, production build, dependency audit, and build-artifact upload. |
| `Distributed Compose Smoke` | `154942431342` | Completed successfully. |
| `Browser E2E` | `154942434118` | Skipped by the workflow gate. |
| `Real Container Integration` | `154942433469` | Skipped by the workflow gate. |
| `Real Provider Distributed Smoke` | `154942434637` | Skipped by the workflow gate; no live-provider result is claimed. |

This hosted evidence is valid for commit `cbe9920`. A later documentation-only
commit that records this result does not change the tested application source,
and its own `Verify` run is the final check for the repository documentation.
