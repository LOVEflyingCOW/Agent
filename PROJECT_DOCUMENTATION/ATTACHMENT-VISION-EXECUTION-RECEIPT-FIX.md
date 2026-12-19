# Attachment Vision and Honest Execution Receipts

This document records the investigation, design choices, implementation, bugs found, tests, and remaining limits for the uploaded-file and image reliability fix.

## Reported failure

The agent could accept an uploaded image or document but still answer as though it had not received it. In the worst case, it reported that a Snake game or other requested artifact had been created successfully without creating a durable repository proposal or changing any files.

## Confirmed root causes

1. Attachment parsing trusted the browser-declared MIME type before inspecting file bytes. A real PNG or JPEG announced as `application/octet-stream` was treated as unsupported, while an OOXML document could be mistaken for a generic ZIP archive.
2. Live and specialist message builders independently guessed whether an attachment was an image from its label. A valid raster data URL with a generic label was not normalized into a real vision content part.
3. Provider configuration stored `supportsVision` once. Switching the effective model through state selection or a team/DAG role override could therefore leave vision capability stale.
4. Chat workflows created conversations, acquired admission slots, persisted messages, opened SSE streams, and started planners before a downstream model incompatibility was discovered.
5. Demo and fallback behavior could mention fabricated artifacts even though no inference or repository tool had run.
6. Repository proposal execution emitted an artifact event before its completed trace was durable.
7. No server-derived execution receipt distinguished an answer from a durable proposal, so the UI and model text could imply a file was created.
8. Attachment-only prompts failed validation and were also excluded from history and memory reconstruction.
9. The composer disabled sending when the text box was empty, even when an attachment was present.

## Design choice

The implementation treats uploaded content as input data with server-observed properties, not client claims. A shared attachment classifier detects type from bytes, recognizes raster images, OOXML, generic ZIP, PDFs, and text formats, and emits normalized image data URLs. Message builders and provider selection use the same classification and capability logic.

Vision compatibility is checked before any request-side effect. Explicit unsupported-model requests receive an exact `415` response and create no conversation, admission record, message, SSE stream, planner run, or workflow.

Execution outcomes are derived only from persisted run traces. The server builds the receipt and correction text; the model cannot declare success by writing prose. Repository artifact events are emitted only after both the proposal and completed tool trace are durable.

Alternatives considered:

- Relying on model instructions alone: rejected because it cannot stop fabricated success claims or stale capability checks.
- Trusting browser MIME types and filenames: rejected because browser detection varies and uploaded bytes are authoritative.
- Emitting a rendered artifact directly from the model response: rejected because a human-reviewed durable proposal is the actual transaction boundary.
- Adding client-only warnings: rejected because API, workflow, and resumed sessions also need authoritative receipts.

## Implementation log

### 1. Byte-first attachment parsing

`server/attachment-parser.mjs` now classifies files from their bytes before
trusting a browser-declared MIME type or extension. It:

- detects PNG, JPEG, GIF, and WebP raster signatures;
- distinguishes OOXML documents from generic ZIP archives by inspecting archive
  entries;
- detects PDFs and text formats;
- rejects a claimed or named image whose bytes are not a supported raster;
- records the declared MIME type only as metadata and exposes a mismatch when
  byte inspection disagrees;
- returns a normalized raster data URL only for an attachment that is actually
  safe to pass to a vision model.

The parser emits bounded `parsedText` and structured `parse` metadata. It does
not infer success from a filename, and every status is based on what the server
observed.

### 2. Shared limits and honest error codes

The HTTP schema and parser now agree on the same boundaries:

| Boundary | Limit |
| --- | ---: |
| Attachments per chat request | 12 |
| Encoded base64 characters per data URL | 8,000,000 |
| Decoded bytes per attachment | 4 MiB |
| Decoded bytes across all attachments | 8 MiB |
| Extracted text per attachment | 120,000 characters |
| Extracted text across all attachments | 240,000 characters |
| Archive entries | 300 |
| Expanded archive bytes | 16 MiB |
| PDF pages | 80 |

Attachment overflow returns HTTP `413` with the stable error code
`payload_too_large`. Malformed attachment input returns HTTP `400` with
`invalid_attachment` or the request-validation code. The OpenAPI contract
documents both the request fields and server-derived parse metadata.

### 3. Effective-model vision preflight

Provider capability is resolved from the effective workspace provider and model,
including team and DAG role overrides, rather than from one cached
provider-level flag. If a request contains at least one verified raster and the
effective model does not support vision, the route returns HTTP `415` with
`vision_model_required`.

This check occurs before conversation creation, streaming admission, message
persistence, SSE preparation, planner execution, or workflow creation. A rejected
request therefore leaves no request-side execution records.

### 4. Consistent prompt and message construction

`server/runtime/messages.mjs` and the planner now use the normalized attachment
objects:

- verified rasters become provider image content parts;
- extracted text becomes bounded, explicitly delimited attachment context;
- unreadable files are named as unreadable instead of being silently treated as
  understood;
- images restored without raw bytes are marked unavailable and cannot be claimed
  as inspected;
- attachment-only requests work because message validation accepts at least one
  text or attachment input.

The browser uses the same verification rule for previews. A MIME label is not
enough; a spoofed image does not render as an image and is rejected by the
server boundary.

### 5. Durable, server-derived execution receipts

`server/execution-receipt.mjs` derives a receipt only from persisted agent-run
traces. A proposal appears only when a trace:

- has status `completed`;
- names the `repository_propose` tool; and
- contains a nonempty proposal ID and path.

The receipt has one of two meanings:

- `answer_only`: no durable repository action was recorded;
- `proposal_ready`: one or more reviewable repository proposals are durable.

Both receipt states report `filesChanged: 0`. A proposal is not an applied file
change and still requires explicit human approval.

The `repository_propose` handler records the completed trace before emitting the
SSE `artifact` event. The final `done` event contains
`executionReceipt`. This makes the receipt authoritative even if model prose
claims that a file was created.

### 6. Frontend enforcement

The frontend parses and validates the receipt at runtime. Artifact cards are
created only from a valid `proposal_ready` receipt, and proposal IDs and paths
must agree. An `answer_only` result suppresses artifact presentation and shows
an explicit no-files-changed outcome.

The composer now permits attachment-only sending, validates the same count and
size boundaries as the server, distinguishes a verified raster from a spoofed
one, and displays resumed-image metadata as unavailable rather than as readable
content.

### 7. API and test coverage

HTTP tests cover:

- successful team and DAG responses with `answer_only` receipts;
- team and DAG `repository_propose` calls with durable `proposal_ready` receipts;
- the ordering of the artifact event after the completed trace;
- proposal retrieval and the fact that the proposed file does not yet exist;
- attachment-only vision requests;
- spoofed images;
- 413, 415, and malformed-input failures;
- DAG request validation, event replay, resume, and cancellation.

Frontend tests cover structured API errors, fragmented and multibyte SSE,
unterminated final events, `[DONE]`, reader cancellation, receipt validation,
artifact suppression, proposal cards, attachment-only send, verified previews,
spoofed previews, and unavailable resumed images.

## Verification

The final verification run on 2026-12-19 passed:

| Check | Result |
| --- | --- |
| OpenAPI tests | 7 passed |
| Focused team/DAG HTTP tests | 9 passed |
| Focused parser and boundary tests | 9 passed |
| Frontend tests | 49 passed across 7 files |
| Full backend suite | 209 tests: 200 passed, 9 skipped, 0 failed |
| Server and frontend TypeScript | Passed |
| ESLint | Passed |
| Production build | Passed |
| Markdown link audit | 383 links across 60 files passed |
| Browser E2E | Passed |

The 9 backend skips are environment-dependent PostgreSQL, real container
runtime, and configured container-image checks. They are skipped by design when
their external runtime is not present; they are not counted as passes.

The browser E2E exercised the production browser flow with four process-isolated
specialists. It verified a successful DAG with four tasks and ten ordered
events, persisted executions and process IDs, resumed a failed synthesizer with
attempt count 2, cancelled an active workflow, and observed zero active provider
requests after cancellation.

Commands used:

```powershell
node --test server\openapi.test.mjs
npm.cmd run typecheck
npm.cmd run lint
npm.cmd run build
npm.cmd run test:backend
npm.cmd run test:web
npm.cmd run audit:docs
npm.cmd run test:e2e
```

## Bugs encountered

- Browser MIME labels did not match file bytes, causing valid images to be
  rejected and OOXML files to be mistaken for generic ZIPs.
- Live and specialist prompts used separate, weaker image heuristics.
- A cached `supportsVision` value became stale after selecting another effective
  model.
- Compatibility failures happened after conversations, admission slots, messages,
  and planners had already begun.
- The model could produce convincing prose about a file that never existed, and
  no server receipt contradicted it.
- An artifact event could arrive before its proposal trace was durable.
- Attachment-only validation and the browser send button both treated empty text
  as an empty request.
- Persisted image previews created a misleading expectation that old image bytes
  remained available.
- The first full backend gate found that an overflow used HTTP `413` but returned
  the code `invalid_attachment`; the boundary now returns `payload_too_large`.
- An HTTP test originally expected `toolCallCount` in a task snapshot, where that
  field is not part of the contract; the assertion was changed to the task status
  and output that the endpoint actually exposes.
- An SSE test initially split a multibyte UTF-8 character at an invalid byte
  boundary; the test now fragments the final character across valid chunks.

## Remaining limits

- Vision requires a configured live provider and an effective model whose
  capability metadata declares vision support. Demo mode and text-only models
  cannot inspect raster images.
- Supported vision formats are PNG, JPEG, GIF, and WebP. SVG remains a document;
  OCR, audio, video, and arbitrary binary vision are not implemented.
- Text extraction support is bounded. Encrypted, malformed, adversarial, or
  unsupported documents can fail or be marked unreadable.
- Raw attachment bytes and data URLs are not persisted in conversation history.
  Text and safe metadata survive; an image from an earlier turn is marked
  unavailable instead of pretending it can be re-read.
- Parsing is not malware scanning, content disarm, a data-loss-prevention system,
  or a security certification. These limits should be handled by deployment
  controls and, where required, a separately audited file-processing service.
- The skipped PostgreSQL and container checks require their external runtimes.
  Passing this repository suite is not a claim that those environments have been
  certified.
