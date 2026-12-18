# Empty-Catch Audit

## Status

Completed and strengthened on 2026-12-18 as production-hardening backlog item
13.

The enforced claim is narrow: JavaScript and TypeScript/React source cannot
merge a syntactically empty block, including an empty `catch`. It does not mean
that every possible error is logged, propagated, or harmless.

## Implementation

The ESLint configuration in [eslint.config.js](../../eslint.config.js) enables
the core `no-empty` rule for both JavaScript and TypeScript/React scopes:

```js
"no-empty": ["error", { allowEmptyCatch: false }],
```

This runs in the aggregate `npm run verify` command. It rejects empty blocks,
not only catches, and the explicit `allowEmptyCatch: false` prevents ESLint's
default catch exception from weakening the rule.

The exact empty-body search remains useful as a second check:

```powershell
rg -n -U 'catch(?: \([^)]*\))? \{\s*\}' server src scripts
```

It returned no matches after the lint rule was enabled.

Non-empty catches that intentionally continue after a best-effort failure
remain in these files:

- `server/task-runtime.mjs` for already-terminal task and child cleanup paths;
- `server/repository.mjs` for stale filesystem entries and fallback reads;
- `server/sse.mjs` for callbacks on disconnected responses;
- `server/sandbox.mjs` for container or process cleanup that is already
  terminal;
- `server/database.mjs` for cache invalidation and journal recovery;
- `server/multi-agent-orchestrator.mjs` for cancelled child settlement;
- `src/storage.ts` for unavailable browser storage.

Those catches are deliberately non-empty because the operation is
best-effort, the state is already terminal, or the caller must continue with a
fallback. The surrounding code and comments explain the intended boundary.

## Accepted Limits

- The scan is syntactic. It detects empty catch bodies but cannot prove that
  every non-empty suppression is correct.
- A non-empty catch can still hide an error without recording its context.
- Comments are documentation, not structured telemetry.
- There is no repository-wide error-suppression lint rule or test that proves
  every catch is reachable only on the intended path.
- Logging every fallback would add noise for duplicate close events, stale
  files, and browser storage unavailability.

## Alternatives Considered

| Alternative | Benefit | Cost or risk | Decision |
| --- | --- | --- | --- |
| Remove every catch | Forces every failure to propagate | Turns harmless close races, stale cache entries, and unavailable browser storage into user-visible failures | Rejected |
| Replace every catch with a generic logger | More error records | Produces duplicate logs on normal disconnect and cleanup paths; contextual severity is still missing | Rejected |
| Reject all catches | Mechanically prevents a larger class of defect | Rejects required fallback and idempotent cleanup paths | Rejected |
| Enable `no-empty` and keep targeted non-empty suppression | Mechanically prevents accidental empty handlers while preserving failure isolation | Does not prove a non-empty suppression is correctly classified | Chosen |

## Defects Learned

- Broad textual searches produced false positives because comments and tests
  discuss catches without containing an empty catch.
- Catch bodies that only contain a comment are still empty at runtime. The
  exact regex is therefore part of the audit, not just a search for the word
  `catch`.
- A scan-only convention is easy to omit from future verification. Moving the
  rule into ESLint made the repository policy executable in the mandatory gate.
- ESLint's default `no-empty` behavior permits empty catches, so enabling the
  rule without `allowEmptyCatch: false` would have created a misleading check.
- Cleanup code must tolerate repeated close, cancellation, and terminal-state
  events without turning a harmless race into a second failure.
- Fallback behavior is easier to reason about when the fallback value and the
  reason are visible at the call site.

## Verified Evidence

The aggregate verification now rejects an empty catch through ESLint and
reported:

```text
npm.cmd run verify
Server static checks passed
Backend: 172 discovered, 163 passed, 0 failed, 9 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build: 1,852 modules, 32 chunks
Documentation audit: passed
```

The exact empty-catch search also returned no matches.

## Mocked Evidence

No separate mock was introduced for this audit. Cancellation and cleanup
behavior is exercised by the existing backend and browser tests, including
already-terminal completion, failed child settlement, disconnected SSE
responses, and worker cancellation.

## Blocked or Unverified Evidence

- No complete static analysis proves the control-flow intent of every
  non-empty catch.
- No production incident replay has been run against every fallback branch.
- P2 hosted run `50219528262` observed the aggregate verification path. The
  final local release audit is recorded in
  [37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md);
  browser, container, and live-provider jobs were not dispatched in that
  hosted run.

## Explicit Non-Claims

- This is not a claim that all catches were removed.
- This is not a claim that every suppressed error is safe for every caller.
- This is not a claim that empty catches are the only possible
  error-handling defect.
- This is not a production-wide error-observability guarantee.
