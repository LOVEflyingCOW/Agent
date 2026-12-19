import http from "node:http";
import { performance } from "node:perf_hooks";
import { round } from "../lib/stress-tools.mjs";
import { chatHeaders, chatPayload } from "./runtime.mjs";

export async function consumeTeamStream(
  target,
  bootstrap,
  configuration,
  {
    conversationId,
    signal,
    onEvent,
    payload,
  } = {},
) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("SSE request deadline exceeded.")),
    configuration.requestTimeoutMs,
  );
  timeout.unref?.();
  const combinedSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const startedAt = performance.now();
  const result = {
    ok: false,
    startedAt,
    firstEventMs: null,
    firstTokenMs: null,
    endMs: null,
    httpStatus: null,
    contentType: null,
    eventTimes: [],
    tokenTimes: [],
    eventCounts: {},
    agentEvents: [],
    runId: null,
    synthesizerPid: null,
    workerPids: [],
    finalStatus: null,
    error: null,
  };

  try {
    const response = await fetch(`${target.baseUrl}/api/chat`, {
      method: "POST",
      headers: chatHeaders(target, bootstrap),
      body: JSON.stringify(
        payload ||
          chatPayload(conversationId || `sse-${Date.now()}-${Math.random()}`),
      ),
      signal: combinedSignal,
    });
    result.httpStatus = response.status;
    result.contentType = response.headers.get("content-type");
    if (!response.ok) {
      const errorBody = (await response.text()).slice(0, 4_000);
      result.errorBody = errorBody;
      throw new Error(`Chat returned ${response.status}: ${errorBody}`);
    }
    if (!response.body?.getReader) {
      throw new Error("Chat response did not expose a streaming body.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let firstEventAt = null;
    let done = false;
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      buffer = buffer.replaceAll("\r\n", "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = parseSseBlock(block);
        if (event) {
          const now = performance.now();
          if (firstEventAt === null) firstEventAt = now;
          result.eventTimes.push(now);
          result.eventCounts[event.event] =
            (result.eventCounts[event.event] || 0) + 1;
          if (event.event === "meta" && event.data?.runId) {
            result.runId = event.data.runId;
          }
          if (event.event === "token") {
            result.tokenTimes.push(now);
            if (result.firstTokenMs === null) {
              result.firstTokenMs = now - startedAt;
            }
          }
          if (event.event === "agent" && result.agentEvents.length < 80) {
            result.agentEvents.push({
              role: event.data?.role || null,
              status: event.data?.status || null,
              pid: Number.isInteger(event.data?.pid) ? event.data.pid : null,
              taskKey: event.data?.taskKey || event.data?.id || null,
            });
          }
          if (event.event === "agent" && Number.isInteger(event.data.pid)) {
            if (!result.workerPids.includes(event.data.pid)) {
              result.workerPids.push(event.data.pid);
            }
            if (event.data.role === "synthesizer") {
              result.synthesizerPid = event.data.pid;
            }
          }
          if (event.event === "done") {
            result.finalStatus = event.data?.status || null;
            done = true;
          }
          if (event.event === "error") {
            result.error = String(
              event.data?.message ||
                event.data?.error ||
                "Streaming error event.",
            );
          }
          result.lastEvent = {
            event: event.event,
            data: event.data,
            atMs: round(now - startedAt, 1),
          };
          await onEvent?.(event, result);
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim()) {
      const event = parseSseBlock(buffer);
      if (event) {
        const now = performance.now();
        result.eventTimes.push(now);
        result.eventCounts[event.event] =
          (result.eventCounts[event.event] || 0) + 1;
        result.lastEvent = {
          event: event.event,
          data: event.data,
          atMs: round(now - startedAt, 1),
        };
        if (event.event === "meta" && event.data?.runId) {
          result.runId = event.data.runId;
        }
        if (event.event === "token") {
          result.tokenTimes.push(now);
          if (result.firstTokenMs === null) {
            result.firstTokenMs = now - startedAt;
          }
        }
        if (
          event.event === "agent" &&
          Number.isInteger(event.data?.pid) &&
          !result.workerPids.includes(event.data.pid)
        ) {
          result.workerPids.push(event.data.pid);
        }
      }
    }
    reader.releaseLock();
    result.endMs = performance.now() - startedAt;
    result.firstEventMs =
      firstEventAt === null ? null : firstEventAt - startedAt;
    if (!done && !result.error) {
      result.error = "SSE ended before a terminal done event.";
    }
    result.ok = result.finalStatus === "completed";
    return result;
  } catch (error) {
    result.error = String(error?.message || error);
    result.endMs = performance.now() - startedAt;
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

function parseSseBlock(block) {
  if (!block.trim()) return null;
  const lines = block.split("\n");
  const event =
    lines.find((line) => line.startsWith("event:"))?.slice(6).trim() ||
    "message";
  const rawData = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  if (!rawData) return null;
  try {
    return { event, data: JSON.parse(rawData) };
  } catch (error) {
    throw new Error(`Malformed benchmark SSE JSON for ${event}.`, {
      cause: error,
    });
  }
}

export function startRawSseStream(target, bootstrap, payload, options = {}) {
  const body = JSON.stringify(payload);
  const targetUrl = new URL(target.baseUrl);
  const startedAt = performance.now();
  const state = {
    startedAt,
    promise: null,
    statusCode: null,
    contentType: null,
    runId: null,
    synthesizerPid: null,
    workerPids: new Set(),
    roles: new Set(),
    eventCounts: {},
    firstEventMs: null,
    firstTokenMs: null,
    pausedAt: null,
    resumedAt: null,
    closeObservedAt: null,
    endMs: null,
    lastEvent: null,
    error: null,
    aborted: false,
    settled: false,
    paused: false,
    pause: null,
    resume: null,
    abort: null,
  };
  let request = null;
  let response = null;
  let buffer = "";
  let resolvePromise = () => {};
  let finish = () => {};
  let timer = null;

  const pause = () => {
    if (state.paused || !response) return false;
    state.paused = true;
    state.pausedAt = performance.now();
    response.pause();
    response.socket?.pause();
    return true;
  };

  const resume = () => {
    if (!state.paused || !response) return false;
    state.paused = false;
    state.resumedAt = performance.now();
    response.socket?.resume();
    response.resume();
    setImmediate(processBuffer);
    return true;
  };

  const deliver = (block) => {
    const event = parseSseBlock(block);
    if (!event) return;
    const now = performance.now();
    state.eventCounts[event.event] = (state.eventCounts[event.event] || 0) + 1;
    state.lastEvent = {
      event: event.event,
      data: event.data,
      atMs: round(now - startedAt, 1),
    };
    if (state.firstEventMs === null) {
      state.firstEventMs = now - startedAt;
    }
    if (event.event === "meta" && event.data?.runId) {
      state.runId = event.data.runId;
    }
    if (event.event === "token" && state.firstTokenMs === null) {
      state.firstTokenMs = now - startedAt;
    }
    if (event.event === "agent") {
      if (Number.isInteger(event.data?.pid)) {
        state.workerPids.add(event.data.pid);
        if (event.data.role === "synthesizer") {
          state.synthesizerPid = event.data.pid;
        }
        state.roles.add(String(event.data.role || "unknown"));
      }
    }
    options.onEvent?.(event, state);
    if (event.event === "token") {
      const pauseAfterTokens = options.pauseAfterTokenCount || 0;
      if (pauseAfterTokens > 0 && state.eventCounts.token >= pauseAfterTokens) {
        pause();
      }
    }
  };

  const processBuffer = () => {
    buffer = buffer.replaceAll("\r\n", "\n");
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      deliver(block);
      if (state.paused) return;
      boundary = buffer.indexOf("\n\n");
    }
  };

  const settle = (error = null) => {
    if (state.settled) return;
    state.settled = true;
    state.endMs = performance.now() - startedAt;
    if (error) state.error = String(error?.message || error);
    if (buffer.trim()) {
      try {
        deliver(buffer);
      } catch (parseError) {
        state.error = String(parseError?.message || parseError);
      }
      buffer = "";
    }
    if (timer) clearTimeout(timer);
    resolvePromise(state);
  };
  finish = settle;

  state.pause = pause;
  state.resume = resume;
  state.abort = (reason = "Raw SSE probe aborted.") => {
    state.aborted = true;
    if (response && !response.destroyed) response.destroy(new Error(reason));
    request?.destroy(new Error(reason));
  };
  state.promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  request = http.request(
    {
      hostname: targetUrl.hostname,
      port: targetUrl.port,
      path: "/api/chat",
      method: "POST",
      agent: false,
      headers: {
        ...chatHeaders(target, bootstrap),
        "Content-Length": Buffer.byteLength(body),
      },
    },
    (incoming) => {
      response = incoming;
      state.statusCode = incoming.statusCode || null;
      state.contentType = incoming.headers["content-type"] || null;
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => {
        buffer += chunk;
        try {
          processBuffer();
        } catch (error) {
          state.error = String(error?.message || error);
          state.abort("Malformed SSE response.");
        }
      });
      incoming.on("end", () => settle());
      incoming.on("close", () => {
        if (state.closeObservedAt === null) {
          state.closeObservedAt = performance.now() - startedAt;
        }
        settle();
      });
      incoming.on("aborted", () => {
        state.aborted = true;
        settle(new Error("The raw SSE response was aborted by the server."));
      });
      incoming.on("error", (error) => {
        state.aborted = true;
        settle(error);
      });
    },
  );
  timer = setTimeout(
    () => state.abort("The raw SSE request deadline exceeded."),
    options.timeoutMs || 90_000,
  );
  timer.unref?.();
  request.on("error", settle);
  request.end(body);
  return state;
}

export function compactStreamDiagnostics(result) {
  if (!result) return null;
  return {
    httpStatus: result.httpStatus,
    contentType: result.contentType,
    firstEventMs: result.firstEventMs,
    firstTokenMs: result.firstTokenMs,
    endMs: result.endMs,
    eventCounts: result.eventCounts,
    runId: result.runId,
    synthesizerPid: result.synthesizerPid,
    workerPids: result.workerPids.slice(0, 20),
    agentEvents: result.agentEvents.slice(0, 20),
    finalStatus: result.finalStatus,
    error: result.error || result.errorBody || null,
    lastEvent: result.lastEvent || null,
  };
}
