const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;
const MIN_MAX_BUFFERED_BYTES = 16 * 1024;
const MAX_MAX_BUFFERED_BYTES = 64 * 1024 * 1024;

export function resolveSseMaxBufferedBytes(env = process.env) {
  const configured = Number(env.TANDEM_SSE_MAX_BUFFERED_BYTES);
  if (!Number.isFinite(configured)) return DEFAULT_MAX_BUFFERED_BYTES;
  return Math.min(
    MAX_MAX_BUFFERED_BYTES,
    Math.max(MIN_MAX_BUFFERED_BYTES, Math.trunc(configured)),
  );
}

export function writeSseEvent(res, event, data, options = {}) {
  if (!res || res.destroyed || res.writableEnded) return false;
  const maxBufferedBytes =
    options.maxBufferedBytes ?? resolveSseMaxBufferedBytes(options.env);
  if (
    Number.isFinite(res.writableLength) &&
    res.writableLength >= maxBufferedBytes
  ) {
    destroySlowSseResponse(res, maxBufferedBytes);
    return false;
  }

  const eventName = String(event || "message").replaceAll(/[\r\n]/g, "");
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(data ?? null)}\n\n`;
  try {
    res.write(frame);
  } catch {
    destroySlowSseResponse(res, maxBufferedBytes);
    return false;
  }

  if (
    Number.isFinite(res.writableLength) &&
    res.writableLength > maxBufferedBytes
  ) {
    destroySlowSseResponse(res, maxBufferedBytes);
    return false;
  }
  return true;
}

function destroySlowSseResponse(res, maxBufferedBytes) {
  if (!res.destroyed && !res.writableEnded) {
    res.tandemSseLifecycle?.markSlowClient?.();
    const error = Object.assign(
      new Error(
        `SSE response exceeded the ${maxBufferedBytes}-byte buffered-write limit.`,
      ),
      { code: "SSE_BUFFER_OVERFLOW" },
    );
    try {
      res.destroy(error);
    } catch {
      // The socket is already unusable; disconnect handling owns cleanup.
    }
  }
}
