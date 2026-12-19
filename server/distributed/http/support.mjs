import { createHash, randomUUID } from "node:crypto";

export function asyncRoute(handler) {
  return (request, response, next) => {
    Promise.resolve(handler(request, response, next)).catch(next);
  };
}

export function bearerToken(request) {
  const header = String(request.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : "";
}

export function timingSafeEqual(left, right) {
  const leftHash = createHash("sha256").update(String(left)).digest();
  const rightHash = createHash("sha256").update(String(right)).digest();
  return leftHash.equals(rightHash) && Boolean(left) && Boolean(right);
}

export function requestId(request) {
  return (
    request.requestId ||
    headerText(request, "x-request-id", 120) ||
    randomUUID()
  );
}

export function headerText(request, name, maximum) {
  const value = request.headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === "string" ? text.trim().slice(0, maximum) : "";
}

export function requiredBody(request, field) {
  const value = request.body?.[field];
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, `${field} is required.`);
  }
  return value.trim();
}

export function requiredPath(value) {
  const text = String(value || "").trim();
  if (!text || text.length > 120) {
    throw httpError(400, "The path identifier is invalid.");
  }
  return text;
}

export function integerQuery(request, name, minimum, maximum, fallback) {
  return boundedInteger(request.query?.[name], minimum, maximum, fallback);
}

export function integerBody(request, name, minimum, maximum, fallback) {
  return boundedInteger(request.body?.[name], minimum, maximum, fallback);
}

export function boundedInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

export function clampInteger(value, minimum, maximum, fallback) {
  return boundedInteger(value, minimum, maximum, fallback);
}

export function hashCanonicalJson(value) {
  return createHash("sha256")
    .update(stableJson(value))
    .digest("hex");
}

export function stableJson(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw httpError(400, "The request contains a non-finite number.");
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item ?? null)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  throw httpError(400, "The request contains an unsupported value.");
}

export function writeSseFrame(response, frame, maxBufferedBytes) {
  if (!response || response.destroyed || response.writableEnded) return false;
  if (
    Number.isFinite(response.writableLength) &&
    response.writableLength >= maxBufferedBytes
  ) {
    destroySlowSseResponse(response, maxBufferedBytes);
    return false;
  }
  try {
    const accepted = response.write(frame);
    if (
      !accepted ||
      (Number.isFinite(response.writableLength) &&
        response.writableLength > maxBufferedBytes)
    ) {
      destroySlowSseResponse(response, maxBufferedBytes);
      return false;
    }
    return true;
  } catch {
    destroySlowSseResponse(response, maxBufferedBytes);
    return false;
  }
}

export function destroySlowSseResponse(response, maxBufferedBytes) {
  if (response.destroyed || response.writableEnded) return;
  const error = Object.assign(
    new Error(
      `SSE response exceeded the ${maxBufferedBytes}-byte buffered-write limit.`,
    ),
    { code: "SSE_BUFFER_OVERFLOW" },
  );
  try {
    response.destroy(error);
  } catch {
    // Connection cleanup is handled by the response close event.
  }
}

/**
 * @param {number} status
 * @param {string} message
 * @param {unknown} [details]
 * @returns {Error & { status: number, details: unknown }}
 */
export function httpError(status, message, details = undefined) {
  return /** @type {Error & { status: number, details: unknown }} */ (
    Object.assign(new Error(message), { status, details })
  );
}

export function normalizeStatus(error) {
  const status = Number(error?.status || error?.statusCode);
  if (Number.isFinite(status) && status >= 400 && status <= 599) {
    return Math.trunc(status);
  }
  if (/required|invalid|validation/i.test(errorMessage(error))) return 400;
  return 500;
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "Unknown error");
}
