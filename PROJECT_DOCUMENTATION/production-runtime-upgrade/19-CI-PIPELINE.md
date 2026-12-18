# CI Pipeline

## Status

Implemented on 2026-12-10, extended on 2026-12-17 for the P0 provider
contract, and observed on 2026-12-18 for the mandatory hosted path.

The repository now has one portable GitHub Actions workflow at
[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml). Its mandatory
`verify` job installs the locked dependency set, runs the aggregate static
checks, executes both test suites, builds the production frontend, audits
production dependencies, and uploads the build artifact.

GitHub Actions run
[`50219528262`](https://github.com/LOVEflyingCOW/Agent/actions/runs/50219528262)
passed both the mandatory `Verify` job and `Distributed Compose Smoke`.
The optional Windows browser, real-container, and protected live-provider jobs
were not enabled in that run.

## Objective

The CI boundary should answer one question: can another machine reproduce the
project's supported install, static checks, tests, and production build from
the checked-in files?

The pipeline therefore has to:

- use the declared Node.js runtime;
- install from `package-lock.json` with `npm ci`;
- run every production server type check;
- run the aggregate TypeScript project check;
- run backend and frontend tests;
- produce the same production build users would deploy;
- fail on a high-severity production dependency advisory;
- preserve the build output as a short-lived artifact;
- avoid duplicate runs when a branch receives a quick succession of commits;
- keep optional browser and container integration jobs explicit rather than
  silently skipping them inside the mandatory job.

It does not claim that a green compile or test job proves sandbox isolation,
hosted browser compatibility, production availability, or multi-host
correctness.

## One Workflow, Five Jobs

The workflow uses a small job graph instead of several unrelated workflow
files.

```text
push / pull_request / manual dispatch
  |
  +-- verify (mandatory)
  |     npm ci
  |     npm run verify
  |       +-- typecheck
  |       +-- backend tests
  |       +-- frontend tests
  |       +-- production build
  |     production dependency audit
  |     upload dist
  |
  +-- browser-e2e (manual, needs verify)
  |     Windows Edge browser E2E
  |
  +-- distributed-compose (push / PR, needs verify)
  |     demo-provider Compose smoke
  |
  +-- real-provider-smoke (protected manual, needs verify)
  |     live-provider Compose DAG and effect-outbox probe
  |
  +-- container-integration (manual, needs verify)
        Ubuntu Docker sandbox lifecycle
```

The mandatory job runs on `ubuntu-latest` for pushes and pull requests. The
distributed Compose job also runs for pushes and pull requests. The manual
`workflow_dispatch` inputs independently enable the Windows browser,
live-provider, and real-container jobs. Every additional job first requires
the mandatory verification job to pass.

## Mandatory Verification Job

The `verify` job performs these steps:

1. Check out the source.
2. Install Node.js `24` with npm download caching.
3. Run `npm ci` from the lockfile.
4. Run `npm run verify`.
5. Run `npm audit --omit=dev --audit-level=high`.
6. Upload `dist` as a seven-day `production-dist` artifact.

`npm run verify` is deliberately composed from existing project commands:

```text
npm run verify
  npm run lint
  npm run typecheck
    npm run typecheck:server
    tsc -b
  npm test
    npm run test:backend
    npm run test:web
  npm run build
    tsc -b
    vite build --configLoader runner
  npm run audit:docs
```

This keeps local and CI behavior aligned. A developer can run the same root
command without reconstructing a CI-specific shell sequence.

`test:backend` also runs the distributed configuration suite. That suite
verifies production credential separation, token validation, runtime-role
identity, and the read-only runtime schema check without requiring PostgreSQL
to be available. PostgreSQL-specific contracts remain separately gated.

## Manual Integration Jobs

### Browser E2E

The browser job runs on `windows-latest` and executes:

```text
npm ci
npm run test:e2e
```

The local browser test has passed against the production shell in Microsoft
Edge. Running that job through hosted Windows CI is still unobserved.

### Real Container Integration

The container job runs on `ubuntu-latest`, pulls `node:24-slim`, sets:

```text
TANDEM_SANDBOX_RUNTIME=docker
TANDEM_SANDBOX_TEST_IMAGE=node:24-slim
```

and runs the backend suite. The real-container test is therefore no longer an
undocumented environment variable that only a developer can remember.

The earlier local Docker Desktop blocker was resolved on 2026-12-16. Docker
Engine 29.3.1 built `tandem-specialist:local`, and the real sandbox and
specialist tests passed 13 of 13 together. A broader local rerun on 2026-12-18
passed 11 sandbox tests and 5 specialist tests on Docker. The same 16 focused
tests passed with rootless Podman 5.8.10/5.8.11. The optional hosted container
and Podman jobs remain unobserved because they are manual jobs.

### Distributed Compose

The distributed job renders and validates the Compose configuration, pulls the
pinned PostgreSQL and sandbox images, starts the single-host stack, waits for
readiness, and runs `npm run smoke:distributed`. Its teardown uses
`docker compose down -v` because the hosted runner is disposable.

The job proves the demo-provider workflow, worker claims, ordered REST and SSE
events, replay, cancellation, dead-letter handling, sandbox cleanup, and
service health on a clean Ubuntu runner.

### Protected Real-Provider Smoke

The `real-provider-smoke` job is gated by:

- a manual dispatch with `run_real_provider_smoke=true`;
- the GitHub environment named `real-provider-smoke`;
- environment variable configuration;
- environment secret `TANDEM_MODEL_API_KEY`.

Before startup, `npm run verify:compose-provider-scope` verifies from rendered
Compose JSON that the key reaches only `api-a` and `api-b`. The job then starts
Compose and runs `npm run smoke:distributed:provider`. That smoke requires
non-demo model output, at least two workers, an API gateway instance, gapless
events, and a succeeded no-replay effect.

The environment is the approval and secret boundary. Putting this call on every
push would spend provider quota, expose a long-lived secret to ordinary branch
work, and turn external availability into a routine build dependency.

## Workflow Controls

The workflow includes:

- `permissions: contents: read`, so the default token cannot write repository
  content;
- a concurrency group scoped to workflow and Git reference;
- `cancel-in-progress: true`, which cancels superseded runs on the same
  reference;
- a 20-minute timeout for mandatory verification;
- a 25-minute timeout for browser E2E;
- a 30-minute timeout for distributed Compose;
- a 35-minute timeout for the protected live-provider smoke;
- a 20-minute timeout for container integration;
- manual boolean inputs for the optional integration jobs;
- a `needs: verify` dependency for every additional job;
- a Node.js `24` environment value shared by all jobs;
- npm dependency caching at the setup step;
- an artifact upload that fails if the production build is missing.

The timeout is a failure boundary, not a performance target. The test jobs are
not combined into one job because Windows browser execution and Linux Docker
execution require different runners and should have independent logs.

## Why This Approach

| Alternative                                                                     | Benefit                                                                                                                                  | Cost or risk                                                                                                                                                      | Decision                        |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Keep the type-check-only workflow                                               | Small, fast, already passing                                                                                                             | It can be green while backend tests, frontend tests, or the production build fail                                                                                 | Rejected                        |
| Add a second workflow for every concern                                         | Clear separate badges and logs                                                                                                           | Duplicates checkout, install, cache, and orchestration; dependency changes must be updated in several places; optional integration can drift from mandatory tests | Rejected                        |
| Put every command in one raw shell step                                         | Few logs and little YAML                                                                                                                 | Poor step-level diagnosis, harder artifact handling, and no platform-specific job split                                                                           | Rejected                        |
| Run every browser and container test on every push                              | Maximum routine coverage                                                                                                                 | Slow, platform-heavy, and likely to fail for environment reasons unrelated to a documentation or backend change                                                   | Deferred behind manual dispatch |
| Add a separate CI provider                                                     | More providers and hosted runners                                                                                                        | Adds another credential and configuration surface after GitHub Actions already matches the source host                                                           | Not justified now               |
| One workflow with a mandatory verify job and explicit optional integration jobs | Reuses lockfile and project commands, provides meaningful failure steps, preserves platform separation, and exposes gated tests honestly | Requires discipline to dispatch optional jobs and record them separately                                                                                           | Chosen                          |

The design favors a trustworthy required signal over collecting more badges.
A mandatory job that cannot pass while tests or the build fail is more useful
than several narrowly scoped jobs with ambiguous coverage.

## Static-Gate Boundary

The configured static gate is TypeScript:

- checked JavaScript for every production server module;
- both TypeScript project references;
- the production frontend build.

The root `verify` command now runs ESLint, server JavaScript checked by
TypeScript, both TypeScript project references, backend and frontend tests, the
production build, and the documentation-link audit. ESLint and type checking
cover different failure classes: rule/pattern defects and contract/type
defects.

## Node.js Contract

`package.json` now declares:

```json
{
  "engines": {
    "node": ">=24"
  }
}
```

The lockfile was updated to carry the same engine contract. Node.js 24 is not
an arbitrary CI preference: the application uses the built-in `node:sqlite`
module and is tested on that runtime.

An engine declaration informs tooling and contributors. It does not install
Node.js or enforce the runtime by itself; the workflow's `setup-node` step is
the enforcement point in CI.

## Defects Learned From

Detailed entries are in [09-BUG-HISTORY.md](09-BUG-HISTORY.md).

### A type-check-only workflow created false confidence

The earlier `.github/workflows/server-typecheck.yml` proved one valuable
contract but could pass while backend tests, frontend tests, audit policy, or
the production build failed. A passing badge would have overstated the
project's readiness.

The replacement mandatory job runs the complete local verification chain.
The optional jobs remain separate because a skipped integration environment
must not be confused with a successful integration test.

### Documentation retained the superseded workflow

After the full pipeline replaced the focused workflow, several pages still
linked to the deleted file and described the complete pipeline as future work.
The project would otherwise contain a workflow that existed in YAML and a
different workflow described in Markdown.

The runtime map, build log, type-contract page, backlog, and this page are now
aligned with `.github/workflows/ci.yml`.

## Verification

The following local checks passed after the workflow and package changes:

```text
npm.cmd run verify
  typecheck: passed
  backend: 172 discovered, 163 passed, 0 failed, 9 environment-gated skips
  frontend: 5 files, 26 tests passed
  build: 1,852 modules transformed, 32 chunks, passed

npx.cmd --yes prettier@3.6.2 --check .github/workflows/ci.yml
  passed

npm.cmd audit --omit=dev --audit-level=high
  0 vulnerabilities
```

The current build emits no large-chunk warning. Its two largest main JavaScript
entry and shared chunks are 259.15 kB and 168.98 kB.

Hosted evidence:

```text
GitHub Actions run: 50219528262
Verify: passed
Distributed Compose Smoke: passed
Browser E2E: not run
Real Container Integration: not run
Real Provider Distributed Smoke: not run
```

Commands a contributor can use:

```powershell
npm.cmd ci
npm.cmd run verify
npm.cmd audit --omit=dev --audit-level=high
npx.cmd --yes prettier@3.6.2 --check .github/workflows/ci.yml
```

## Files Changed

```text
package.json
package-lock.json
.github/workflows/ci.yml
.github/workflows/server-typecheck.yml (removed)
PROJECT_DOCUMENTATION/production-runtime-upgrade/19-CI-PIPELINE.md
```

The broader documentation update also reconciles the numbered-page inventory,
status ledger, bug history, verification index, and source-of-truth links.

## Evidence Boundaries

Configured but not observed from hosted CI:

- branch protection or required-check configuration;
- hosted Windows Edge execution;
- hosted Ubuntu Docker execution;
- hosted live-provider execution;
- GitHub environment protection and required-review behavior;
- long-term artifact retention behavior on GitHub.

Verified locally:

- the exact `npm run verify` command;
- workflow YAML formatting;
- production dependency audit;
- backend and frontend test suites;
- production build.

Verified on hosted CI:

- locked installation from `package-lock.json`;
- ESLint, server and frontend type checks, backend and frontend tests, build,
  and documentation audit in the mandatory `Verify` job;
- production dependency audit and `production-dist` artifact upload;
- the two-replica/three-worker distributed Compose smoke with PostgreSQL.

Still environment-blocked:

- hosted Podman job observation;
- Windows container bind-mount compatibility beyond the tested Docker Desktop
  configuration;
- hardware-backed worker attestation.

Do not describe the configured optional jobs as passed. A workflow definition
is executable intent; only a recorded run is execution evidence.

## How to Study This Pipeline

1. Read [`package.json`](../../package.json) and identify the root `verify`
   command.
2. Expand each script in that command until you reach the compiler, test
   runners, and Vite build.
3. Read [`ci.yml`](../../.github/workflows/ci.yml) and map each YAML step to a
   root command.
4. Follow `npm ci` to `package-lock.json` and the declared Node.js engine.
5. Follow the artifact upload path from `npm run build` to `dist`.
6. Compare the mandatory `verify` job with the manually dispatched browser and
   container jobs.
7. Read [18-SERVER-TYPE-CONTRACTS.md](18-SERVER-TYPE-CONTRACTS.md) to see what
   the type-check portion proves and what it does not.
8. Read [17-BROWSER-E2E.md](17-BROWSER-E2E.md) for locally verified browser
   evidence.
9. Explain why a skipped Docker test remains visible instead of being treated
   as a pass.

The ownership test is not "does the YAML contain many commands?" It is "can I
explain which failures this pipeline must catch, which failures it cannot
catch, and how I would add the next required job without weakening those
guarantees?"

Next: [09-BUG-HISTORY.md](09-BUG-HISTORY.md).
