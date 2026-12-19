import type { Attachment } from "./types";

const rasterDataUrlPattern =
  /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
const rasterMimeTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function verifiedRasterDataUrl(
  attachment: Pick<Attachment, "dataUrl">,
): string | null {
  const dataUrl = attachment.dataUrl?.trim();
  if (!dataUrl) return null;
  const match = rasterDataUrlPattern.exec(dataUrl);
  if (!match) return null;

  const declaredType = `image/${match[1].toLowerCase()}`;
  const payload = match[2].replace(/\s+/g, "");
  if (
    !payload ||
    payload.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(payload) ||
    /=[^=]/.test(payload)
  ) {
    return null;
  }

  const unpadded = payload.replace(/=+$/, "");
  const prefix = unpadded.slice(0, 16);
  if (!prefix) return null;
  const paddedPrefix =
    prefix + "=".repeat((4 - (prefix.length % 4)) % 4);

  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(paddedPrefix), (character) =>
      character.charCodeAt(0),
    );
  } catch {
    return null;
  }

  const detectedType = detectRasterMime(bytes);
  if (!detectedType || detectedType !== declaredType) return null;
  return `data:${detectedType};base64,${payload}`;
}

export function attachmentParseValue(
  attachment: Attachment,
  key:
    | "kind"
    | "detectedType"
    | "status"
    | "reason"
    | "preview"
    | "truncated"
    | "omitted",
) {
  const nested = attachment.parse?.[key];
  return nested ?? attachment[key];
}

export function isUnavailableRasterAttachment(
  attachment: Attachment,
): boolean {
  if (verifiedRasterDataUrl(attachment)) return false;
  const kind = attachmentParseValue(attachment, "kind");
  const status = attachmentParseValue(attachment, "status");
  const detectedType = attachment.parse?.detectedType || attachment.detectedType;
  const declaredType = attachment.type.toLowerCase();
  return (
    (kind === "image" ||
      rasterMimeTypes.has(detectedType || "") ||
      rasterMimeTypes.has(declaredType)) &&
    (status === "unavailable-on-resume" || status === "unavailable")
  );
}

function detectRasterMime(bytes: Uint8Array): string | null {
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
    const signature = String.fromCharCode(...bytes.slice(0, 6));
    if (signature === "GIF87a" || signature === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}
