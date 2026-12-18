# Empty-Catch Audit

## Status

Completed on 2026-12-10 as production-hardening backlog item 13.

The audited claim is narrow: there are no syntactically empty `catch` blocks in
the production server, frontend source, or scripts directories. It does not
mean that every possible error is logged, propagated, or harmless.

## Implementation

The repository was checked with an exact empty-body search:

```powershell
rg -n -U 'catch(?: \([^)]*\))? \{\s*\}' server src scripts
```

The command produced no output. The search covers both `catch {}` and
`catch (error) {}` forms, including whitespace-only bodies.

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
| Add a broad lint rule that rejects all catches | Mechanically prevents a class of defect | Rejects required fallback and idempotent cleanup paths | Deferred |
| Keep targeted suppression and audit empty bodies | Preserves failure isolation and makes the risky syntax visible | Requires code review and future maintenance | Chosen |

## Defects Learned

- Broad textual searches produced false positives because comments and tests
  discuss catches without containing an empty catch.
- Catch bodies that only contain a comment are still empty at runtime. The
  exact regex is therefore part of the audit, not just a search for the word
  `catch`.
- Cleanup code must tolerate repeated close, cancellation, and terminal-state
  events without turning a harmless race into a second failure.
- Fallback behavior is easier to reason about when the fallback value and the
  reason are visible at the call site.

## Verified Evidence

The empty-catch scan returned no matches:

```text
rg -n -U 'catch(?: \([^)]*\))? \{\s*\}' server src scripts
no output
```

The aggregate verification completed after the audit:

```text
npm.cmd run verify
Server static checks passed
Backend: 143 discovered, 137 passed, 0 failed, 6 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build passed
```

## Mocked Evidence

No separate mock was introduced for this audit. Cancellation and cleanup
behavior is exercised by the existing backend and browser tests, including
already-terminal completion, failed child settlement, disconnected SSE
responses, and worker cancellation.

## Blocked or Unverified Evidence

- No complete static analysis proves the control-flow intent of every
  non-empty catch.
- No production incident replay has been run against every fallback branch.
- Hosted run `50030028688` observed the aggregate verification path containing
  this audit; browser, container, and live-provider jobs were not dispatched.

## Explicit Non-Claims

- This is not a claim that all catches were removed.
- This is not a claim that every suppressed error is safe for every caller.
- This is not a claim that empty catches are the only possible
  error-handling defect.
- This is not a production-wide error-observability guarantee.
