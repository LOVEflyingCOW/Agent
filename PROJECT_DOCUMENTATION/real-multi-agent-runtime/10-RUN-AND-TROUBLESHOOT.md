# Run And Troubleshoot

> **Historical documentation notice, 2026-12-08:** This runbook targets the
> earlier fixed specialist runtime. Use
> [../production-runtime-upgrade/12-WINDOWS-RUNBOOK.md](../production-runtime-upgrade/12-WINDOWS-RUNBOOK.md)
> for the current API, worker, Docker/Podman, and PowerShell procedures.

## Before You Start

Use Windows PowerShell from the project root:

```text
C:\Users\LEgion\Desktop\backend\Agent
```

Do not use WSL or Bash. WSL is not required by the project.

Prerequisites:

- Node.js 24 or newer.
- `npm.cmd`.
- A local Ollama installation or an OpenAI-compatible provider.
- Windows Edge if you want to run the built-in visual QA.

Node 24 matters because the server uses Node's built-in `node:sqlite` module.

## Install

If dependencies are not installed:

```powershell
npm.cmd install
```

The project already has a lockfile. Do not casually delete it or install a
second package manager.

## Configure The Provider

The public template is `.env.example`. Edit the local `.env` for the machine.
Do not publish or paste the contents of `.env`.

### Local Ollama

Example configuration:

```dotenv
TANDEM_MODEL_PROVIDER=ollama
TANDEM_MODEL=qwen2.5-coder:3b
TANDEM_MODEL_BASE_URL=http://127.0.0.1:11434/v1
TANDEM_MODEL_VISION=0
TANDEM_MODEL_TIMEOUT_MS=120000
PORT=8787
```

Start Ollama in a separate PowerShell window:

```powershell
ollama serve
```

Pull a model that is actually installed or available:

```powershell
ollama pull qwen2.5-coder:3b
```

Check the local endpoint:

```powershell
Invoke-RestMethod http://127.0.0.1:11434/api/tags
```

The project expects an OpenAI-compatible `/v1` endpoint. A native Ollama API
URL without the compatibility path is not the same thing.

### OpenAI

Use the provider and key only in the local environment:

```dotenv
TANDEM_MODEL_PROVIDER=openai
TANDEM_MODEL=gpt-4.1-mini
TANDEM_MODEL_BASE_URL=https://api.openai.com/v1
TANDEM_MODEL_API_KEY=your-local-key
TANDEM_MODEL_VISION=1
```

The key belongs in the parent environment. It is not passed into worker child
environments.

### Generic Compatible Endpoint

```dotenv
TANDEM_MODEL_PROVIDER=compatible
TANDEM_MODEL=your-model
TANDEM_MODEL_BASE_URL=http://127.0.0.1:9000/v1
TANDEM_MODEL_API_KEY=optional
```

### Per-Role Models

Only set these when the endpoint hosts each model:

```dotenv
TANDEM_RESEARCHER_MODEL=qwen2.5-coder:3b
TANDEM_CODER_MODEL=qwen2.5-coder:7b
TANDEM_REVIEWER_MODEL=qwen2.5-coder:7b
TANDEM_SYNTHESIZER_MODEL=qwen2.5-coder:3b
```

If a role model is absent, that specialist fails. The runtime does not silently
fall back to a different model after a route has been selected.

## Development Mode

Start the API and Vite development server:

```powershell
npm.cmd run dev
```

Use the browser URL printed by Vite. The API development process watches
`server/index.mjs`.

To start only the API:

```powershell
npm.cmd run dev:api
```

To start only the Vite frontend:

```powershell
npm.cmd run dev:web
```

## Production-Style Local Run

Build:

```powershell
npm.cmd run build
```

Start the compiled app:

```powershell
npm.cmd start
```

Open:

```text
http://127.0.0.1:8787
```

For a first use, register a local account. The app creates or claims a starter
workspace according to the authentication flow. Then choose Team mode in the
composer to exercise the process-isolated graph.

## Test And Audit

```powershell
npm.cmd test
npm.cmd audit --audit-level=moderate
```

The test suite spawns real child processes for the team cases. It may take
longer than a pure unit suite.

## Visual QA

The visual QA script uses Microsoft Edge's DevTools endpoint and writes
screenshots into the project root.

With the app running:

```powershell
$env:TANDEM_APP_URL = "http://127.0.0.1:8787"
npm.cmd run qa:visual
Remove-Item Env:TANDEM_APP_URL
```

If Edge is not found automatically:

```powershell
$env:EDGE_PATH = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
npm.cmd run qa:visual
Remove-Item Env:EDGE_PATH
```

The QA script creates temporary browser profiles under the OS temporary
directory. It should not create browser profile databases inside the project,
because Vite may try to watch locked files.

## Port Conflicts

Check who owns the port:

```powershell
Get-NetTCPConnection -LocalPort 8787 -State Listen |
  Select-Object LocalAddress, LocalPort, OwningProcess
```

Inspect the process before stopping anything:

```powershell
Get-Process -Id <pid> | Select-Object Id, ProcessName, Path
```

Use a different port rather than terminating an unrelated process:

```powershell
$env:PORT = "8788"
npm.cmd start
```

Change the browser URL and `TANDEM_APP_URL` to match.

## SQLite Problems

Check the Node version first:

```powershell
node --version
```

If Node is not 24 or newer, `node:sqlite` may be unavailable or incompatible.
Install/use a supported Node release before debugging application code.

Check that the data directory is writable:

```powershell
Get-Item server\data
```

If `TANDEM_DATA_DIR` points somewhere custom, verify that the process account
can create and update the SQLite files there. Do not delete the database while
the server is running.

A database error in a streaming request is a server failure, not a reason to
retry with a hidden in-memory database. Keep the configured data path and
inspect the error.

## Provider Is Unavailable

Symptoms:

- Health says the provider is not configured.
- A team run fails before a specialist produces output.
- Every role times out.
- The UI shows a provider error but the process graph stays queued.

Check:

1. The provider process is running.
2. The base URL includes the expected `/v1` compatibility path.
3. The configured model exists.
4. The API key is valid when required.
5. `TANDEM_MODEL_VISION=1` only when the model really accepts images.
6. The role-specific model overrides point to installed models.

For Ollama:

```powershell
Invoke-RestMethod http://127.0.0.1:11434/api/tags
ollama list
```

Do not expose an API key while checking logs.

## Worker Readiness Timeout

The default readiness timeout is `10,000 ms`. If a child cannot load:

- Node may be unable to resolve the worker file.
- `node:sqlite` or another runtime import may be incompatible.
- The child environment may be missing a required system variable.
- The process may be blocked by security software.

The child environment is intentionally narrow. Add only a necessary,
non-secret variable to the explicit allowlist. Do not solve a startup error by
copying the entire parent environment into the child.

## Specialist Timeout

The default stage timeout is `180,000 ms`. If a specialist times out:

- The provider may be slow.
- The model may be too large for local hardware.
- The tool loop may be doing too much work.
- `TANDEM_MAX_MODEL_ROUNDS` or `TANDEM_MAX_TOOL_CALLS` may need adjustment.

Do not simply raise every timeout to hide an unavailable provider. Check the
provider path and model behavior first.

## Model Timeout

The default provider deadline is `120,000 ms`, clamped to
`100..300000 ms` in the team runtime. A provider timeout is different from a
stage timeout:

- Provider timeout: one model HTTP call took too long.
- Specialist timeout: one complete stage, including tool rounds, took too
  long.
- Readiness timeout: the child never announced readiness.

Use the error text and persisted execution record to identify which one fired.

## Stale Child Processes

List Node processes and inspect command lines before terminating anything:

```powershell
Get-CimInstance Win32_Process |
  Where-Object {
    $_.Name -match '^node(\.exe)?$' -and
    $_.CommandLine -like '*agent-worker.mjs*'
  } |
  Select-Object ProcessId, Name, CommandLine
```

Terminate only a verified orphan by PID:

```powershell
Stop-Process -Id <pid>
```

Do not terminate every Node process on the machine. Editors, language servers,
and unrelated applications may be using Node.

## Authentication And Workspace Errors

If the browser receives `401`:

- Sign in again.
- The local session may have expired or been revoked.
- A CSRF token may be missing from a mutation request.

If the browser receives `403`:

- The account may be a viewer rather than an owner.
- The request may target a workspace the account does not own.
- The operation may require an owner-only approval or cancellation path.

If the request targets the wrong workspace:

- Check the workspace selector.
- Refresh the authenticated workspace list.
- Do not hardcode a workspace ID in a reusable client.

The server is the authority. Hiding a button is not a substitute for the
workspace/role check.

## Team Mode Appears To Use One Agent

Check the following in order:

1. The composer is set to Team, not Solo.
2. The provider is live; demo mode does not fork workers.
3. The request was not cancelled before the graph started.
4. The `meta` event says `orchestration: "process-isolated-dag"`.
5. The persisted execution response has four specialist records.
6. The PIDs are distinct.
7. The test suite passes the four-PID assertion.

Do not infer team execution from role text in a model answer. Inspect the
execution records and PIDs.

## Final Answer Streams Slowly Or In Bursts

The Synthesizer requests provider streaming and forwards each parsed delta
through the parent bridge immediately. If the configured provider ignores
streaming and returns one complete response, the parent sends ordered
18-character fallback chunks after that response arrives. The fallback is
compatibility behavior, not provider-token streaming.

First final-token latency still includes Researcher, Coder, and Reviewer
because synthesis needs their handoffs. Agent, task, tool, and handoff events
should appear earlier. Inspect those events before treating a delayed final
token as an SSE bug.

For stream-pressure diagnosis, run:

```powershell
npm.cmd run bench:sse:quick
```

Check first-token p99, token-interval p99, independent health p99, completion
count, and events per second together. The tested normal-goodput envelope is
32 concurrent streams. At 64 streams all streams completed in the recorded
run, but health p99 crossed one second. Treat 96 and 128 streams as pressure
tests, not supported normal capacity.

If token intervals become large while health latency stays low, inspect the
provider cadence and the child-to-parent stream bridge. If health latency also
rises, the shared API event loop is under pressure. A slow client should be
destroyed after its response exceeds `TANDEM_SSE_MAX_BUFFERED_BYTES`; verify
that the normal disconnect cancellation path then closes the run.

## Visual QA Fails

Check:

1. The server is running at the exact `TANDEM_APP_URL`.
2. You used the production build if testing `8787`.
3. Edge is installed and `EDGE_PATH` is valid.
4. No previous QA process holds the temporary profile.
5. No Vite watcher is scanning a browser profile in the workspace.
6. The browser can register a local test account.
7. The UI has the four live role names, not stale fixtures.

Read the first assertion failure, not only the screenshot. The script checks
DOM contracts as well as visual containment.

## Build Warning

If the only build output at that historical stage was a bundle-size warning,
the build still
succeeded. Do not report a warning as a failing build.

The sensible future optimization is route/component lazy loading, measured
with a new bundle report. It is separate from multi-agent correctness.

## Shutdown

Stop the foreground process with `Ctrl+C`. Let the server run its shutdown
path. If a child remains after a forced parent kill, use the verified
`agent-worker.mjs` process list above rather than a broad process kill.

## Recommended Verification Sequence

```powershell
node --version
node --check scripts\visual-qa.mjs
npm.cmd test
npm.cmd run build
npm.cmd audit --audit-level=moderate
npm.cmd start
```

In another window:

```powershell
$env:TANDEM_APP_URL = "http://127.0.0.1:8787"
npm.cmd run qa:visual
Remove-Item Env:TANDEM_APP_URL
```

Only after those checks should you demonstrate a team request and inspect the
four PIDs, three handoffs, per-role models, and terminal status in the
execution graph.

Return to [README.md](README.md).
