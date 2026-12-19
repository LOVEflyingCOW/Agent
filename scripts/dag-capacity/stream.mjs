import { performance } from "node:perf_hooks";
import { round } from "../lib/stress-tools.mjs";
import { roleOverlap } from "./analysis.mjs";
import { chatHeaders, dagPayload } from "./runtime.mjs";

export async function consumeDagStream(
  target,
  fixture,
  configuration,
  { dagId, signal },
) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("DAG request deadline exceeded.")),
    configuration.requestTimeoutMs,
  );
  timeout.unref?.();
  const combinedSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const startedAt = performance.now();
  const result = {
    dagId,
    ok: false,
    httpStatus: null,
    contentType: null,
    firstEventMs: null,
    firstTokenMs: null,
    endMs: null,
    eventTimes: [],
    tokenTimes: [],
    eventCounts: {},
    agentEvents: [],
    taskTimings: {},
    runId: null,
    workflowId: null,
    finalStatus: null,
    error: null,
  };

  try {
    const body = dagPayload(dagId);
    const response = await fetch(`${target.baseUrl}/api/chat`, {
      method: "POST",
      headers: chatHeaders(fixture),
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
    result.httpStatus = response.status;
    result.contentType = response.headers.get("content-type");
    if (!response.ok) {
      const errorBody = (await response.text()).slice(0, 4_000);
      throw new Error(`Chat returned ${response.status}: ${errorBody}`);
    }
    if (!response.body?.getReader) {
      throw new Error("Chat response did not expose a streaming body.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let terminal = false;
    while (!terminal) {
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
          if (result.firstEventMs === null) {
            result.firstEventMs = now - startedAt;
          }
          result.eventTimes.push(now);
          result.eventCounts[event.event] =
            (result.eventCounts[event.event] || 0) + 1;
          if (event.event === "meta") {
            result.runId = event.data?.runId || result.runId;
            result.workflowId = event.data?.workflowId || result.workflowId;
          }
          if (event.event === "token" && result.firstTokenMs === null) {
            result.firstTokenMs = now - startedAt;
            result.tokenTimes.push(now);
          } else if (event.event === "token") {
            result.tokenTimes.push(now);
          }
          if (event.event === "agent") {
            captureAgentEvent(result, event.data, now);
          }
          if (event.event === "done") {
            result.finalStatus = event.data?.status || null;
            terminal = true;
          }
          if (event.event === "error") {
            result.error = String(
              event.data?.message || event.data?.error || "Streaming error.",
            );
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    reader.releaseLock();
    result.endMs = performance.now() - startedAt;
    if (!terminal && !result.error) {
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

function captureAgentEvent(result, data, now) {
  const role = String(data?.role || "unknown");
  const taskKey = String(data?.taskKey || data?.id || role);
  const status = String(data?.status || "unknown");
  const pid = Number.isInteger(data?.pid) ? data.pid : null;
  result.agentEvents.push({
    role,
    taskKey,
    status,
    pid,
    atMs: round(now, 1),
  });
  const timing = result.taskTimings[taskKey] || {
    role,
    startAt: null,
    endAt: null,
    pid: null,
  };
  if (status === "working" || status === "running") {
    timing.startAt ??= now;
    if (pid) timing.pid = pid;
  }
  if (status === "completed" || status === "done") {
    timing.endAt = now;
    if (pid) timing.pid = pid;
  }
  result.taskTimings[taskKey] = timing;
}

export function compactResult(result, providerIntervals) {
  const completedRoles = Object.values(result.taskTimings)
    .filter((timing) => timing.endAt !== null)
    .map((timing) => timing.role);
  const workerPids = result.agentEvents
    .filter((event) => Number.isInteger(event.pid))
    .map((event) => event.pid);
  const providerForDag = providerIntervals.filter(
    (record) => record.dagId === result.dagId,
  );
  return {
    dagId: result.dagId,
    ok: result.ok,
    runId: result.runId,
    workflowId: result.workflowId,
    finalStatus: result.finalStatus,
    firstEventMs:
      result.firstEventMs === null ? null : round(result.firstEventMs, 1),
    firstTokenMs:
      result.firstTokenMs === null ? null : round(result.firstTokenMs, 1),
    wallMs: result.endMs === null ? null : round(result.endMs, 1),
    eventCounts: result.eventCounts,
    completedRoles,
    distinctWorkerPids: [...new Set(workerPids)],
    providerRoles: [...new Set(providerForDag.map((record) => record.role))],
    providerRolesComplete:
      ["researcher", "coder", "reviewer", "synthesizer"].every((role) =>
        providerForDag.some((record) => record.role === role),
      ),
    specialistOverlapMs: round(
      roleOverlap(providerForDag, "coder", "reviewer"),
      1,
    ),
    error: result.error,
  };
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
  return { event, data: JSON.parse(rawData) };
}
