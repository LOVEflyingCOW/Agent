import path from "node:path";
import JSZip from "jszip";
import { PDFParse } from "pdf-parse";

export class AttachmentError extends Error {
  constructor(status, message, code = "invalid_attachment") {
    super(message);
    this.name = "AttachmentError";
    this.status = status;
    this.code = code;
  }
}

export const ATTACHMENT_LIMITS = Object.freeze({
  maxAttachments: 12,
  maxEncodedCharacters: 8_000_000,
  maxBytesPerAttachment: 4 * 1024 * 1024,
  maxAggregateBytes: 8 * 1024 * 1024,
  maxTextCharactersPerAttachment: 120_000,
  maxAggregateTextCharacters: 240_000,
  maxArchiveEntries: 300,
  maxArchiveExpandedBytes: 16 * 1024 * 1024,
  maxPdfPages: 80,
});

const TEXT_EXTENSIONS = new Set([
  ".c",
  ".conf",
  ".cpp",
  ".cs",
  ".css",
  ".csv",
  ".env",
  ".go",
  ".h",
  ".hpp",
  ".html",
  ".ini",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".log",
  ".md",
  ".mjs",
  ".py",
  ".rb",
  ".rs",
  ".sh",
  ".sql",
  ".svg",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
]);

const ARCHIVE_MIME_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

const RASTER_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const IMAGE_EXTENSIONS = new Set([
  ".gif",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".webp",
]);

const STRUCTURED_FILE_TYPES = new Set([
  "application/pdf",
  ...ARCHIVE_MIME_TYPES,
]);

export async function parseAttachments(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length > ATTACHMENT_LIMITS.maxAttachments) {
    throw attachmentError(
      413,
      `At most ${ATTACHMENT_LIMITS.maxAttachments} attachments are allowed.`,
    );
  }

  const parsed = [];
  let aggregateBytes = 0;
  let aggregateTextCharacters = 0;
  for (const attachment of list) {
    const result = await parseAttachment(attachment);
    aggregateBytes += result.metadata.decodedBytes || 0;
    if (aggregateBytes > ATTACHMENT_LIMITS.maxAggregateBytes) {
      throw attachmentError(
        413,
        `Decoded attachments exceed the ${ATTACHMENT_LIMITS.maxAggregateBytes} byte aggregate limit.`,
      );
    }
    const remainingText = Math.max(
      0,
      ATTACHMENT_LIMITS.maxAggregateTextCharacters - aggregateTextCharacters,
    );
    if (result.text.length > remainingText) {
      result.text = truncateText(
        result.text,
        remainingText,
        result.metadata,
        "aggregate_text_limit",
      );
    }
    aggregateTextCharacters += result.text.length;
    parsed.push({
      ...attachment,
      dataUrl: result.dataUrl || null,
      parsedText: result.text,
      parse: result.metadata,
    });
  }

  return {
    attachments: parsed,
    text: buildAttachmentContext(parsed),
    metadata: parsed.map((attachment) => ({
      id: attachment.id || null,
      name: attachment.name || null,
      type: attachment.type || null,
      ...attachment.parse,
    })),
  };
}

export function buildAttachmentContext(parsedAttachments) {
  const sections = [];
  for (const attachment of Array.isArray(parsedAttachments)
    ? parsedAttachments
    : []) {
    const name = boundedText(attachment?.name || "attachment", 240);
    const metadata = attachment?.parse || {};
    if (isRasterAttachment(attachment)) {
      sections.push(
        `File: ${name}\nKind: image (${metadata.detectedType})\nStatus: ${metadata.status || "ready-for-vision"}`,
      );
      continue;
    }
    if (attachment?.parsedText) {
      sections.push(
        [
          `File: ${name}`,
          `Detected type: ${metadata.detectedType || attachment?.type || "unknown"}`,
          `Status: ${metadata.status || "parsed"}`,
          metadata.truncated ? "The extracted text was truncated." : "",
          "Content:",
          attachment.parsedText,
        ]
          .filter(Boolean)
          .join("\n"),
      );
      continue;
    }
    sections.push(
      [
        `File: ${name}`,
        `Detected type: ${metadata.detectedType || attachment?.type || "unknown"}`,
        `Status: ${metadata.status || "unsupported"}`,
        metadata.reason || "The server could not extract text from this format.",
      ].join("\n"),
    );
  }
  return sections.join("\n\n---\n\n");
}

export function isRasterAttachment(attachment) {
  const metadata = attachment?.parse || attachment || {};
  return (
    metadata.kind === "image" &&
    typeof metadata.detectedType === "string" &&
    metadata.detectedType.startsWith("image/") &&
    metadata.detectedType !== "image/svg+xml" &&
    metadata.status === "ready-for-vision" &&
    typeof attachment?.dataUrl === "string" &&
    /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(attachment.dataUrl)
  );
}

export function rasterImageDataUrl(attachment) {
  return isRasterAttachment(attachment) ? attachment.dataUrl : null;
}

export function attachmentMetadataSummary(attachment) {
  const metadata = attachment?.parse || {};
  return {
    id: attachment?.id || null,
    name: boundedText(attachment?.name || "attachment", 500),
    declaredType: normalizeMime(attachment?.type) || null,
    detectedType: metadata.detectedType || attachment?.detectedType || null,
    kind: metadata.kind || attachment?.kind || "file",
    status: metadata.status || attachment?.status || "unknown",
    decodedBytes: numberOrNull(metadata.decodedBytes ?? attachment?.decodedBytes),
    truncated: Boolean(metadata.truncated ?? attachment?.truncated),
    omitted: Boolean(metadata.omitted ?? attachment?.omitted),
    reason: boundedText(
      metadata.reason || attachment?.reason || "",
      1_000,
    ) || null,
  };
}

export function persistedAttachmentMetadata(attachments) {
  return (Array.isArray(attachments) ? attachments : []).map((attachment) => {
    const summary = attachmentMetadataSummary(attachment);
    const preview = boundedText(
      attachment?.parsedText || attachment?.contentPreview || "",
      12_000,
    );
    return {
      ...summary,
      preview: preview || null,
      previewTruncated:
        Boolean(attachment?.parse?.truncated) &&
        preview.length > 0,
    };
  });
}

export function attachmentsFromPersistedMetadata(metadata) {
  return (Array.isArray(metadata) ? metadata : [])
    .slice(0, ATTACHMENT_LIMITS.maxAttachments)
    .map((item) => {
      const kind = item?.kind || "file";
      const isImage = kind === "image";
      return {
        id: typeof item?.id === "string" ? item.id : null,
        name: boundedText(item?.name || "attachment", 500),
        type:
          normalizeMime(item?.declaredType) ||
          normalizeMime(item?.detectedType) ||
          "application/octet-stream",
        parsedText: isImage ? "" : boundedText(item?.preview || "", 12_000),
        dataUrl: null,
        parse: {
          kind,
          detectedType:
            normalizeMime(item?.detectedType) || "application/octet-stream",
          status: isImage ? "unavailable-on-resume" : item?.status || "unknown",
          decodedBytes: numberOrNull(item?.decodedBytes),
          truncated: Boolean(item?.truncated || item?.previewTruncated),
          omitted: true,
          reason: isImage
            ? "Raw image bytes were not persisted; this resumed run cannot inspect the image."
            : item?.reason || undefined,
        },
      };
    });
}

export function attachmentLabel(attachment) {
  const metadata = attachment?.parse || {};
  const name = boundedText(attachment?.name || "attachment", 200);
  const kind = metadata.kind || attachment?.kind || "file";
  const detectedType =
    normalizeMime(metadata.detectedType) ||
    normalizeMime(attachment?.detectedType) ||
    normalizeMime(attachment?.declaredType) ||
    normalizeMime(attachment?.type) ||
    "unknown type";
  const status =
    metadata.status || attachment?.status || attachment?.parseStatus || "unknown";
  const reason = boundedText(
    metadata.reason || attachment?.reason || "",
    240,
  );
  return `${name} (${kind}, ${detectedType}, status: ${status}${reason ? ` - ${reason}` : ""})`;
}

export function messageTextWithAttachments(message, maximum = 16_000) {
  const content =
    typeof message?.content === "string" ? message.content.trim() : "";
  const attachments = Array.isArray(message?.attachments)
    ? message.attachments
    : [];
  if (!attachments.length) {
    return content.length > maximum
      ? `${content.slice(0, Math.max(0, maximum - 3))}...`
      : content;
  }
  const labels = attachments.map((attachment) => attachmentLabel(attachment));
  const previews = attachments
    .map((attachment) => {
      const preview =
        typeof attachment?.preview === "string"
          ? attachment.preview.trim()
          : "";
      if (!preview) return "";
      return `[Excerpt from ${boundedText(attachment?.name || "attachment", 200)}]\n${preview}`;
    })
    .filter(Boolean);
  const combined = [
    content,
    `Attachments: ${labels.join("; ")}`,
    ...previews,
  ]
    .filter(Boolean)
    .join("\n\n");
  return combined.length > maximum
    ? `${combined.slice(0, Math.max(0, maximum - 3))}...`
    : combined;
}

async function parseAttachment(attachment) {
  const name = boundedText(attachment?.name || "attachment", 500);
  const declaredType = normalizeMime(attachment?.type);
  const extension = path.extname(name).toLowerCase();
  const source = await attachmentBytes(attachment);
  const metadata = {
    kind: "file",
    detectedType:
      declaredType ||
      mimeFromExtension(extension) ||
      source.mime ||
      "application/octet-stream",
    status: "parsed",
    decodedBytes: source.bytes.length,
    omitted: false,
    truncated: false,
  };

  if (source.bytes.length > ATTACHMENT_LIMITS.maxBytesPerAttachment) {
    throw attachmentError(
      413,
      `${name} exceeds the ${ATTACHMENT_LIMITS.maxBytesPerAttachment} byte per-file limit.`,
    );
  }

  if (!source.available) {
    return {
      text: "",
      metadata: {
        ...metadata,
        detectedType:
          declaredType ||
          mimeFromExtension(extension) ||
          "application/octet-stream",
        status: "unavailable",
        omitted: true,
        reason:
          "The attachment contains only a source reference and no inline content.",
      },
    };
  }

  const rasterType = detectRasterType(source.bytes);
  if (rasterType) {
    metadata.detectedType = rasterType;
    metadata.kind = "image";
    metadata.status = "ready-for-vision";
    if (declaredType && declaredType !== rasterType) {
      metadata.declaredTypeMismatch = declaredType;
    }
    return {
      text: "",
      dataUrl: `data:${rasterType};base64,${source.bytes.toString("base64")}`,
      metadata: {
        ...metadata,
      },
    };
  }

  const declaredOrNamedImage =
    declaredType.startsWith("image/") ||
    IMAGE_EXTENSIONS.has(extension);
  const actualTextType = detectTextType(
    source.bytes,
    declaredType,
    extension,
  );
  if (declaredOrNamedImage && actualTextType !== "image/svg+xml") {
    return {
      text: "",
      metadata: {
        ...metadata,
        kind: "file",
        detectedType: actualTextType || "application/octet-stream",
        status: "rejected",
        omitted: true,
        reason:
          "The attachment is declared or named as an image, but its bytes do not contain a supported raster image signature.",
      },
    };
  }

  if (isPdfBytes(source.bytes)) {
    metadata.detectedType = "application/pdf";
    metadata.kind = "document";
    return parsePdf(source.bytes, metadata);
  }

  if (isZipBytes(source.bytes)) {
    const archive = await openArchive(source.bytes, metadata);
    if (archive.error) return archive.error;
    const names = Object.keys(archive.zip.files);
    if (names.includes("word/document.xml")) {
      metadata.detectedType =
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      metadata.kind = "document";
      return parseDocx(source.bytes, metadata, archive);
    }
    if (
      names.includes("xl/workbook.xml") ||
      names.some((entry) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(entry))
    ) {
      metadata.detectedType =
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      metadata.kind = "document";
      return parseXlsx(source.bytes, metadata, archive);
    }
    if (
      names.includes("ppt/presentation.xml") ||
      names.some((entry) => /^ppt\/slides\/slide\d+\.xml$/i.test(entry))
    ) {
      metadata.detectedType =
        "application/vnd.openxmlformats-officedocument.presentationml.presentation";
      metadata.kind = "document";
      return parsePptx(source.bytes, metadata, archive);
    }
    metadata.detectedType = "application/zip";
    metadata.kind = "archive";
    return parseZip(source.bytes, metadata, archive);
  }

  if (
    STRUCTURED_FILE_TYPES.has(declaredType) ||
    STRUCTURED_FILE_TYPES.has(mimeFromExtension(extension) || "")
  ) {
    return {
      text: "",
      metadata: {
        ...metadata,
        status: "unreadable",
        omitted: true,
        reason: `The attachment bytes do not match the declared ${metadata.detectedType} format.`,
      },
    };
  }

  const textType = actualTextType;
  if (textType) {
    metadata.detectedType = textType;
    metadata.kind = textType === "image/svg+xml" ? "document" : "text";
    if (declaredType && declaredType !== textType) {
      metadata.declaredTypeMismatch = declaredType;
    }
    return parseText(source.bytes, textType, extension, metadata);
  }

  return {
    text: "",
    metadata: {
      ...metadata,
      status: "unsupported",
      omitted: true,
      reason: `Text extraction is not implemented for ${metadata.detectedType}.`,
    },
  };
}

async function attachmentBytes(attachment) {
  if (typeof attachment?.dataUrl === "string" && attachment.dataUrl.trim()) {
    const decoded = decodeDataUrl(attachment.dataUrl);
    return { ...decoded, available: true };
  }
  if (typeof attachment?.content === "string") {
    return {
      bytes: Buffer.from(attachment.content, "utf8"),
      mime: null,
      available: true,
    };
  }
  return {
    bytes: Buffer.alloc(0),
    mime: null,
    available: false,
  };
}

function decodeDataUrl(dataUrl) {
  const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(
    dataUrl.trim(),
  );
  if (!match) {
    throw attachmentError(400, "The attachment data URL is malformed.");
  }
  const encoded = match[2].replace(/\s+/g, "");
  if (encoded.length > ATTACHMENT_LIMITS.maxEncodedCharacters) {
    throw attachmentError(413, "The attachment data URL is too large.");
  }
  if (encoded.length === 0 || encoded.length % 4 === 1) {
    throw attachmentError(400, "The attachment base64 payload is malformed.");
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw attachmentError(400, "The attachment base64 payload is malformed.");
  }
  const firstPadding = encoded.indexOf("=");
  if (firstPadding !== -1 && firstPadding < encoded.length - 2) {
    throw attachmentError(400, "The attachment base64 payload is malformed.");
  }
  const bytes = Buffer.from(encoded, "base64");
  const canonical = bytes.toString("base64").replace(/=+$/, "");
  if (canonical !== encoded.replace(/=+$/, "")) {
    throw attachmentError(400, "The attachment base64 payload is malformed.");
  }
  return { bytes, mime: normalizeMime(match[1]) };
}

async function parsePdf(bytes, metadata) {
  const parser = new PDFParse({ data: bytes });
  try {
    const info = await parser.getInfo();
    if (info.total > ATTACHMENT_LIMITS.maxPdfPages) {
      return {
        text: "",
        metadata: {
          ...metadata,
          status: "rejected",
          omitted: true,
          pageCount: info.total,
          reason: `PDF page count ${info.total} exceeds the ${ATTACHMENT_LIMITS.maxPdfPages} page limit.`,
        },
      };
    }
    const result = await parser.getText();
    return {
      text: truncateText(result.text, ATTACHMENT_LIMITS.maxTextCharactersPerAttachment, metadata),
      metadata: {
        ...metadata,
        pageCount: info.total,
        extractedPages: result.pages.length,
      },
    };
  } catch (error) {
    return {
      text: "",
      metadata: {
        ...metadata,
        status: "unreadable",
        omitted: true,
        reason: errorMessage(error),
      },
    };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

/**
 * @param {Buffer} bytes
 * @param {Record<string, unknown>} metadata
 * @param {Awaited<ReturnType<typeof openArchive>>} [openedArchive]
 */
async function parseDocx(bytes, metadata, openedArchive) {
  const archive = openedArchive || (await openArchive(bytes, metadata));
  if (archive.error) return archive.error;
  const documentXml = await readArchiveEntry(
    archive,
    "word/document.xml",
  );
  if (documentXml.error) {
    return emptyArchiveResult(metadata, documentXml.error);
  }
  const text = xmlToText(documentXml.text);
  return {
    text: truncateText(text, ATTACHMENT_LIMITS.maxTextCharactersPerAttachment, metadata),
    metadata: {
      ...metadata,
      archiveEntries: archive.entryCount,
    },
  };
}

/**
 * @param {Buffer} bytes
 * @param {Record<string, unknown>} metadata
 * @param {Awaited<ReturnType<typeof openArchive>>} [openedArchive]
 */
async function parseXlsx(bytes, metadata, openedArchive) {
  const archive = openedArchive || (await openArchive(bytes, metadata));
  if (archive.error) return archive.error;
  const sharedStrings = await readArchiveEntry(
    archive,
    "xl/sharedStrings.xml",
    true,
  );
  const strings = sharedStrings.error
    ? []
    : [...(sharedStrings.text || "").matchAll(/<si[^>]*>([\s\S]*?)<\/si>/gi)].map(
        (match) => xmlToText(match[1]),
      );
  const sheets = Object.keys(archive.zip.files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort()
    .slice(0, 20);
  const output = [];
  for (const sheet of sheets) {
    const entry = await readArchiveEntry(archive, sheet);
    if (entry.error) continue;
    const rows = [...(entry.text || "").matchAll(/<row[^>]*>([\s\S]*?)<\/row>/gi)].map(
      (row) =>
        [...row[1].matchAll(/<c\b[^>]*?(?:t="([^"]+)")?[^>]*>([\s\S]*?)<\/c>/gi)]
          .map((cell) => {
            const type = cell[1];
            const value = /<v>([\s\S]*?)<\/v>/i.exec(cell[2])?.[1] || "";
            if (type === "s") return strings[Number(value)] || "";
            return xmlDecode(value);
          })
          .join("\t"),
    );
    output.push(`${sheet}\n${rows.join("\n")}`);
    if (output.join("\n").length > ATTACHMENT_LIMITS.maxTextCharactersPerAttachment) {
      metadata.truncated = true;
      break;
    }
  }
  return {
    text: truncateText(output.join("\n\n"), ATTACHMENT_LIMITS.maxTextCharactersPerAttachment, metadata),
    metadata: {
      ...metadata,
      archiveEntries: archive.entryCount,
      sheets: sheets.length,
    },
  };
}

/**
 * @param {Buffer} bytes
 * @param {Record<string, unknown>} metadata
 * @param {Awaited<ReturnType<typeof openArchive>>} [openedArchive]
 */
async function parsePptx(bytes, metadata, openedArchive) {
  const archive = openedArchive || (await openArchive(bytes, metadata));
  if (archive.error) return archive.error;
  const slides = Object.keys(archive.zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((left, right) => slideNumber(left) - slideNumber(right))
    .slice(0, 60);
  const output = [];
  for (const slide of slides) {
    const entry = await readArchiveEntry(archive, slide);
    if (!entry.error) output.push(`${slide}\n${xmlToText(entry.text)}`);
  }
  return {
    text: truncateText(output.join("\n\n"), ATTACHMENT_LIMITS.maxTextCharactersPerAttachment, metadata),
    metadata: {
      ...metadata,
      archiveEntries: archive.entryCount,
      slides: slides.length,
    },
  };
}

/**
 * @param {Buffer} bytes
 * @param {Record<string, unknown>} metadata
 * @param {Awaited<ReturnType<typeof openArchive>>} [openedArchive]
 */
async function parseZip(bytes, metadata, openedArchive) {
  const archive = openedArchive || (await openArchive(bytes, metadata));
  if (archive.error) return archive.error;
  const files = Object.keys(archive.zip.files)
    .filter((name) => !archive.zip.files[name].dir)
    .sort();
  const lines = [`Archive entries: ${files.length}`];
  for (const name of files.slice(0, 120)) {
    const extension = path.extname(name).toLowerCase();
    if (!TEXT_EXTENSIONS.has(extension)) {
      lines.push(`${name} [binary or unsupported entry]`);
      continue;
    }
    const entry = await readArchiveEntry(archive, name);
    if (entry.error) {
      lines.push(`${name} [${entry.error}]`);
      continue;
    }
    lines.push(`--- ${name} ---\n${xmlToText(entry.text)}`);
    if (lines.join("\n").length > ATTACHMENT_LIMITS.maxTextCharactersPerAttachment) {
      metadata.truncated = true;
      break;
    }
  }
  return {
    text: truncateText(lines.join("\n"), ATTACHMENT_LIMITS.maxTextCharactersPerAttachment, metadata),
    metadata: {
      ...metadata,
      archiveEntries: archive.entryCount,
    },
  };
}

async function openArchive(bytes, sourceMetadata = {}) {
  try {
    const zip = await JSZip.loadAsync(bytes, {
      checkCRC32: true,
      createFolders: false,
    });
    const entries = Object.values(zip.files);
    if (entries.length > ATTACHMENT_LIMITS.maxArchiveEntries) {
      return {
        error: archiveResult(
          sourceMetadata,
          `Archive entry count ${entries.length} exceeds the ${ATTACHMENT_LIMITS.maxArchiveEntries} entry limit.`,
        ),
      };
    }
    const normalizedNames = new Set();
    for (const entry of entries) {
      const unsafeName = String(entry.unsafeOriginalName || entry.name || "");
      if (!isSafeArchiveName(unsafeName)) {
        return {
          error: archiveResult(
            sourceMetadata,
            "Archive contains an unsafe, absolute, or path-traversal entry.",
          ),
        };
      }
      const normalizedName = path.posix.normalize(
        unsafeName.replace(/\\/g, "/"),
      );
      if (normalizedNames.has(normalizedName)) {
        return {
          error: archiveResult(
            sourceMetadata,
            `Archive contains duplicate normalized entry ${normalizedName}.`,
          ),
        };
      }
      normalizedNames.add(normalizedName);
    }
    return {
      zip,
      entryCount: entries.length,
      expandedBytes: 0,
      normalizedNames,
    };
  } catch (error) {
    return {
      error: {
        text: "",
        metadata: {
          ...sourceMetadata,
          kind: "archive",
          status: "unreadable",
          omitted: true,
          reason: errorMessage(error),
        },
      },
    };
  }
}

async function readArchiveEntry(archive, name, optional = false) {
  if (!isSafeArchiveName(name)) {
    return { error: `Archive entry ${name} has an unsafe path.` };
  }
  const entry = archive.zip.file(name);
  if (!entry) {
    return optional
      ? { error: "Entry not found." }
      : { error: `Required archive entry ${name} was not found.` };
  }
  try {
    const bytes = await entry.async("uint8array");
    archive.expandedBytes += bytes.byteLength;
    if (
      archive.expandedBytes > ATTACHMENT_LIMITS.maxArchiveExpandedBytes
    ) {
      return {
        error: `Archive expansion exceeds the ${ATTACHMENT_LIMITS.maxArchiveExpandedBytes} byte limit.`,
      };
    }
    return { text: new TextDecoder("utf-8").decode(bytes), bytes: bytes.byteLength };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function isSafeArchiveName(name) {
  if (!name || name.includes("\0")) return false;
  const normalizedInput = name.replace(/\\/g, "/");
  if (
    normalizedInput.startsWith("/") ||
    /^[A-Za-z]:/.test(normalizedInput)
  ) {
    return false;
  }
  const normalized = path.posix.normalize(normalizedInput);
  return (
    normalized !== ".." &&
    !normalized.startsWith("../") &&
    !path.posix.isAbsolute(normalized)
  );
}

function archiveResult(metadata, reason) {
  return {
    text: "",
    metadata: {
      ...metadata,
      kind: "archive",
      status: "rejected",
      omitted: true,
      reason,
    },
  };
}

function emptyArchiveResult(metadata, reason) {
  return {
    text: "",
    metadata: {
      ...metadata,
      status: "unreadable",
      omitted: true,
      reason,
    },
  };
}

function parseText(bytes, detectedType, extension, metadata) {
  const controlCharacters = bytes.reduce(
    (count, byte) => count + (byte === 0 || (byte < 8 && byte !== 0) ? 1 : 0),
    0,
  );
  if (controlCharacters > Math.max(2, bytes.length * 0.01)) {
    return {
      text: "",
      metadata: {
        ...metadata,
        status: "binary",
        omitted: true,
        reason: "The content contains too many binary control characters.",
      },
    };
  }
  let text = new TextDecoder("utf-8").decode(bytes);
  if (detectedType === "application/json" || extension === ".json") {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch (error) {
      metadata.parseWarning = `JSON validation failed: ${errorMessage(error)}`;
    }
  }
  return {
    text: truncateText(text, ATTACHMENT_LIMITS.maxTextCharactersPerAttachment, metadata),
    metadata,
  };
}

function xmlToText(xml) {
  return xmlDecode(
    String(xml || "")
      .replace(/<w:tab\b[^>]*\/>/gi, "\t")
      .replace(/<w:br\b[^>]*\/>/gi, "\n")
      .replace(/<\/w:p>/gi, "\n")
      .replace(/<\/a:p>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function xmlDecode(value) {
  return String(value || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function truncateText(text, maximum, metadata, reason = "text_limit") {
  const value = String(text || "").trim();
  if (value.length <= maximum) return value;
  metadata.truncated = true;
  metadata.truncationReason = reason;
  metadata.originalCharacters = value.length;
  if (maximum <= 0) return "";
  return `${value.slice(0, Math.max(0, maximum - 3))}...`;
}

function isTextLike(type, extension) {
  return (
    type.startsWith("text/") ||
    /(?:json|xml|csv|javascript|typescript|yaml|x-sh|sql)/i.test(type) ||
    TEXT_EXTENSIONS.has(extension)
  );
}

function detectRasterType(bytes) {
  if (!bytes || bytes.length < 4) return null;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const signature = bytes.subarray(0, 6).toString("ascii");
    if (signature === "GIF87a" || signature === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function isPdfBytes(bytes) {
  return (
    bytes?.length >= 5 &&
    bytes.subarray(0, 5).toString("ascii") === "%PDF-"
  );
}

function isZipBytes(bytes) {
  if (!bytes || bytes.length < 4) return false;
  const signature = bytes.subarray(0, 4);
  return (
    (signature[0] === 0x50 &&
      signature[1] === 0x4b &&
      ((signature[2] === 0x03 && signature[3] === 0x04) ||
        (signature[2] === 0x05 && signature[3] === 0x06) ||
        (signature[2] === 0x07 && signature[3] === 0x08)))
  );
}

function detectTextType(bytes, declaredType, extension) {
  if (!bytes?.length) {
    if (declaredType === "image/svg+xml" || extension === ".svg") {
      return "image/svg+xml";
    }
    if (isTextLike(declaredType, extension)) {
      return declaredType || mimeFromExtension(extension) || "text/plain";
    }
    return null;
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }

  const sample = text.slice(0, 65_536);
  let controlCharacters = 0;
  for (let index = 0; index < sample.length; index += 1) {
    const code = sample.charCodeAt(index);
    if (
      code === 0 ||
      (code < 8 && code !== 0) ||
      (code > 13 && code < 32)
    ) {
      controlCharacters += 1;
    }
  }
  if (
    controlCharacters > 2 &&
    controlCharacters > Math.max(2, sample.length * 0.01)
  ) {
    return null;
  }

  const trimmed = text
    .replace(/^\uFEFF/, "")
    .trimStart()
    .slice(0, 4_096);
  if (
    /^<svg(?:\s|>)/i.test(trimmed) ||
    (/^<\?xml\b/i.test(trimmed) && /<svg(?:\s|>)/i.test(trimmed))
  ) {
    return "image/svg+xml";
  }

  if (
    extension === ".json" ||
    declaredType === "application/json" ||
    declaredType.endsWith("+json")
  ) {
    return "application/json";
  }

  const declaredTextType =
    (declaredType.startsWith("text/") ||
      /(?:json|xml|csv|javascript|typescript|yaml|x-sh|sql)/i.test(
        declaredType,
      )) &&
    !RASTER_MIME_TYPES.has(declaredType)
      ? declaredType
      : "";
  if (declaredTextType) return declaredTextType;

  const extensionType = mimeFromExtension(extension);
  if (extensionType) {
    if (extension === ".xml" && /^\s*</.test(trimmed)) {
      return "application/xml";
    }
    return extensionType;
  }

  return "text/plain";
}

function mimeFromExtension(extension) {
  const map = {
    ".conf": "text/plain",
    ".cpp": "text/x-c++",
    ".csv": "text/csv",
    ".css": "text/css",
    ".docx":
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".gif": "image/gif",
    ".go": "text/x-go",
    ".h": "text/x-c",
    ".hpp": "text/x-c++",
    ".html": "text/html",
    ".ini": "text/plain",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript",
    ".json": "application/json",
    ".jsx": "text/javascript",
    ".log": "text/plain",
    ".md": "text/markdown",
    ".mjs": "text/javascript",
    ".png": "image/png",
    ".pdf": "application/pdf",
    ".pptx":
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".py": "text/x-python",
    ".rb": "text/x-ruby",
    ".rs": "text/x-rust",
    ".sh": "text/x-shellscript",
    ".sql": "application/sql",
    ".svg": "image/svg+xml",
    ".toml": "application/toml",
    ".ts": "text/typescript",
    ".tsx": "text/typescript",
    ".txt": "text/plain",
    ".webp": "image/webp",
    ".xlsx":
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xml": "application/xml",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".zip": "application/zip",
  };
  return map[extension] || null;
}

function normalizeMime(value) {
  return typeof value === "string"
    ? value.split(";")[0].trim().toLowerCase()
    : "";
}

function slideNumber(name) {
  return Number(/slide(\d+)\.xml$/i.exec(name)?.[1] || 0);
}

function boundedText(value, maximum) {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length <= maximum ? text : `${text.slice(0, maximum - 3)}...`;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
}

function errorMessage(error) {
  return boundedText(
    error instanceof Error ? error.message : "Attachment parsing failed.",
    1_000,
  );
}

function attachmentError(status, message) {
  return new AttachmentError(
    status,
    message,
    status === 413 ? "payload_too_large" : "invalid_attachment",
  );
}
