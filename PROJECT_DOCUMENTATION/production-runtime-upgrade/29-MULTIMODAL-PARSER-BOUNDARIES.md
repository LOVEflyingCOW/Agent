# Multimodal and Parser Boundaries

## Status

Completed on 2026-12-10 as production-hardening backlog item 20.

The product has bounded attachment handling and conditional image submission.
It does not provide universal multimodal understanding or arbitrary document
parsing.

## Implementation

The composer is implemented in
[src/components/Composer.tsx](../../src/components/Composer.tsx), with browser
conversion in [src/lib.ts](../../src/lib.ts) and request validation in
[server/validation.mjs](../../server/validation.mjs).

Current boundaries are:

- composer maximum: six files;
- maximum size: four MiB per file;
- server maximum: twelve attachment records per chat request;
- images are submitted to the model only when vision support is configured;
- image data URLs must be valid `data:image/` values;
- non-image attachment names are added to the prompt, but their contents are
  not parsed;
- PDFs can be previewed but are not OCRed or extracted;
- the chat request limit is 120,000 characters;
- text knowledge ingestion accepts supported text files up to one MiB;
- knowledge chunk target is 900 characters with 120 characters of overlap.

The runtime tells the model when images are omitted because the provider does
not declare vision support.

## Accepted Limits

- No audio or video understanding exists.
- No general PDF text extraction, table extraction, OCR, or layout analysis
  exists.
- No spreadsheet, presentation, archive, or binary document parser exists.
- Attachment limits are not a content-security scanner; a file can be within
  size limits and still be malformed or malicious.
- Vision support is a provider capability declaration, not a quality
  guarantee for every image.
- The local verified model is text-only, so images are normally named and
  omitted rather than interpreted.
- File type handling is limited to what the existing upload and knowledge path
  supports; there is no universal MIME registry.

## Alternatives Considered

| Alternative | Benefit | Cost or risk | Decision |
| --- | --- | --- | --- |
| Switch to a vision model for every request | Simpler model routing | Higher cost, latency, and provider coupling; text workflows do not need it | Rejected |
| Parse every uploaded file locally | Broad document support | Requires trusted parsers, sandboxing, size limits, and per-format failure handling | Deferred |
| Send non-image files as opaque text | No parser dependency | Model cannot reliably interpret binary content and may hallucinate | Rejected |
| Conditionally send images and name other attachments | Honest behavior with the current provider boundary | Limited document understanding | Chosen |

## Defects Learned

- A visible attachment is not automatically a model-readable attachment.
- A data URL must be validated as an image before it is placed in a provider
  content part.
- Client-side limits must be repeated or strengthened at the server boundary.
- Prompt wording must disclose omitted images; otherwise users may assume the
  model inspected them.
- PDF preview support must not be described as OCR.

## Verified Evidence

Validation and API coverage includes attachment shape, image narrowing,
provider omission, and request limits. The aggregate verification passed:

```text
npm.cmd run verify
Server static checks passed
Backend: 143 discovered, 137 passed, 0 failed, 6 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build passed
```

The local verified configuration is text-only, so no live vision-model
interpretation is claimed.

## Mocked Evidence

Provider image content and omission behavior are exercised with normalized
request data and test fixtures. No live multimodal provider was called as part
of the recorded verification.

## Blocked or Unverified Evidence

- No real remote vision model was used.
- No OCR, PDF extraction, audio transcription, or video understanding was
  tested because those capabilities are not implemented.
- No large-file, malformed-file, or malicious-parser test suite exists for
  arbitrary formats.
- No cross-provider MIME compatibility matrix is recorded.

## Explicit Non-Claims

- This is not universal multimodal support.
- This is not an OCR or document-intelligence product.
- Sending an image does not guarantee vision quality or provider availability.
- A named non-image attachment is not evidence that its contents were read.
