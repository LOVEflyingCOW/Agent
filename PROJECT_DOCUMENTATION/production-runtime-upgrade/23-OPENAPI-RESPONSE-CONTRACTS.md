# OpenAPI Response Contracts

## Status

Completed and strengthened on 2026-12-18 as production-hardening backlog item
14.

The checked contract is the repository's OpenAPI document and its focused
verification test. It describes the mounted HTTP surface; it does not generate
the runtime or prove that every external client handles the document
correctly.

## Implementation

The document is maintained in
[server/openapi.mjs](../../server/openapi.mjs), and the contract checks are in
[server/openapi.test.mjs](../../server/openapi.test.mjs).

Current document facts:

- version: `0.5.0`;
- paths: `78`;
- operations: `88`;
- schemas: `130`.

The tests verify that:

- local `$ref` targets resolve;
- operation IDs are unique;
- mounted Express routes and documented routes match exactly;
- every successful response that declares a body has at least one media type
  with a schema;
- the only bodyless success response is `POST /worker/tasks/claim` with `204 No
  Content`, and it must not declare response content;
- documented error responses use `ErrorEnvelope`, except health `503`
  responses;
- important schemas include concrete examples;
- representative live HTTP envelopes include the required request ID and
  response fields.

The route test is intentionally bidirectional. It catches both a runtime route
that was omitted from the document and a documented route that no longer
exists.

## Accepted Limits

- The document is hand-authored and checked by tests; it is not generated
  from Express decorators or the runtime AST.
- Schema examples are illustrative and are not a full client compatibility
  suite.
- The route comparison covers the mounted HTTP router, not every possible
  reverse-proxy or deployment rewrite.
- Error envelopes have a common contract, but individual route-specific
  error prose and recovery instructions may still vary.
- The document does not claim that every provider or remote-worker response
  has been exercised against a live external service.

## Alternatives Considered

| Alternative | Benefit | Cost or risk | Decision |
| --- | --- | --- | --- |
| Generate OpenAPI from Zod | Reduces duplicate request schemas | Requires a generation layer and still needs route metadata and response examples | Deferred |
| Generate from Express decorators | Keeps route metadata close to handlers | The server currently uses plain Express and JavaScript; a decorator migration would be broad | Rejected for this iteration |
| Maintain a document without route checks | Low implementation cost | Route drift and missing responses go unnoticed | Rejected |
| Maintain a checked document with response fixtures | Finds route and envelope drift without changing runtime architecture | Requires maintenance and representative fixtures | Chosen |

## Defects Learned

- A route list can look complete while omitting a newly mounted API family.
- A shared error schema is not enough if a route documents an unrelated
  response shape.
- Health checks need a deliberate exception because a `503` still represents
  a meaningful readiness result rather than the general API error envelope.
- Examples become part of the contract when clients copy them; they need the
  same review as field definitions.
- Request IDs are useful only when the header and response body remain
  consistent under error paths.
- Checking only a hand-picked set of core routes left future successful
  responses able to omit a schema. The test now applies the body-schema rule to
  every documented success status.
- A `204 No Content` response is not a missing schema if it correctly declares
  no content. The rule treats that status as an explicit exception rather than
  weakening the check globally.

## Verified Evidence

The focused verification was run with:

```powershell
node --test server/openapi.test.mjs
```

Result: 6 of 6 tests passed.

The aggregate verification also passed:

```text
npm.cmd run verify
Server static checks passed
Backend: 172 discovered, 163 passed, 0 failed, 9 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build: 1,852 modules, 32 chunks
Documentation audit: passed
```

The current document reports `78` paths, `88` operations, and `130` schemas.

## Mocked Evidence

The representative live HTTP envelope checks use the test fixture and local
Express server. Provider-dependent examples and remote-worker responses are
not treated as evidence that an external service is available.

## Blocked or Unverified Evidence

- No hosted API consumer has parsed the document in CI.
- No generated client or SDK is produced from the document.
- No complete live-provider response matrix is recorded.
- P2 hosted run `50219528262` observed the aggregate verification. The final
  local release audit for the strengthened universal schema rule is recorded
  in
  [37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md).

## Explicit Non-Claims

- OpenAPI coverage is not proof of runtime correctness.
- The document is not a generated source of truth for the TypeScript client.
- A passing schema example does not prove every response branch.
- The API is not claimed to be a public, versioned SaaS contract.
