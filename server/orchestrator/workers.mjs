import { fork } from "node:child_process";
import { createContainerSpecialistChild, resolveSpecialistExecution } from "../specialist-container.mjs";
import { DEFAULT_READY_TIMEOUT_MS, DEFAULT_SPECIALIST_TIMEOUT_MS, ROLE_CONFIGS, workerPath } from "./shared.mjs";
import { handleModelRequest, handleToolRequest } from "./protocol.mjs";
import { abortError, clampWorkerTimeout, errorMessage, hasExited, parseWorkerIpcMessage, safeCount, waitForExit, workerEnvironment } from "./support.mjs";

/**
 * @param {string} role
 * @param {any} runtime
 * @param {{
 *   execution: () => { id: string } | null;
 *   onToken: ((text: string) => void) | null;
 *   nextToolSequence: () => number;
 *   model: string;
 *   tools: TandemToolDefinition[];
 * }} context
 */
export function createWorker(role, runtime, context) {
  const env = runtime.env || process.env;
  const execution = resolveSpecialistExecution(env);
  const child =
    execution.execution === "container"
      ? createContainerSpecialistChild({
          role,
          config: /** @type {{
           *   execution: "container";
           *   runtime: string;
           *   image: string;
           *   memory: string;
           *   cpus: string;
           *   pidsLimit: number;
           *   tmpfsSize: string;
           * }} */ (execution),
          parentEnv: env,
          dependencies: runtime.specialistContainerDependencies || {},
        })
      : createProcessChild(env);
  return createWorkerWithChild(role, runtime, context, child);
}

export function createProcessChild(env) {
  const child = fork(workerPath, [], {
    cwd: process.cwd(),
    env: workerEnvironment(env),
    execArgv: [],
    silent: true,
    windowsHide: true,
  });
  if (child.stdout) child.stdout.resume();
  if (child.stderr) child.stderr.resume();
  return child;
}

export function createWorkerWithChild(role, runtime, context, child) {
  const readyTimeoutMs = clampWorkerTimeout(
    runtime.readyTimeoutMs ||
      (runtime.env || process.env).TANDEM_WORKER_READY_TIMEOUT_MS,
    DEFAULT_READY_TIMEOUT_MS,
  );
  const specialistTimeoutMs = clampWorkerTimeout(
    runtime.specialistTimeoutMs ||
      (runtime.env || process.env).TANDEM_SPECIALIST_TIMEOUT_MS,
    DEFAULT_SPECIALIST_TIMEOUT_MS,
  );
  let readyResolve;
  let readyReject;
  let runResolve;
  let runReject;
  let readySettled = false;
  let runSettled = false;
  let readyTimer = null;
  let specialistTimer = null;
  let closingPromise = null;
  let shutdownRequested = false;
  const pendingRequests = new Map();
  const activeModelRequests = new Map();

  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const completed = new Promise((resolve, reject) => {
    runResolve = resolve;
    runReject = reject;
  });
  // Intentional rejection guards: the caller observes the primary ready/run
  // promise. A later settle is suppressed and must not become unhandled.
  void ready.catch(() => {});
  void completed.catch(() => {});

  const settleReady = (error) => {
    if (readySettled) return;
    readySettled = true;
    clearTimeout(readyTimer);
    if (error) readyReject(error);
    else readyResolve();
  };

  const settleRun = (error, result) => {
    if (runSettled) return;
    runSettled = true;
    clearTimeout(specialistTimer);
    for (const controller of activeModelRequests.values()) {
      controller.abort(error);
    }
    activeModelRequests.clear();
    if (error) runReject(error);
    else runResolve(result);
  };

  const failWorker = (error, terminate = true) => {
    settleReady(error);
    settleRun(error);
    if (terminate && child.exitCode === null) child.kill();
  };

  readyTimer = setTimeout(() => {
    const error = new Error(
      `${ROLE_CONFIGS[role].name} worker did not become ready within ${readyTimeoutMs} ms.`,
    );
    failWorker(error);
  }, readyTimeoutMs);

  child.on("message", (rawMessage) => {
    const message = parseWorkerIpcMessage(rawMessage);
    if (!message) {
      failWorker(
        new Error(`${ROLE_CONFIGS[role].name} sent malformed IPC data.`),
      );
      return;
    }
    if (message.type === "ready") {
      settleReady();
      return;
    }
    if (message.type === "usage") {
      runtime.onSpecialistUsage?.({ role, usage: message.usage });
      return;
    }
    if (message.type === "model_request") {
      const requestId =
        typeof message.requestId === "string" ? message.requestId : "";
      if (!requestId || activeModelRequests.has(requestId)) {
        failWorker(
          new Error(
            `${ROLE_CONFIGS[role].name} sent an invalid model request.`,
          ),
        );
        return;
      }
      const controller = new AbortController();
      activeModelRequests.set(requestId, controller);
      void handleModelRequest({
        role,
        message,
        runtime,
        context,
        signal: controller.signal,
      })
        .then((response) => {
          if (!child.connected) return;
          child.send({
            type: "model_response",
            requestId,
            response,
          });
        })
        .catch((error) => {
          if (!child.connected) return;
          child.send({
            type: "model_response",
            requestId,
            error: errorMessage(error),
          });
        })
        .finally(() => {
          activeModelRequests.delete(requestId);
        });
      return;
    }
    if (message.type === "model_cancel") {
      const requestId =
        typeof message.requestId === "string" ? message.requestId : "";
      activeModelRequests.get(requestId)?.abort(abortError());
      return;
    }
    if (message.type === "tool_request") {
      const requestId =
        typeof message.requestId === "string" ? message.requestId : "";
      if (!requestId || pendingRequests.has(requestId)) {
        failWorker(
          new Error(`${ROLE_CONFIGS[role].name} sent an invalid tool request.`),
        );
        return;
      }
      pendingRequests.set(requestId, true);
      void handleToolRequest({
        role,
        requestId,
        message,
        runtime,
        execution: context.execution(),
        nextSequence: context.nextToolSequence,
      })
        .then((response) => {
          pendingRequests.delete(requestId);
          if (!child.connected) return;
          child.send({
            type: "tool_response",
            requestId,
            result: response.result,
          });
        })
        .catch((error) => {
          pendingRequests.delete(requestId);
          if (!child.connected) return;
          child.send({
            type: "tool_response",
            requestId,
            error: errorMessage(error),
          });
        });
      return;
    }
    if (message.type === "result") {
      settleRun(null, {
        content: typeof message.content === "string" ? message.content : "",
        finishReason:
          typeof message.finishReason === "string"
            ? message.finishReason
            : "stop",
        toolCallCount: safeCount(message.toolCallCount),
        usage: message.usage || null,
      });
      return;
    }
    if (message.type === "cancelled") {
      settleRun(abortError());
      return;
    }
    if (message.type === "error") {
      settleRun(
        new Error(
          `${ROLE_CONFIGS[role].name} failed: ${
            typeof message.error === "string"
              ? message.error.slice(0, 8_000)
              : "unknown specialist error"
          }`,
        ),
      );
    }
  });

  child.on("exit", (code, signalName) => {
    clearTimeout(readyTimer);
    clearTimeout(specialistTimer);
    if (shutdownRequested) {
      settleReady(abortError());
      settleRun(abortError());
      return;
    }
    const detail = signalName ? `signal ${signalName}` : `code ${code}`;
    const error = new Error(
      `${ROLE_CONFIGS[role].name} worker exited unexpectedly with ${detail}.`,
    );
    settleReady(error);
    settleRun(error);
  });
  child.on("error", (error) => {
    failWorker(
      new Error(
        `${ROLE_CONFIGS[role].name} worker could not run: ${error.message}`,
      ),
      false,
    );
  });

  return {
    child,
    ready,
    run(startMessage) {
      specialistTimer = setTimeout(() => {
        const error = new Error(
          `${ROLE_CONFIGS[role].name} exceeded its ${specialistTimeoutMs} ms execution deadline.`,
        );
        failWorker(error);
      }, specialistTimeoutMs);
      child.send(startMessage, (error) => {
        if (error) settleRun(error);
      });
      return completed;
    },
    /** @param {unknown} [reason] */
    async cancel(reason = abortError()) {
      settleRun(reason);
      if (child.connected) {
        try {
          child.send({ type: "abort", error: errorMessage(reason) });
        } catch {
          // The exit path below handles a closed IPC channel.
        }
      }
      for (const controller of activeModelRequests.values()) {
        controller.abort(reason);
      }
      await waitForExit(child, 100);
      if (child.exitCode === null) child.kill();
      await waitForExit(child, 750);
    },
    async close() {
      if (closingPromise) return closingPromise;
      closingPromise = (async () => {
        clearTimeout(readyTimer);
        clearTimeout(specialistTimer);
        settleReady(abortError());
        settleRun(abortError());
        if (!hasExited(child) && child.connected) {
          shutdownRequested = true;
          try {
            child.send({ type: "shutdown" });
          } catch {
            // The exit fallback below handles a closed IPC channel.
          }
          await waitForExit(child, 500);
        }
        if (!hasExited(child)) {
          await this.cancel(abortError());
        }
      })();
      return closingPromise;
    },
  };
}
