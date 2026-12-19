import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import {
  ATTACHMENT_LIMITS,
  attachmentsFromPersistedMetadata,
  isRasterAttachment,
  parseAttachments,
  persistedAttachmentMetadata,
} from "./attachment-parser.mjs";

test("parses text from its bytes, identifies real rasters, and rejects spoofed images", async () => {
  const parsed = await parseAttachments([
    textAttachment("notes.md", "# Heading\n\nUseful context."),
    {
      id: "image-1",
      name: "diagram.png",
      type: "application/octet-stream",
      dataUrl: dataUrl("application/octet-stream", minimalPng()),
    },
    {
      id: "fake-image",
      name: "pretend.png",
      type: "image/png",
      dataUrl: dataUrl("image/png", Buffer.from("plain text, not a PNG")),
    },
    {
      id: "svg",
      name: "diagram.svg",
      type: "image/svg+xml",
      dataUrl: dataUrl(
        "image/svg+xml",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><title>Map</title></svg>'),
      ),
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
  assert.match(parsed.text, /ready-for-vision/);
  assert.match(parsed.text, /do not contain a supported raster image signature/);
  assert.match(parsed.text, /<title>Map<\/title>/);
  assert.match(parsed.text, /Status: unsupported/);
  assert.equal(parsed.metadata[0].status, "parsed");
  assert.equal(parsed.metadata[1].kind, "image");
  assert.equal(parsed.metadata[1].detectedType, "image/png");
  assert.equal(parsed.metadata[2].status, "rejected");
  assert.equal(parsed.metadata[3].kind, "document");
  assert.equal(isRasterAttachment(parsed.attachments[1]), true);
  assert.equal(isRasterAttachment(parsed.attachments[2]), false);
  assert.equal(isRasterAttachment(parsed.attachments[3]), false);
  assert.equal(parsed.metadata[4].omitted, true);
});

test("detects PNG, JPEG, GIF, and WebP raster formats from bytes rather than labels", async () => {
  const formats = [
    ["photo.txt", minimalPng(), "image/png"],
    ["photo.bin", Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
    ["photo.dat", Buffer.from("GIF89a", "ascii"), "image/gif"],
    [
      "photo.unknown",
      Buffer.concat([
        Buffer.from("RIFF", "ascii"),
        Buffer.from([0x04, 0, 0, 0]),
        Buffer.from("WEBP", "ascii"),
      ]),
      "image/webp",
    ],
  ];
  for (const [name, bytes, expectedType] of formats) {
    const parsed = await parseAttachments([
      {
        id: name,
        name,
        type: "text/plain",
        dataUrl: dataUrl("text/plain", bytes),
      },
    ]);
    assert.equal(parsed.metadata[0].detectedType, expectedType);
    assert.equal(parsed.metadata[0].status, "ready-for-vision");
    assert.equal(isRasterAttachment(parsed.attachments[0]), true);
    assert.match(parsed.attachments[0].dataUrl, new RegExp(`^data:${expectedType};base64,`));
    assert.equal(parsed.metadata[0].declaredTypeMismatch, "text/plain");
  }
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

  const headerOnlyPdf = await parseAttachments([
    {
      name: "malformed.pdf",
      type: "text/plain",
      dataUrl: dataUrl("text/plain", Buffer.from("%PDF-1.7\nbroken")),
    },
  ]);
  assert.equal(headerOnlyPdf.metadata[0].detectedType, "application/pdf");
  assert.equal(headerOnlyPdf.metadata[0].status, "unreadable");
});

test("detects OOXML documents from ZIP entries even when the label is generic", async () => {
  const attachment = await archiveAttachment(
    {
      "word/document.xml":
        "<w:document><w:body><w:p><w:r><w:t>Requirements from the uploaded brief.</w:t></w:r></w:p></w:body></w:document>",
    },
    "application/octet-stream",
    "upload.bin",
  );
  const parsed = await parseAttachments([attachment]);
  assert.equal(
    parsed.metadata[0].detectedType,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.equal(parsed.metadata[0].kind, "document");
  assert.match(parsed.attachments[0].parsedText, /Requirements from the uploaded brief/);
});

test("persists bounded attachment metadata without retaining raw image data", async () => {
  const parsed = await parseAttachments([
    {
      id: "image-1",
      name: "diagram.png",
      type: "image/png",
      dataUrl: dataUrl("image/png", minimalPng()),
    },
    textAttachment("notes.txt", "remember this context"),
  ]);
  const persisted = persistedAttachmentMetadata(parsed.attachments);
  assert.equal(persisted[0].kind, "image");
  assert.equal(persisted[0].preview, null);
  assert.equal(JSON.stringify(persisted).includes("data:image"), false);
  assert.equal(persisted[1].preview, "remember this context");

  const restored = attachmentsFromPersistedMetadata(persisted);
  assert.equal(restored[0].parse.status, "unavailable-on-resume");
  assert.equal(restored[0].dataUrl, null);
  assert.equal(restored[1].parsedText, "remember this context");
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

function minimalPng() {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
}
