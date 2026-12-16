import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import {
  ATTACHMENT_LIMITS,
  parseAttachments,
} from "./attachment-parser.mjs";

test("parses text, reports images, and marks unsupported formats honestly", async () => {
  const parsed = await parseAttachments([
    textAttachment("notes.md", "# Heading\n\nUseful context."),
    {
      id: "image-1",
      name: "diagram.png",
      type: "image/png",
      dataUrl: dataUrl("image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    },
    {
      id: "binary-1",
      name: "payload.bin",
      type: "application/octet-stream",
      dataUrl: dataUrl(
        "application/octet-stream",
        Buffer.from([0x00, 0x01, 0x02]),
      ),
    },
  ]);

  assert.match(parsed.text, /Useful context/);
  assert.match(parsed.text, /deferred-to-vision/);
  assert.match(parsed.text, /Status: unsupported/);
  assert.equal(parsed.metadata[0].status, "parsed");
  assert.equal(parsed.metadata[1].kind, "image");
  assert.equal(parsed.metadata[2].omitted, true);
});

test("rejects malformed data URLs, oversize files, attachment count, and aggregate bytes", async () => {
  await assert.rejects(
    () =>
      parseAttachments([
        {
          name: "bad.txt",
          type: "text/plain",
          dataUrl: "data:text/plain;base64,not valid base64!",
        },
      ]),
    (error) => error.status === 400 && /base64 payload is malformed/.test(error.message),
  );

  await assert.rejects(
    () =>
      parseAttachments([
        {
          name: "large.png",
          type: "image/png",
          content: "a".repeat(ATTACHMENT_LIMITS.maxBytesPerAttachment + 1),
        },
      ]),
    (error) => error.status === 413 && /per-file limit/.test(error.message),
  );

  await assert.rejects(
    () =>
      parseAttachments(
        Array.from({ length: ATTACHMENT_LIMITS.maxAttachments + 1 }, (_, index) =>
          textAttachment(`file-${index}.txt`, "x"),
        ),
      ),
    (error) => error.status === 413 && /At most 12 attachments/.test(error.message),
  );

  await assert.rejects(
    () =>
      parseAttachments([
        {
          name: "one.png",
          type: "image/png",
          content: "a".repeat(ATTACHMENT_LIMITS.maxBytesPerAttachment),
        },
        {
          name: "two.png",
          type: "image/png",
          content: "b".repeat(ATTACHMENT_LIMITS.maxBytesPerAttachment),
        },
        {
          name: "extra.png",
          type: "image/png",
          content: "c",
        },
      ]),
    (error) => error.status === 413 && /aggregate limit/.test(error.message),
  );
});

test("rejects archive traversal, drive paths, and duplicate normalized names", async () => {
  const traversal = await archiveAttachment({
    "../escape.txt": "escape",
  });
  const traversalResult = await parseAttachments([traversal]);
  assert.equal(traversalResult.metadata[0].status, "rejected");
  assert.match(traversalResult.metadata[0].reason, /unsafe/);

  const drive = await archiveAttachment({
    "C:/windows.txt": "absolute",
  });
  const driveResult = await parseAttachments([drive]);
  assert.equal(driveResult.metadata[0].status, "rejected");
  assert.match(driveResult.metadata[0].reason, /unsafe/);

  const duplicate = await archiveAttachment({
    "folder\\same.txt": "one",
    "folder/same.txt": "two",
  });
  const duplicateResult = await parseAttachments([duplicate]);
  assert.equal(duplicateResult.metadata[0].status, "rejected");
  assert.match(duplicateResult.metadata[0].reason, /duplicate normalized/);
});

test("bounds archive entry count and expansion, and tolerates unreadable PDFs", async () => {
  const entries = {};
  for (let index = 0; index < ATTACHMENT_LIMITS.maxArchiveEntries + 1; index += 1) {
    entries[`file-${index}.txt`] = "x";
  }
  const tooManyEntries = await archiveAttachment(entries);
  const countResult = await parseAttachments([tooManyEntries]);
  assert.equal(countResult.metadata[0].status, "rejected");
  assert.match(countResult.metadata[0].reason, /entry count/);

  const expansion = await archiveAttachment({
    "word/document.xml": "x".repeat(
      ATTACHMENT_LIMITS.maxArchiveExpandedBytes + 1,
    ),
  }, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "bomb.docx");
  const expansionResult = await parseAttachments([expansion]);
  assert.equal(expansionResult.metadata[0].status, "unreadable");
  assert.match(expansionResult.metadata[0].reason, /expansion exceeds/);

  const pdfResult = await parseAttachments([
    {
      name: "broken.pdf",
      type: "application/pdf",
      content: "not a pdf",
    },
  ]);
  assert.equal(pdfResult.metadata[0].status, "unreadable");
});

test("truncates text at the per-file and aggregate extraction boundaries", async () => {
  const perFile = await parseAttachments([
    textAttachment(
      "long.txt",
      "x".repeat(ATTACHMENT_LIMITS.maxTextCharactersPerAttachment + 50),
    ),
  ]);
  assert.equal(perFile.metadata[0].truncated, true);
  assert.equal(
    perFile.attachments[0].parsedText.length,
    ATTACHMENT_LIMITS.maxTextCharactersPerAttachment,
  );

  const first = "a".repeat(ATTACHMENT_LIMITS.maxTextCharactersPerAttachment);
  const aggregate = await parseAttachments([
    textAttachment("first.txt", first),
    textAttachment("second.txt", first),
    textAttachment("third.txt", first),
  ]);
  assert.equal(aggregate.metadata[2].truncated, true);
  assert.equal(aggregate.metadata[2].truncationReason, "aggregate_text_limit");
  assert.equal(aggregate.attachments[2].parsedText.length, 0);
});

function textAttachment(name, content) {
  return {
    id: name,
    name,
    type: "text/plain",
    dataUrl: dataUrl("text/plain", Buffer.from(content, "utf8")),
  };
}

async function archiveAttachment(files, type = "application/zip", name = "archive.zip") {
  const zip = new JSZip();
  for (const [relative, content] of Object.entries(files)) {
    zip.file(relative, content);
  }
  const bytes = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 1 },
  });
  return {
    id: name,
    name,
    type,
    dataUrl: dataUrl(type, bytes),
  };
}

function dataUrl(type, bytes) {
  return `data:${type};base64,${bytes.toString("base64")}`;
}
