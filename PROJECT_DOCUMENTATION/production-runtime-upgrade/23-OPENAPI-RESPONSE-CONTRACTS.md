# OpenAPI Response Contracts

## Status

Completed on 2026-12-10 as production-hardening backlog item 14.

The checked contract is the repository's OpenAPI document and its focused
verification test. It describes the mounted HTTP surface; it does not generate
the runtime or prove that every external client handles the document
correctly.

## Implementation

The document is maintained in
[server/openapi.mjs](../../server/openapi.mjs), and the contract checks are in
[server/openapi.test.mjs](../../server/openapi.test.mjs).

Current document facts:

- version: `0.4.0`;
- paths: `63`;
- operations: `69`;
- schemas: `103`.

The tests verify that:

- local `$ref` targets resolve;
- operation IDs are unique;
- mounted Express routes and documented routes match exactly;
- core successful responses declare media types and schemas;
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

## Verified Evidence

The focused verification was run with:

```powershell
node --test server/openapi.test.mjs
```

The aggregate verification also passed:

```text
npm.cmd run verify
Server static checks passed
Backend: 143 discovered, 137 passed, 0 failed, 6 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build passed
```

The current document reports `63` paths, `69` operations, and `103` schemas.

## Mocked Evidence

The representative live HTTP envelope checks use the test fixture and local
Express server. Provider-dependent examples and remote-worker responses are
not treated as evidence that an external service is available.

## Blocked or Unverified Evidence

- No hosted API consumer has parsed the document in CI.
- No generated client or SDK is produced from the document.
- No complete live-provider response matrix is recorded.
- Hosted CI execution remains pending because the workspace is not connected
  to a Git host.

## Explicit Non-Claims

- OpenAPI coverage is not proof of runtime correctness.
- The document is not a generated source of truth for the TypeScript client.
- A passing schema example does not prove every response branch.
- The API is not claimed to be a public, versioned SaaS contract.
