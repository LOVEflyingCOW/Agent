import assert from "node:assert/strict";
import test from "node:test";
import {
  createWorker,
  workerEnvironment,
} from "./multi-agent-orchestrator.mjs";

test("worker environment uses an explicit allowlist and excludes secrets", () => {
  const environment = workerEnvironment({
    PATH: "C:\\Windows\\System32",
    SystemRoot: "C:\\Windows",
    NODE_ENV: "test",
    TANDEM_WORKER_FAULT_ROLE: "coder",
    OPENAI_API_KEY: "must-not-cross",
    TANDEM_MODEL_API_KEY: "must-not-cross",
    TANDEM_MODEL_BASE_URL: "https://private.example.invalid",
    GITHUB_TOKEN: "must-not-cross",
    AWS_SECRET_ACCESS_KEY: "must-not-cross",
    DATABASE_URL: "postgres://private",
  });

  assert.deepEqual(environment, {
    PATH: "C:\\Windows\\System32",
    SystemRoot: "C:\\Windows",
    NODE_ENV: "test",
    TANDEM_WORKER_FAULT_ROLE: "coder",
  });
});

test("a completed specialist stays alive until the parent shuts it down", async (t) => {
  const worker = createWorker(
    "researcher",
    {
      env: process.env,
      providerConfig: {
        configured: true,
        mode: "live",
        provider: "compatible",
        providerLabel: "Lifecycle test",
        model: "lifecycle-test",
        baseUrl: "http://lifecycle.invalid/v1",
        endpoint: "http://lifecycle.invalid/v1/chat/completions",
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: "lifecycle-completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Lifecycle result.",
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 1,
              completion_tokens: 2,
              total_tokens: 3,
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      modelTimeoutMs: 5_000,
      readyTimeoutMs: 5_000,
      specialistTimeoutMs: 5_000,
    },
    {
      execution: () => null,
      onToken: null,
      nextToolSequence: () => 1,
      model: "lifecycle-test",
      tools: [],
    },
  );
  t.after(async () => {
    await worker.close().catch(() => {});
  });

  await worker.ready;
  const result = await worker.run({
    type: "start",
    role: "researcher",
    messages: [
      {
        role: "user",
        content: "Return a lifecycle result.",
      },
    ],
    toolNames: [],
    model: {
      provider: "compatible",
      providerLabel: "Lifecycle test",
      model: "lifecycle-test",
    },
    timeoutMs: 5_000,
    maxModelRounds: 1,
    maxToolCalls: 0,
  });

  assert.equal(result.content, "Lifecycle result.");
  await delay(75);
  assert.equal(worker.child.exitCode, null);
  assert.equal(worker.child.signalCode, null);

  await worker.close();
  assert.notEqual(worker.child.exitCode, null);
});

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
