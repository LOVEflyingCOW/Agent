# Parameters

> **Historical documentation notice, 2026-12-08:** These are the parameters of
> the earlier fixed specialist runtime. Use
> [../production-runtime-upgrade/07-PARAMETERS-AND-DEFAULTS.md](../production-runtime-upgrade/07-PARAMETERS-AND-DEFAULTS.md)
> for the current schema `6` durable-runtime limits and defaults.

## How Configuration Is Resolved

Use `.env.example` as the public configuration template. Do not copy the
contents of a real `.env` into documentation or chat.

Precedence is generally:

1. Explicit runtime options supplied by a test or embedding caller.
2. Environment variables loaded by the server.
3. Safe code defaults.

Per-role model routing uses:

```text
runtime.roleModels[role]
  -> TANDEM_<ROLE>_MODEL
  -> TANDEM_MODEL
  -> "unknown-model"
```

When a role value is present, it is trimmed and bounded to 160 characters.
The role value is public metadata sent to the child; the provider
configuration remains in the parent.

## Provider And Runtime

| Parameter | Default / behavior | Purpose |
| --- | --- | --- |
| `TANDEM_MODEL_PROVIDER` | Provider resolver determines | `ollama`, `openai`, or `compatible` |
| `TANDEM_MODEL` | Provider resolver determines | Base model used when no role override exists |
| `TANDEM_MODEL_BASE_URL` | Provider resolver determines | OpenAI-compatible endpoint used only by the parent |
| `TANDEM_MODEL_API_KEY` | Empty/unconfigured | Parent-only provider credential |
| `OPENAI_API_KEY` | Empty/unconfigured | Legacy OpenAI credential fallback |
| `OPENAI_MODEL` | Provider default | Legacy OpenAI model fallback |
| `TANDEM_MODEL_VISION` | `0` / false | Whether the configured model accepts image parts |
| `TANDEM_MODEL_TIMEOUT_MS` | `120000` | Provider deadline; team runtime clamp `100..300000` |
| `TANDEM_LOG_REQUESTS` | `0` | Request logging switch |
| `TANDEM_DATA_DIR` | Project server data directory | SQLite and repository storage location |
| `HOST` | Server default | HTTP bind address |
| `PORT` | `8787` in the example | HTTP port |
| `NODE_ENV` | Runtime default | Production/test behavior and test-only fault switches |

The worker receives the public provider label and model name, not the API key
or base URL.

## Per-Role Models

```text
TANDEM_RESEARCHER_MODEL
TANDEM_CODER_MODEL
TANDEM_REVIEWER_MODEL
TANDEM_SYNTHESIZER_MODEL
```

These may point to different models on the same compatible endpoint. The
current `meta.specialistModels` response and the UI execution graph expose the
resolved values. The integration test verifies four distinct role routes:

```text
research-model
coding-model
review-model
synthesis-model
```

Role-specific model routing is useful for a small local model on research,
a stronger coding model on implementation, a review model on correctness, and
a fast model on synthesis. It is not a model fallback policy: if a configured
model is unavailable, the specialist fails.

## Worker And Model Controls

| Parameter | Default | Clamp / meaning |
| --- | --- | --- |
| `TANDEM_WORKER_READY_TIMEOUT_MS` | `10000` | `100..600000` ms for child readiness |
| `TANDEM_SPECIALIST_TIMEOUT_MS` | `180000` | `100..600000` ms for one complete specialist stage |
| `TANDEM_MODEL_TIMEOUT_MS` | `120000` | `100..300000` ms for one provider call |
| `TANDEM_MAX_MODEL_ROUNDS` | `5` | Maximum provider/tool rounds in a local loop |
| `TANDEM_MAX_TOOL_CALLS` | `12` | Maximum tool calls allowed in a local loop |
| `TANDEM_SSE_MAX_BUFFERED_BYTES` | `1048576` | `16384..67108864` bytes; a slower SSE response is destroyed at this bound |

The model timeout in the child/tool loop is also bounded by the runtime's
provider request contract. The specialist timeout is a stage-level deadline,
not a per-model deadline.

## Internal Payload Bounds

These are code-level bounds, not necessarily user-tunable environment
variables:

| Bound | Value |
| --- | --- |
| Maximum model messages per provider request | `200` |
| Maximum persisted specialist output | `120,000` characters |
| Maximum message/handoff text injected into a specialist prompt | `24,000` characters |
| Maximum tool result returned by the parent bridge | `80,000` serialized characters |
| Tool-loop serialized result limit | `40,000` characters |
| Recent conversation history messages | `10` |
| Knowledge snippets | `6` |
| Image attachments | `6` |
| Named non-image attachments | `8` |
| Handoff output persisted in JSON | `16,000` characters |
| Repository tree directory cache | `5,000` least-recently-used directories |
| Provider-stream fallback chunk | `18` characters |

If a tool result exceeds its bridge limit, the child receives an explicit
truncation error instead of an unbounded payload. Oversized input and output
are also bounded at persistence boundaries.

## Security And API Controls

| Parameter | Default / clamp | Purpose |
| --- | --- | --- |
| `TANDEM_SESSION_HOURS` | `168`; `1..720` | Browser session lifetime |
| `TANDEM_COOKIE_SECURE` | false unless configured | Secure cookie behavior |
| `TANDEM_TRUST_PROXY` | false unless configured | Trust proxy headers |
| `TANDEM_PUBLIC_RATE_LIMIT_PER_MINUTE` | `120`; `10..10000` | Public route limit |
| `TANDEM_RATE_LIMIT_PER_MINUTE` | `600`; `30..10000` | Authenticated/client limit |
| `TANDEM_ALLOWED_ORIGINS` | Configured allowlist | Allowed browser origins |
| `TANDEM_CORS_ORIGINS` | Configured allowlist | CORS origins |
| `TANDEM_ADMIN_EMAILS` | Empty | Admin identity allowlist |
| `TANDEM_OPERATOR_EMAILS` | Empty | Operator identity allowlist |

Authentication, CSRF, workspace ownership, and owner/viewer checks are not
replaced by these values. The parameters tune the outer HTTP boundary.

## Repository Limits

| Parameter | Default / clamp | Purpose |
| --- | --- | --- |
| `TANDEM_REPOSITORY_MAX_FILES` | `1000`; `10..100000` | Repository file-count quota |
| `TANDEM_REPOSITORY_MAX_BYTES` | `50 MiB`; `1 MiB..10 GiB` | Repository byte quota |

Related fixed limits:

- A readable or proposed file is bounded to `512 KiB`.
- A proposal may contain at most `20` files.
- A proposal is valid for `24` hours.
- Repository paths are relative, contained under the workspace root, and
  reject protected segments and symlink escape.

## Retention And Lifecycle

| Parameter | Default |
| --- | --- |
| `TANDEM_WORKFLOW_RETENTION_DAYS` | `90` |
| `TANDEM_AGENT_RETENTION_DAYS` | `90` |
| `TANDEM_KNOWLEDGE_RETENTION_DAYS` | `30` |
| `TANDEM_PROPOSAL_RETENTION_DAYS` | `90` |
| `TANDEM_AUDIT_RETENTION_DAYS` | `365` |
| `TANDEM_USAGE_RETENTION_DAYS` | `365` |

Housekeeping defaults:

| Parameter | Default | Clamp |
| --- | --- | --- |
| `TANDEM_HOUSEKEEPING_INTERVAL_MS` | `1 hour` | `60 s..24 h` |
| `TANDEM_SHUTDOWN_TIMEOUT_MS` | `10 s` | `1..60 s` |

Retention cleanup is not execution resumption. It removes or soft-deletes old
evidence; it does not extend a running worker's life.

## Test-Only Switches

These are honored only when the child environment has `NODE_ENV=test`:

| Parameter | Purpose |
| --- | --- |
| `TANDEM_WORKER_FAULT_ROLE` | Forces the named role to exit for crash testing |
| `TANDEM_WORKER_TOOL_POLICY_FAULT_ROLE` | Gives the named child an extra local tool to prove parent denial |
| `TANDEM_FAST_TIMING` | Shortens test wait paths |

Do not enable the fault switches in a normal development or production
session. They are intentionally included in the child environment allowlist
only so tests can exercise process failure without weakening normal provider
secret isolation.

## Visual QA

| Parameter | Purpose |
| --- | --- |
| `TANDEM_APP_URL` | Target URL for the browser QA script; defaults to `http://127.0.0.1:8787` |
| `EDGE_PATH` | Optional explicit Microsoft Edge executable path |

Example:

```powershell
$env:TANDEM_APP_URL = "http://127.0.0.1:8787"
npm.cmd run qa:visual
Remove-Item Env:TANDEM_APP_URL
```

## Configuration Checks

Before starting the app:

1. Confirm Node 24 is active.
2. Confirm the provider endpoint is reachable.
3. Confirm the model name exists at that endpoint.
4. Set `TANDEM_MODEL_VISION=1` only when the model really supports image parts.
5. Prefer role overrides only when the endpoint actually hosts those models.
6. Keep real credentials in the local `.env`, never in Markdown, screenshots, or
   test fixtures.

Next: [07-BUGS-AND-FIXES.md](07-BUGS-AND-FIXES.md).
