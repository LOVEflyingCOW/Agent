# Tandem Agent Workspace: Start Here

> **Historical documentation notice, 2026-12-08:** This page describes the
> earlier sequential specialist runtime. Use
> [production-runtime-upgrade/README.md](production-runtime-upgrade/README.md)
> for the current durable runtime. Schema version `4`, `35/35` tests,
> sequential-only execution, and statements that durable queues, leases,
> replay, resume, or a container sandbox did not exist are historical. The
> current local schema is `11` and distributed PostgreSQL schema is `6`. The
> latest aggregate P2 verification discovered 172 backend tests: 163 passed and
> 9 gated tests were skipped. The frontend suite passed 26 tests in 5 files. See
> [production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md](production-runtime-upgrade/14-DAG-FRONTEND-AND-SANDBOX-VERIFICATION.md).
> Runtime metric semantics are documented in
> [production-runtime-upgrade/16-METRICS-CONTRACT.md](production-runtime-upgrade/16-METRICS-CONTRACT.md).
> Checked server boundary contracts are in
> [production-runtime-upgrade/18-SERVER-TYPE-CONTRACTS.md](production-runtime-upgrade/18-SERVER-TYPE-CONTRACTS.md).
> The one-workflow CI configuration and its hosted-run boundary are in
> [production-runtime-upgrade/19-CI-PIPELINE.md](production-runtime-upgrade/19-CI-PIPELINE.md).
> The browser-level durable DAG, reload, resume, cancellation, and process
> reaping evidence is in
> [production-runtime-upgrade/17-BROWSER-E2E.md](production-runtime-upgrade/17-BROWSER-E2E.md).
> Current OpenAPI, semantic-search, empty-catch, and boundary records are in
> these documents:
>
> - [production-runtime-upgrade/22-EMPTY-CATCH-AUDIT.md](production-runtime-upgrade/22-EMPTY-CATCH-AUDIT.md)
> - [production-runtime-upgrade/23-OPENAPI-RESPONSE-CONTRACTS.md](production-runtime-upgrade/23-OPENAPI-RESPONSE-CONTRACTS.md)
> - [production-runtime-upgrade/24-SEMANTIC-SEARCH.md](production-runtime-upgrade/24-SEMANTIC-SEARCH.md)
> - [production-runtime-upgrade/25-RUNTIME-BOUNDARIES.md](production-runtime-upgrade/25-RUNTIME-BOUNDARIES.md)
> - [production-runtime-upgrade/26-SANDBOX-BOUNDARIES.md](production-runtime-upgrade/26-SANDBOX-BOUNDARIES.md)
> - [production-runtime-upgrade/27-ATTESTATION-BOUNDARIES.md](production-runtime-upgrade/27-ATTESTATION-BOUNDARIES.md)
> - [production-runtime-upgrade/28-IDENTITY-TENANCY-BOUNDARIES.md](production-runtime-upgrade/28-IDENTITY-TENANCY-BOUNDARIES.md)
> - [production-runtime-upgrade/29-MULTIMODAL-PARSER-BOUNDARIES.md](production-runtime-upgrade/29-MULTIMODAL-PARSER-BOUNDARIES.md)
> - [production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md](production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md)
> - [production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md)
> - [production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md](production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md)

## Historical Runtime Addendum (2026-12-06)

The historical source of truth for this earlier execution stage is
[real-multi-agent-runtime/README.md](real-multi-agent-runtime/README.md). The
current runtime is documented in
[production-runtime-upgrade/README.md](production-runtime-upgrade/README.md).

At this historical stage, the team path was no longer a single-process prompt
simulation. It forked a fresh child process for each of four sequential
specialists:

```text
Researcher -> Coder -> Reviewer -> Synthesizer
```

The parent owned credentials, model calls, repository tools, SQLite, SSE,
cancellation, and cleanup. Workers received prepared messages, allowed tool
names, and public model metadata. That stage used schema `4` to persist four
specialist executions and three handoffs. The verification result at the time
was 35 of 35 tests.

Earlier passages in this folder that describe "single-process" execution,
"coordinator, researcher, engineer, reviewer" personas, editable specialists,
or schema version 3 are historical. Use the runtime folder for current
architecture, parameters, bugs, verification, and run instructions.

This folder contains the project documentation, operating record, architecture
report, learning path, parameter inventory, bug history, and runbook.

The application source remains one level above this folder. Open a PowerShell
terminal at the project root before running commands:

```powershell
Set-Location C:\Users\LEgion\Desktop\backend\Agent
```

## Historical Status

Tandem at this stage was a working, authenticated local agent workspace built
around one API process and four sequential child-process specialists. It was
more than a static MVP, but not yet a public production service.

Implemented behavior includes:

- React 19 and TypeScript workspace UI.
- Express API with cookie sessions and CSRF protection.
- SQLite persistence with schema migrations.
- Owner/viewer workspace membership and server-side authorization.
- Live Ollama inference and deterministic demo mode.
- Streaming chat and workflow execution with Server-Sent Events.
- Bounded model/tool rounds and repository tools.
- Durable workflow runs, agent runs, and tool traces.
- Four sequential OS-process specialists with persisted execution and handoff
  records under the version-4 schema.
- Lexical knowledge ingestion and retrieval.
- Human-approved repository proposals with stale-file detection.
- Request correlation, cancellation, readiness checks, and startup recovery.
- Responsive desktop/mobile layouts and authenticated browser QA.

The model verified at that stage was `qwen2.5-coder:3b` through Ollama. It
supported repository tools but did not support image understanding.

## Documentation Map

| Document                                                                                                         | Purpose                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [README.md](README.md)                                                                                           | Product overview, quick start, architecture, API, and boundaries                                            |
| [LEARNING_GUIDE.md](LEARNING_GUIDE.md)                                                                           | Complete parameter inventory, source-reading curriculum, traces, design rationale, bug lessons, and runbook |
| [IMPLEMENTATION_LOG.md](IMPLEMENTATION_LOG.md)                                                                   | Chronological operations record, stage history, decisions, and defect log                                   |
| [PROJECT_BUILD_REPORT.md](PROJECT_BUILD_REPORT.md)                                                               | Full build narrative, architecture alternatives, verification, and production boundary                      |
| [CONCURRENCY-AND-SSE-VALIDATION.md](CONCURRENCY-AND-SSE-VALIDATION.md)                                           | Repository-cache, SSE, provider-streaming, cancellation, and concurrency measurements                       |
| [PERFORMANCE-AND-STRESS.md](PERFORMANCE-AND-STRESS.md)                                                           | Short-request capacity, historical stream measurements, and links to current stress evidence                |
| [production-runtime-upgrade/13-STRESS-VALIDATION.md](production-runtime-upgrade/13-STRESS-VALIDATION.md)         | Authoritative large-scale SSE, DAG fan-out, memory-safety, and cleanup record                               |
| [production-runtime-upgrade/17-BROWSER-E2E.md](production-runtime-upgrade/17-BROWSER-E2E.md)                     | Browser-driven DAG completion, reload, resume, cancellation, and real-process cleanup evidence              |
| [production-runtime-upgrade/18-SERVER-TYPE-CONTRACTS.md](production-runtime-upgrade/18-SERVER-TYPE-CONTRACTS.md) | Static server contracts, compiler defects, runtime-validation boundary, and honest limitations              |
| [production-runtime-upgrade/19-CI-PIPELINE.md](production-runtime-upgrade/19-CI-PIPELINE.md)                     | Mandatory lockfile verification, optional integration jobs, workflow controls, and hosted-run boundary      |
| [production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md](production-runtime-upgrade/36-P2-PRODUCTION-HARDENING.md) | P2 bundle split, API contracts, lint enforcement, semantic exclusion test, and closeout evidence          |
| [production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](production-runtime-upgrade/37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md) | Final release audit, architecture rationale, deployment checklist, and honest production limits             |
| [production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md](production-runtime-upgrade/38-EXTERNAL-ENVIRONMENT-EVIDENCE.md) | Docker/Podman verification, single-host recovery, security boundary, TPM probe, and capacity evidence      |
| [START_HERE.md](START_HERE.md)                                                                                   | This entry point and reading order                                                                          |

## Read In This Order

1. Read the product scope and current boundaries in [README.md](README.md).
2. Read the full parameter inventory in
   [LEARNING_GUIDE.md, section 2](LEARNING_GUIDE.md#2-the-configuration-and-parameter-inventory).
3. Follow the twelve-stage source-reading path in
   [LEARNING_GUIDE.md, section 4](LEARNING_GUIDE.md#4-how-to-read-the-project).
4. Trace the four requests in
   [LEARNING_GUIDE.md, section 5](LEARNING_GUIDE.md#5-four-request-walkthroughs).
5. Study the architectural decisions in
   [LEARNING_GUIDE.md, section 6](LEARNING_GUIDE.md#6-why-these-choices-instead-of-the-alternatives).
6. Study the bugs and lessons in
   [LEARNING_GUIDE.md, section 7](LEARNING_GUIDE.md#7-bugs-encountered-and-what-they-teach)
   and the complete defect tables in
   [IMPLEMENTATION_LOG.md](IMPLEMENTATION_LOG.md#bug-and-problem-history).
7. Follow the runbook in
   [LEARNING_GUIDE.md, section 8](LEARNING_GUIDE.md#8-run-the-project).
8. Compare the final evidence with
   [PROJECT_BUILD_REPORT.md, section 17](PROJECT_BUILD_REPORT.md#17-verification).

## Parameter Inventory

The complete inventory is in
[LEARNING_GUIDE.md, section 2](LEARNING_GUIDE.md#2-the-configuration-and-parameter-inventory).
It covers every environment variable and every behavior-controlled default.

The inventory is organized into:

- Active local environment.
- All environment variables.
- Provider defaults and request shape.
- Product defaults.
- Model, tool, prompt, workflow, and stream budgets.
- Request validation ranges.
- Repository safety and file limits.
- Authentication and security defaults.
- Knowledge, database, and retention defaults.

Important configuration groups:

- Server: `HOST`, `PORT`, `NODE_ENV`, `TANDEM_DATA_DIR`.
- Provider: `TANDEM_MODEL_PROVIDER`, `TANDEM_MODEL`,
  `TANDEM_MODEL_BASE_URL`, `TANDEM_MODEL_API_KEY`,
  `TANDEM_MODEL_VISION`, `TANDEM_MODEL_TIMEOUT_MS`.
- Authentication: `TANDEM_SESSION_HOURS`, `TANDEM_COOKIE_SECURE`.
- Rate limits: `TANDEM_PUBLIC_RATE_LIMIT_PER_MINUTE`,
  `TANDEM_RATE_LIMIT_PER_MINUTE`.
- Repository: `TANDEM_REPOSITORY_MAX_FILES`,
  `TANDEM_REPOSITORY_MAX_BYTES`.
- Retention: workflow, agent, knowledge, proposal, audit, and usage retention
  variables.
- Operations: request logging, proxy trust, housekeeping interval, shutdown
  timeout, CORS, metrics access, visual QA URL, and Edge path.
- Streaming: `TANDEM_SSE_MAX_BUFFERED_BYTES`.

## Main Runtime Limits

| Control                                 | Current value         |
| --------------------------------------- | --------------------- |
| Model/tool rounds                       | 5                     |
| Tool calls per run                      | 12                    |
| Maximum tool result                     | 40,000 characters     |
| Repository text sent to model           | 24,000 characters     |
| Chat input                              | 120,000 characters    |
| Previous messages sent to model         | 12                    |
| Individual history message              | 12,000 characters     |
| Knowledge snippets in prompt            | 6                     |
| Individual prompt snippet               | 1,200 characters      |
| Workflow steps                          | 12                    |
| Workflow output in SSE                  | 2,000 characters      |
| Maximum buffered SSE bytes per response | 1 MiB by default      |
| Provider timeout                        | 120,000 ms by default |
| Session lifetime                        | 168 hours by default  |
| Repository proposal lifetime            | 24 hours              |
| Maximum readable repository file        | 512 KiB               |
| Maximum files in one proposal           | 20                    |
| Knowledge chunk target                  | 900 characters        |
| Knowledge chunk overlap                 | 120 characters        |

## Run The Project

For a one-click start that checks every prerequisite and starts only resources
already installed on this machine, run from PowerShell at the repository root:

```powershell
.\start-tandem.cmd
```

The default `all` mode starts the native API, Vite workspace, configured local
Ollama service when it is stopped, and the Docker Compose stack. Use
`.\start-tandem.cmd --mode=local` for native services only,
`.\start-tandem.cmd --mode=distributed` for Compose only, and
`.\start-tandem.cmd --mode=check` for preflight without starting anything. The
launcher prints a failed check and manual remediation before starting any
service when Node, packages, `.env`, models, Docker, Compose, or images are
missing. It never installs packages, downloads models or images, builds
containers, or edits `.env`. See the
[Windows runbook](production-runtime-upgrade/12-WINDOWS-RUNBOOK.md) for the
one-time manual bootstrap commands and process lifecycle details.

The manual steps below remain available when you need full control or a
production-like compiled build.

Check prerequisites:

```powershell
node -v
npm.cmd -v
ollama --version
```

Install dependencies:

```powershell
npm.cmd install
```

Create `.env` only when it does not already exist:

```powershell
if (-not (Test-Path -LiteralPath ".env")) {
  Copy-Item -LiteralPath ".env.example" -Destination ".env"
}
```

Start Ollama in a separate terminal:

```powershell
ollama pull qwen2.5-coder:3b
ollama serve
```

Start development mode:

```powershell
npm.cmd run dev
```

Open `http://127.0.0.1:5173`.

Build and start the compiled application:

```powershell
npm.cmd run build
npm.cmd start
```

Open `http://127.0.0.1:8787`.

## Verification

Run:

```powershell
node --check scripts\stress-api.mjs
node --check scripts\sse-capacity.mjs
npm.cmd test
npm.cmd run build
npm.cmd run bench:quick
npm.cmd run bench:sse:quick
npm.cmd audit --audit-level=moderate
```

Run browser QA while the compiled application is active:

```powershell
$env:TANDEM_APP_URL = "http://127.0.0.1:8787"
npm.cmd run qa:visual
Remove-Item Env:TANDEM_APP_URL
```

Run the self-contained durable DAG browser E2E:

```powershell
npm.cmd run test:e2e
```

The E2E command creates its own temporary API, data directory, provider, and
headless Edge profile. It does not use the development database.

Latest verification results at that stage:

- API and integration tests: 35 of 35 passed.
- Production build: 1,849 modules transformed.
- Dependency audit: 0 vulnerabilities.
- Capacity smoke test: completed through the temporary API and k6 harness.
- Sustained liveness: 4,500 requests/second for 30 seconds, p99 18.7 ms,
  zero dropped iterations.
- Overload boundary: 4,750 requests/second produced 311 dropped iterations
  and p99 113.1 ms.
- Repository tree: 399.9 successful requests/second at a 400/s open-loop
  target, p99 16.9 ms; the closed-loop run measured 1,597.4 QPS and p99
  83.3 ms.
- Concurrent SSE: 8, 16, 32, and 64 streams all completed. The tested
  normal-goodput envelope is 32 streams, where token-interval p99 was 69.3 ms
  and independent health-request p99 was 363.5 ms.
- SSE degradation: 64 streams completed, but health-request p99 crossed one
  second at 1,024.6 ms. The 96- and 128-stream runs are pressure evidence, not
  supported normal capacity.
- Cancellation cleanup: the latest quick run reaped the active worker in
  65.0 ms; earlier standard and overload runs measured 48.6 ms and 62.2 ms,
  with persisted `cancelled` state.
- Visual QA: desktop and 390 px mobile layouts passed.
- Dialog focus, Escape restoration, shortcut isolation, and command palette
  keyboard navigation passed.
- Health: ready, SQLite version-4 schema, Ollama connected, repository tools
  enabled, vision disabled.
- Historical build advisory: at this early stage the main JavaScript bundle
  exceeded Vite's 500 kB advisory. The current build lazy-loads nine
  major product surfaces plus the workspace shell, emits 32 chunks, and has no
  large-chunk warning.

## Historical Architecture In One Page

```text
PowerShell
  |
  +-- Vite on 5173 in development
  |     React client, local cache, authentication client, SSE parser
  |
  +-- Express on 8787
        static compiled shell
        request IDs and security headers
        session, CSRF, CORS, and rate limits
        authenticated workspace routes
        SQLite store and migrations
        provider-neutral model boundary
        multi-agent parent orchestrator
          +-- Researcher child process
          +-- Coder child process
          +-- Reviewer child process
          +-- Synthesizer child process
        bounded model/tool loop
        repository containment and proposals
        knowledge chunks and lexical retrieval
```

The server is authoritative. Browser state improves recovery and rendering
speed but cannot make authorization decisions.

## Why This Architecture

The detailed comparison is in
[LEARNING_GUIDE.md, section 6](LEARNING_GUIDE.md#6-why-these-choices-instead-of-the-alternatives)
and
[PROJECT_BUILD_REPORT.md, section 15](PROJECT_BUILD_REPORT.md#15-architectural-alternatives).

The main choices are:

- SQLite because this is one local process with a small operator footprint.
- A versioned workspace snapshot because the product domain is still changing.
- Optimistic revisions because stale browser state must not overwrite newer
  server state.
- Opaque server sessions because a browser-stored bearer token has a different
  revocation and exposure model.
- Server-side CSRF validation because the session cookie is browser-managed.
- SSE because chat, planning, tool work, and workflows are one-way event streams.
- Human approval because code changes need review and baseline hash validation.
- Lexical retrieval because it is deterministic and requires no vector service.
- Sequential child-process specialists because real OS boundaries existed at
  that stage, while parallel scheduling, independent retries, and durable
  queues did not yet exist.

## Bug History

The complete implementation log is
[IMPLEMENTATION_LOG.md](IMPLEMENTATION_LOG.md#bug-and-problem-history).
The narrative categorization is
[LEARNING_GUIDE.md, section 7](LEARNING_GUIDE.md#7-bugs-encountered-and-what-they-teach).
The build report records the same engineering themes in
[section 16](PROJECT_BUILD_REPORT.md#16-bug-and-problem-history).

The important defects encountered included:

- Bash attempted to start unavailable WSL instead of native PowerShell.
- Workspace identity was initially treated too much like a credential.
- A local cache could overwrite a newer server snapshot.
- Repository paths needed containment and protected-file rules.
- Proposal apply needed approval and stale-hash checks.
- Viewer controls were visible even when the server rejected them.
- Static content was mounted after authentication and returned `401` at `/`.
- Client disconnect did not initially stop in-process work.
- Late SSE callbacks could update a stopped or replaced run.
- Restart could leave rows marked `running`.
- Browser QA used a misleading desktop resize instead of device emulation.
- Global shortcuts could stack overlays behind an existing modal.
- A deferred `requestAnimationFrame` autofocus created a focus race.
- The proposal audit query exceeded the server list limit.

## Historical Production Boundary

At that stage, this was a real local runtime, but not a public production
deployment.

The unresolved production work recorded at that stage included identity
lifecycle hardening, MFA, password recovery, invitations, shared rate limiting,
provider fallback, centralized observability, transactional multi-file apply,
PostgreSQL planning, backup and restore operations, and broader cross-browser
E2E, 30-minute soak, remote-provider streaming capacity, write-heavy
contention, multi-process scaling, penetration, and large-repository testing.
The later durable-runtime upgrade addressed the historical queue, lease, retry,
resume, replay, and remote-sandbox gaps; use
[production-runtime-upgrade/README.md](production-runtime-upgrade/README.md)
for the current boundary.

## How To Prove Ownership

Work through the exercises in
[LEARNING_GUIDE.md, section 10](LEARNING_GUIDE.md#10-exercises-that-prove-you-own-the-code)
and the completion checklist in
[section 12](LEARNING_GUIDE.md#12-completion-checklist).

Be prepared to explain:

- Why the server, not the UI, enforces authorization.
- What a CSRF token protects and what it does not protect.
- How a repository proposal differs from a direct file write.
- What path containment does not guarantee.
- How the model/tool loop is bounded.
- What happens when a browser disconnects.
- Why an explicitly cancelled run differs from a failed one.
- Why a workflow is not a scheduler.
- What would be required to resume work after a restart.
- Why lexical retrieval is not semantic retrieval.
- Which production claims are intentionally not made.
