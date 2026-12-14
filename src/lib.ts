import type { Attachment } from "./types";

type StreamHandler = (event: string, data: Record<string, unknown>) => void;

const maxKnowledgeFileBytes = 1024 * 1024;
const indexableKnowledgeExtensions = new Set([
  ".c",
  ".cc",
  ".css",
  ".csv",
  ".go",
  ".h",
  ".html",
  ".ini",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".log",
  ".md",
  ".mdx",
  ".mjs",
  ".py",
  ".rb",
  ".rs",
  ".scss",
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

export function reportClientFailure(
  event: string,
  context: Record<string, unknown>,
  error: unknown,
) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unknown client error";
  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "warn",
      event,
      ...context,
      error: message,
    }),
  );
}

export async function streamSse(
  response: Response,
  onEvent: StreamHandler,
): Promise<void> {
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(detail || `Request failed with ${response.status}`);
  }

  if (!response.body) {
    throw new Error("The response did not include a readable stream.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() || "";

    for (const block of blocks) {
      const eventLine = block
        .split(/\r?\n/)
        .find((line) => line.startsWith("event:"));
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());

      if (!dataLines.length) continue;
      const event = eventLine?.slice(6).trim() || "message";
      const raw = dataLines.join("\n");

      try {
        onEvent(event, JSON.parse(raw) as Record<string, unknown>);
      } catch {
        onEvent(event, { raw });
      }
    }
  }
}

export function fileToAttachment(file: File): Promise<Attachment> {
  const supportsPreview =
    file.type.startsWith("image/") || file.type === "application/pdf";

  return new Promise((resolve, reject) => {
    if (!supportsPreview) {
      resolve({
        id: crypto.randomUUID(),
        name: file.name,
        type: file.type || "application/octet-stream",
        size: file.size,
      });
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      resolve({
        id: crypto.randomUUID(),
        name: file.name,
        type: file.type || "application/octet-stream",
        size: file.size,
        dataUrl: String(reader.result || ""),
      });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function isIndexableKnowledgeFile(file: File): boolean {
  if (file.size === 0 || file.size > maxKnowledgeFileBytes) return false;
  const lower = file.name.toLowerCase();
  const extension = lower.includes(".")
    ? lower.slice(lower.lastIndexOf("."))
    : "";
  if (indexableKnowledgeExtensions.has(extension)) return true;
  return (
    file.type.startsWith("text/") ||
    file.type === "application/json" ||
    file.type === "application/xml"
  );
}

export async function readIndexableFile(file: File): Promise<string | null> {
  if (!isIndexableKnowledgeFile(file)) return null;
  const text = await file.text();
  if (!text.trim() || text.includes("\0")) return null;
  return text.replace(/\r\n/g, "\n").trim();
}

export function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function initialsFor(value: string, fallback = "?") {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return fallback.slice(0, 2).toUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words.at(-1)?.[0] || ""}`.toUpperCase();
}

export function clockNow(): string {
  return new Intl.DateTimeFormat("en", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date());
}
