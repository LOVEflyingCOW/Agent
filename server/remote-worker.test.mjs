import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteWorker } from "../scripts/remote-worker.mjs";
import { generateWorkerSigningKeyPair } from "./attestation.mjs";

test("remote worker claims, heartbeats, executes, and completes a task", async (t) => {
  const fixture = createWorkerFixture();
  const execution = deferred();
  const started = deferred();
  let runInput = null;

  const worker = await createRemoteWorker(fixture.config, {
    fetchImpl: fixture.fetchImpl,
    runTask: async (input) => {
      runInput = input;
      started.resolve();
      await execution.promise;
      return {
        runtime: "docker",
        exitCode: 0,
        stdout: '{"summary":"implemented","files":["runner.mjs"]}',
        stderr: "",
      };
    },
    runtime: fixture.runtime,
    signingKey: fixture.signingKey,
    wait: waitUntilAbort,
    logger: silentLogger,
  });
  t.after(() => worker.stop("test cleanup"));

  await worker.start();
  await started.promise;
  await waitFor(() =>
    fixture.calls.some((call) =>
      call.route.endsWith("/attempts/attempt-1/heartbeat"),
    ),
  );
  execution.resolve();
  await waitFor(() =>
    fixture.calls.some((call) =>
      call.route.endsWith("/attempts/attempt-1/complete"),
    ),
  );

  const complete = fixture.calls.find((call) =>
    call.route.endsWith("/attempts/attempt-1/complete"),
  );
  assert.equal(runInput.repositoryPath, fixture.config.repository);
  assert.equal(runInput.containerName, "tandem-attempt-1");
  assert.equal(complete.body.leaseToken, "lease-token");
  assert.deepEqual(complete.body.output.summary, "implemented");
  assert.deepEqual(complete.body.output.sandbox, {
    runtime: "docker",
    exitCode: 0,
  });
  assert.equal(complete.body.output.stderr, undefined);
  await worker.stop("test complete");
});

test("remote worker reports executor failures without marking cancellation", async (t) => {
  const fixture = createWorkerFixture();
  const worker = await createRemoteWorker(fixture.config, {
    fetchImpl: fixture.fetchImpl,
    runTask: async () => {
      throw new Error("executor exploded");
    },
    runtime: fixture.runtime,
    signingKey: fixture.signingKey,
    wait: waitUntilAbort,
    logger: silentLogger,
  });
  t.after(() => worker.stop("test cleanup"));

  await worker.start();
  await waitFor(() =>
    fixture.calls.some((call) =>
      call.route.endsWith("/attempts/attempt-1/fail"),
    ),
  );
  const failure = fixture.calls.find((call) =>
    call.route.endsWith("/attempts/attempt-1/fail"),
  );
  assert.equal(failure.body.error, "executor exploded");
  assert.equal(failure.body.cancelled, false);
  await worker.stop("test complete");
});

test("remote worker reports completion preparation failures as task failures", async (t) => {
  const fixture = createWorkerFixture();
  const worker = await createRemoteWorker(fixture.config, {
    fetchImpl: fixture.fetchImpl,
    runTask: async () => ({
      runtime: "docker",
      exitCode: 0,
      stdout: {
        toString() {
          throw new Error("executor output could not be prepared");
        },
      },
      stderr: "",
    }),
    runtime: fixture.runtime,
    signingKey: fixture.signingKey,
    wait: waitUntilAbort,
    logger: silentLogger,
  });
  t.after(() => worker.stop("test cleanup"));

  await worker.start();
  await waitFor(() =>
    fixture.calls.some((call) =>
      call.route.endsWith("/attempts/attempt-1/fail"),
    ),
  );

  const failure = fixture.calls.find((call) =>
    call.route.endsWith("/attempts/attempt-1/fail"),
  );
  assert.equal(failure.body.error, "executor output could not be prepared");
  assert.equal(failure.body.cancelled, false);
  assert.equal(
    fixture.calls.some((call) =>
      call.route.endsWith("/attempts/attempt-1/complete"),
    ),
    false,
  );
  await worker.stop("test complete");
});

test("remote worker retries an identical completion after a lost response", async (t) => {
  const fixture = createWorkerFixture();
  const baseFetch = fixture.fetchImpl;
  let completionRequests = 0;
  fixture.fetchImpl = async (url, options = {}) => {
    const route = new URL(url).pathname.replace(/^\/api\/worker/, "");
    if (route.endsWith("/complete")) {
      completionRequests += 1;
      const response = await baseFetch(url, options);
      if (completionRequests === 1) {
        throw new Error("socket closed after the completion committed");
      }
      return response;
    }
    return baseFetch(url, options);
  };
  const worker = await createRemoteWorker(fixture.config, {
    fetchImpl: fixture.fetchImpl,
    runTask: async () => ({
      runtime: "docker",
      exitCode: 0,
      stdout: '{"summary":"committed once"}',
      stderr: "",
    }),
    runtime: fixture.runtime,
    signingKey: fixture.signingKey,
    wait: waitUntilAbort,
    retryWait: async () => {},
    logger: silentLogger,
  });
  t.after(() => worker.stop("test cleanup"));

  await worker.start();
  await waitFor(() => completionRequests >= 2);
  await worker.stop("test complete");

  const completions = fixture.calls.filter((call) =>
    call.route.endsWith("/attempts/attempt-1/complete"),
  );
  assert.equal(completions.length, 2);
  assert.deepEqual(completions[1].body, completions[0].body);
  assert.equal(
    fixture.calls.some((call) =>
      call.route.endsWith("/attempts/attempt-1/fail"),
    ),
    false,
  );
});

test("remote worker never converts a completion conflict into failure", async (t) => {
  const fixture = createWorkerFixture();
  const baseFetch = fixture.fetchImpl;
  fixture.fetchImpl = async (url, options = {}) => {
    const route = new URL(url).pathname.replace(/^\/api\/worker/, "");
    if (route.endsWith("/complete")) {
      fixture.calls.push({
        route,
        method: options.method || "GET",
        body: JSON.parse(options.body),
      });
      return jsonResponse(
        {
          error: {
            message:
              "The task attempt already has a different terminal outcome.",
            details: { code: "task_attempt_outcome_conflict" },
          },
        },
        409,
      );
    }
    return baseFetch(url, options);
  };
  const worker = await createRemoteWorker(fixture.config, {
    fetchImpl: fixture.fetchImpl,
    runTask: async () => ({
      runtime: "docker",
      exitCode: 0,
      stdout: '{"summary":"conflicting completion"}',
      stderr: "",
    }),
    runtime: fixture.runtime,
    signingKey: fixture.signingKey,
    wait: waitUntilAbort,
    retryWait: async () => {},
    logger: silentLogger,
  });
  t.after(() => worker.stop("test cleanup"));

  await worker.start();
  await waitFor(() =>
    fixture.calls.some((call) => call.route.endsWith("/complete")),
  );
  await worker.stop("test complete");

  assert.equal(
    fixture.calls.filter((call) => call.route.endsWith("/complete")).length,
    1,
  );
  assert.equal(
    fixture.calls.some((call) => call.route.endsWith("/fail")),
    false,
  );
});

test("remote worker shutdown aborts active execution and reports cancellation", async (t) => {
  const fixture = createWorkerFixture();
  const started = deferred();
  let executionSignal = null;
  const worker = await createRemoteWorker(fixture.config, {
    fetchImpl: fixture.fetchImpl,
    runTask: async (input) => {
      executionSignal = input.signal;
      started.resolve();
      return new Promise((_resolve, reject) => {
        input.signal.addEventListener(
          "abort",
          () => {
            const error = new Error("execution aborted");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      });
    },
    runtime: fixture.runtime,
    signingKey: fixture.signingKey,
    wait: waitUntilAbort,
    logger: silentLogger,
  });
  t.after(() => worker.stop("test cleanup"));

  await worker.start();
  await started.promise;
  await worker.stop("Shutdown test");

  assert.equal(executionSignal.aborted, true);
  const failure = fixture.calls.find((call) =>
    call.route.endsWith("/attempts/attempt-1/fail"),
  );
  assert.ok(failure);
  assert.equal(failure.body.cancelled, true);
  assert.match(failure.body.error, /Shutdown test/);
});

function createWorkerFixture() {
  const calls = [];
  let claims = 0;
  let completions = 0;
  const now = new Date();
  const claim = {
    workflowId: "workflow-1",
    task: {
      id: "task-1",
      key: "build",
      role: "coder",
      title: "Build the change",
      sequence: 1,
      input: { instructions: "Implement it" },
      dependencies: [],
      attemptCount: 1,
      maxAttempts: 2,
      retryDelayMs: 1_000,
      timeoutMs: 10_000,
    },
    attempt: {
      id: "attempt-1",
      number: 1,
      workerId: "worker-1",
      leaseToken: "lease-token",
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
    },
  };
  const workerRecord = {
    id: "worker-1",
    workspaceId: "workspace-1",
    name: "Remote sandbox",
    leaseSeconds: 3,
    capabilities: {
      roles: ["coder"],
      maxConcurrency: 1,
      sandbox: "container",
    },
  };
  const fetchImpl = async (url, options = {}) => {
    const route = new URL(url).pathname.replace(/^\/api\/worker/, "");
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({
      route,
      method: options.method || "GET",
      body,
    });
    if (route === "/me") return jsonResponse({ worker: workerRecord });
    if (route === "/heartbeat") return jsonResponse({ worker: workerRecord });
    if (route === "/signing-key") {
      return jsonResponse(
        {
          signingKey: {
            id: "signing-key-1",
            workerId: "worker-1",
            fingerprint: "a".repeat(64),
            createdAt: now.toISOString(),
            revokedAt: null,
          },
        },
        201,
      );
    }
    if (route === "/attestation/challenges") {
      return jsonResponse(
        {
          challenge: {
            id: "challenge-1",
            keyId: "signing-key-1",
            nonce: "n".repeat(43),
            protocolVersion: "tandem-sandbox-attestation/v1",
            createdAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 60_000).toISOString(),
          },
        },
        201,
      );
    }
    if (route === "/attestation") {
      return jsonResponse(
        {
          attestation: {
            id: "attestation-1",
            keyId: "signing-key-1",
            issuedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString(),
          },
        },
        201,
      );
    }
    if (route === "/tasks/claim") {
      claims += 1;
      return claims === 1 ? jsonResponse(claim, 201) : emptyResponse();
    }
    if (route.endsWith("/heartbeat")) {
      return jsonResponse({ attempt: { id: "attempt-1", status: "running" } });
    }
    if (route.endsWith("/complete")) {
      completions += 1;
      return jsonResponse({
        workflow: { id: "workflow-1", status: "running", progress: {} },
        replayed: completions > 1,
      });
    }
    if (route.endsWith("/fail")) {
      return jsonResponse({
        workflow: { id: "workflow-1", status: "failed", progress: {} },
      });
    }
    throw new Error(`Unexpected worker request: ${options.method} ${route}`);
  };
  return {
    calls,
    fetchImpl,
    runtime: {
      runtime: "docker",
      serverVersion: "27.0.0",
      imageId: `sha256:${"a".repeat(64)}`,
    },
    signingKey: generateWorkerSigningKeyPair(),
    config: {
      url: "http://worker.test/api/worker",
      token: "a".repeat(64),
      executor: "node",
      executorArgs: ["runner.mjs"],
      repository: "C:\\workspace",
      image: "example/node:22",
      roles: ["coder"],
      workflowId: null,
      sandboxRuntime: "docker",
      concurrency: 1,
      leaseSeconds: 3,
      pollIntervalMs: 100,
      heartbeatIntervalMs: 60_000,
      requestTimeoutMs: 5_000,
      taskTimeoutMs: 60_000,
      sandboxMemory: "512m",
      sandboxCpus: 1,
      sandboxPidsLimit: 128,
      sandboxTmpfsSize: "64m",
    },
  };
}

function waitUntilAbort(_milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    signal?.addEventListener("abort", resolve, { once: true });
  });
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function emptyResponse() {
  return new Response(null, { status: 204 });
}

async function waitFor(check, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Condition was not met within ${timeoutMs} ms.`);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const silentLogger = {
  info() {},
  error() {},
};
