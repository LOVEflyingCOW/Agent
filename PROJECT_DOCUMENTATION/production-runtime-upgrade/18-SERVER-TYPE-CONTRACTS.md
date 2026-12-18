# Server Static Type Contracts

## Status

Completed on 2026-12-10 as production-hardening backlog item 8.

The acceptance boundary is repeatable static checking for every production
server module, not a partial check over a type-friendly subset. The current
command checks all `server/**/*.mjs` files while excluding test files, and the
aggregate CI verification command runs the same check on pushes and pull
requests.

This completion closes item 8. Backlog item 10 is documented separately in
[19-CI-PIPELINE.md](19-CI-PIPELINE.md).

## Objective

The server began as plain JavaScript. That made it easy to run directly under
Node without a build step, but it allowed values crossing process, provider,
database, and queue boundaries to be used with assumptions the compiler could
not inspect.

The goal was to make those assumptions visible and repeatable:

- null and undefined must be handled deliberately;
- caught values are unknown until narrowed;
- provider messages and tool calls have a shared structural shape;
- worker IPC messages are not treated as trusted typed objects;
- SQLite output is not assumed to be a string;
- durable tasks, workflow events, leases, and callbacks have stable contracts;
- a compiler failure is visible in local development and CI.

The goal was not to claim that JavaScript became TypeScript, that runtime
validation became unnecessary, or that a successful compile proves runtime
correctness.

## Why Checked JavaScript Instead of a TypeScript Rewrite

The present approach uses `allowJs` and `checkJs` over the existing runtime
modules. Shared boundary types are declared in an ambient `.d.ts` file.

| Option                                                           | Benefit                                                                            | Cost and risk                                                                                                                               | Decision                                |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Rewrite the server in TypeScript                                 | Strongest integrated syntax and tooling                                            | Large mechanical migration, output/build changes, startup-path changes, and a high chance of mixing type errors with behavioral regressions | Rejected for this iteration             |
| Keep JavaScript with no static check                             | No migration cost                                                                  | Null, undefined, IPC, provider, and SQLite assumptions remain invisible until runtime                                                       | Rejected                                |
| Use Zod only                                                     | Strong runtime validation                                                          | Does not check internal calls, callback signatures, nullable values, or type flow through the runtime                                       | Kept as a complement, not a replacement |
| Rely only on tests                                               | Exercises observed behavior                                                        | Does not cover every branch or internal call site and reports problems later                                                                | Kept as a complement, not a replacement |
| `checkJs` with strict null checks and ambient boundary contracts | Finds the highest-risk boundary assumptions without changing startup or deployment | Types are JSDoc and declarations; the result is not full TypeScript strictness                                                              | Chosen                                  |

The server is a working JavaScript runtime with dynamic provider payloads and
CommonJS/ESM interop. A staged static-contract pass provides useful evidence
now and leaves a possible TypeScript migration as a separate, behavior-focused
decision.

## Why Runtime Validation Still Exists

Static types describe the code's intended shape. They do not parse HTTP JSON,
provider responses, child-process messages, or SQLite rows.

The runtime therefore keeps independent checks:

- Zod validates request and task-graph input at the HTTP boundary.
- Provider payloads are normalized before they are treated as messages.
- IPC messages are checked before the parent accepts role, tool, model, or
  result fields.
- SQLite values are normalized with helpers such as `sqliteText()`,
  `parseStoredTimestamp()`, and `tryParseStoredTimestamp()`.
- Workflow status, workspace state, knowledge fields, graph steps, and nullable
  JSON columns are normalized when read.
- Attachment image URLs are narrowed at runtime before typed image content
  parts are built.
- Tests exercise malformed, expired, conflicting, cancelled, and missing-value
  paths that static analysis cannot execute.

This layering is intentional. Static analysis catches call-site mistakes;
runtime validation catches data that violates the contract at an external
boundary.

## Compiler Configuration

The server configuration is in
[tsconfig.server.json](../../tsconfig.server.json):

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "allowJs": true,
    "checkJs": true,
    "noEmit": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "strict": false,
    "noImplicitAny": false,
    "strictNullChecks": true,
    "useUnknownInCatchVariables": true,
    "types": ["node"]
  },
  "include": ["server/**/*.mjs", "server/**/*.d.ts"],
  "exclude": ["server/**/*.test.mjs"]
}
```

`strictNullChecks` and `useUnknownInCatchVariables` are the central settings.
They force explicit handling of nullable database columns, optional callback
values, unknown process messages, and caught errors.

This is not full TypeScript `strict` mode. `noImplicitAny` remains false
because the server intentionally receives dynamic JSON, tool arguments, and
provider extension fields. Describing this configuration as `strict: true`
would be inaccurate. It is a strict-null boundary pass over checked
JavaScript, with runtime structural validation retained.

The package scripts are:

```text
npm.cmd run typecheck:server
npm.cmd run typecheck
```

`typecheck:server` runs only the JavaScript server project. `typecheck` runs
the server project and both existing TypeScript project references.

The CI workflow is [.github/workflows/ci.yml](../../.github/workflows/ci.yml).
It uses Node.js 24, runs `npm ci`, and then runs `npm run verify`, which
includes `npm run typecheck:server` plus the aggregate TypeScript project check,
both test suites, and the production build.

No production module is excluded and no `@ts-nocheck` is used. Test files are
excluded because the server check is a production-module contract, and the
split backend and frontend suites execute those tests separately.

## Shared Boundary Contracts

The ambient contracts are in
[server/contracts.d.ts](../../server/contracts.d.ts). They are structural
declarations for values that cross important boundaries.

| Boundary                            | Contract                                                                 | Static purpose                                                                        | Runtime check                                                             |
| ----------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Provider configuration and messages | `TandemProviderConfig`, `TandemChatMessage`, content parts, usage        | Makes completion requests and provider responses inspectable                          | Provider payload normalization and error wrapping                         |
| Tool calls                          | `TandemToolCall`, `TandemToolDefinition`, `TandemToolExecutionRequest`   | Keeps call IDs, function names, argument text, sequence, and round fields explicit    | JSON parsing, name allowlists, parent-side validation                     |
| Worker IPC                          | `TandemWorkerIpcMessage`                                                 | Prevents child metadata from being accepted as an arbitrary trusted object            | Process-message shape checks and error settlement                         |
| SQLite rows                         | SQLite text, timestamp, JSON, workflow, workspace, and knowledge helpers | Exposes nullable columns and the full `SQLOutputValue` union                          | Type checks, JSON parsing, timestamp validation, malformed-step rejection |
| Workflow events                     | `TandemWorkflowEvent`                                                    | Requires sequence, type, payload, and creation time at call sites                     | Event builders, monotonic sequence persistence, replay tests              |
| Durable tasks                       | `TandemDurableTask`, `TandemTaskClaim`, `TandemTaskMutation`             | Makes task, attempt, dependency, output, and lease fields visible                     | Claim, resume, retry, completion, and conflict checks                     |
| Lease and store callbacks           | `TandemDurableWorkflowStore` and `TandemRunDurableTaskWorkflowOptions`   | Defines owner-checked store calls, task callbacks, abort signals, and event callbacks | Store methods enforce workspace, lease, attempt, and status constraints   |
| Model/tool loop callbacks           | `TandemRequestCompletion`, `TandemRunModelToolLoopOptions`               | Makes `onToken`, timeout, abort signal, tool executor, and usage callbacks explicit   | Tool-loop bounds, abort handling, provider deadline handling              |

The declarations are intentionally structural. They describe what a function
may consume without rewriting the runtime into classes or introducing a
server build step.

## Compiler Defects Found

### SQLite output was modeled too narrowly

`node:sqlite` does not return only strings. Its output union includes `null`,
numbers, bigints, strings, and byte arrays. Code that treated every selected
value as a string could hide a malformed schema or read path until a runtime
comparison or date operation failed.

The database boundary now uses `sqliteText()` for required text fields and
rejects byte arrays and unsupported values. Timestamp helpers validate parsed
dates, while optional timestamp helpers return `null` instead of inventing a
date.

### Nullable JSON and timestamp columns were treated as present

Several rows can legitimately contain `null` for optional JSON, workflow
scope, or timestamp columns. Callers that assumed a value was always present
produced unsafe branches and ambiguous fallback behavior.

Stored workflow statuses, workspace state, knowledge fields, JSON columns,
timestamps, and workflow step arrays are now normalized or rejected
explicitly. Malformed stored step arrays are not silently accepted.

### Optional workflow scopes had the wrong inferred default type

Methods that can operate on one workflow or on every workflow use a nullable
scope. A default-parameter inference could describe the value differently from
the actual `null` branch, especially where the same value is passed into SQL
and nested helpers.

The methods now document nullable scopes with JSDoc and normalize the value
before it reaches the query.

### Attachment URLs were not safely narrowed

Provider image parts require a string data URL. Attachment input is externally
supplied and can omit or mis-type that field.

The runtime and orchestrator now check that the attachment type starts with
`image/`, that `dataUrl` is a string, and that it starts with `data:image/`
before constructing typed image content. This preserves the distinction
between a visible attachment and a valid provider image part.

### Empty promise settlement needed an explicit value

With checked JavaScript, a Promise whose type was effectively `void` could not
be settled with a bare empty callback in every inference path. The timeout and
polling helpers now call `resolve(undefined)`, making the empty result
explicit without changing runtime behavior.

### Queue and graph edge values can be undefined

`Array.prototype.shift()` returns `string | undefined`, even when the loop
condition suggests an element exists. DAG depth calculations also needed an
explicit numeric fallback.

The queue path now exits if the shifted key is undefined, and depth
normalization uses a numeric fallback before validation and persistence.

## Verification

The recorded verification after the type-contract pass was:

```text
npm.cmd run typecheck:server
Passed across all production server modules

npm.cmd run typecheck
Passed: server JavaScript plus both TypeScript project references

npm.cmd run test:backend
172 discovered, 163 passed, 0 failed, 9 environment-gated tests skipped

npm.cmd run test:web
5 files passed, 26 tests passed, 0 failed

npm.cmd run build
1,852 modules transformed, production build passed
32 chunks emitted with no large-chunk warning
Entry and shared JavaScript chunks: 259.15 kB and 168.98 kB
```

The skipped backend test is the real-container sandbox lifecycle test. Docker
Desktop's Linux engine was unavailable, so real container execution remains
unverified.

The current evidence is:

- focused type check passes;
- aggregate TypeScript project check passes;
- backend and frontend regression suites pass within the stated boundaries;
- production build passes;
- the CI workflow configuration includes the server command in its mandatory
  verification job.

It is not evidence that:

- every dynamic payload is typed end to end;
- tests are statically checked by this project;
- OpenAPI response types are generated from the runtime;
- authentication, authorization, leases, or sandbox isolation are correct by
  compilation alone;
- the hosted CI workflow has executed successfully on a Git host;
- real container execution has been validated.

## Why No Suppression Was Used

`@ts-nocheck`, production-module exclusions, and disabling
`strictNullChecks` would make the command pass without proving the boundary
assumptions that motivated item 8. They were not used.

The remaining dynamic areas are represented honestly with `unknown`, runtime
narrowing, ambient structural declarations, or explicit JSDoc, rather than
silenced. If a future module cannot be checked without suppression, that should
be treated as a design problem and documented, not hidden in the status.

## Study Path

Read the implementation in this order:

1. [tsconfig.server.json](../../tsconfig.server.json) for the exact compiler
   contract.
2. [server/contracts.d.ts](../../server/contracts.d.ts) for the shared boundary
   shapes.
3. [server/database.mjs](../../server/database.mjs), starting with
   `sqliteText()`, `parseStoredTimestamp()`, and
   `tryParseStoredTimestamp()`, then follow one workflow read path.
4. [server/runtime.mjs](../../server/runtime.mjs) and
   [server/multi-agent-orchestrator.mjs](../../server/multi-agent-orchestrator.mjs)
   for provider image narrowing.
5. [server/validation.mjs](../../server/validation.mjs) for the DAG queue and
   graph-depth boundary.
6. [server/task-runtime.mjs](../../server/task-runtime.mjs) and
   [server/database.mjs](../../server/database.mjs) for task claims, leases,
   callbacks, and workflow events.
7. [09-BUG-HISTORY.md](09-BUG-HISTORY.md) for the failures that led to the
   contracts.

Run `npm.cmd run typecheck:server` after each source-reading exercise. Then
change one JSDoc contract deliberately, observe the compiler error, and revert
the experiment. That demonstrates which callers depend on the type rather than
merely reading the declaration.

## Remaining Follow-Up

The next useful type-quality steps are:

1. Connect the workspace to a Git host and observe the configured CI workflow
   run end to end.
2. Consider a later full-strict TypeScript migration or a stricter
   `noImplicitAny` pass, with behavior tests guarding the migration.
3. Generate or validate OpenAPI response types against the runtime contracts.
4. Add static checks or type-level tests for client/server response shapes.
5. Extend the contract audit to integration fixtures and external worker
   payloads.
6. Re-run the real-container lifecycle test on a host with a working Linux
   container engine.

Next: [09-BUG-HISTORY.md](09-BUG-HISTORY.md).
