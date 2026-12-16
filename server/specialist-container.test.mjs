import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  SpecialistContainerConfigError,
  buildSpecialistContainerArguments,
  createContainerSpecialistChild,
  resolveSpecialistExecution,
} from "./specialist-container.mjs";

const IMAGE_ID = `sha256:${"a".repeat(64)}`;

test("container specialist configuration fails closed", () => {
  assert.deepEqual(resolveSpecialistExecution({}), { execution: "process" });
  assert.throws(
    () =>
      resolveSpecialistExecution({
        TANDEM_SPECIALIST_EXECUTION: "container",
      }),
    (error) =>
      error instanceof SpecialistContainerConfigError &&
      /TANDEM_SPECIALIST_IMAGE/.test(error.message),
  );
  assert.throws(
    () =>
      resolveSpecialistExecution({
        TANDEM_SPECIALIST_EXECUTION: "container",
        TANDEM_SPECIALIST_RUNTIME: "firecracker",
        TANDEM_SPECIALIST_IMAGE: "tandem-specialist:local",
      }),
    (error) =>
      error instanceof SpecialistContainerConfigError &&
      /TANDEM_SPECIALIST_RUNTIME/.test(error.message),
  );
});

test("container specialist arguments are bounded and exclude provider secrets", () => {
  const config = resolveSpecialistExecution({
    TANDEM_SPECIALIST_EXECUTION: "container",
    TANDEM_SPECIALIST_RUNTIME: "podman",
    TANDEM_SPECIALIST_IMAGE: "tandem-specialist:local",
    TANDEM_SPECIALIST_MEMORY: "256m",
    TANDEM_SPECIALIST_CPUS: "1.5",
    TANDEM_SPECIALIST_PIDS_LIMIT: "64",
    TANDEM_SPECIALIST_TMPFS_SIZE: "32m",
  });
  const args = buildSpecialistContainerArguments({
    config,
    imageId: IMAGE_ID,
    role: "coder",
    containerName: "tandem-specialist-coder-test",
    env: {
      NODE_ENV: "test",
      TANDEM_WORKER_FAULT_ROLE: "coder",
      OPENAI_API_KEY: "must-not-cross",
      TANDEM_MODEL_API_KEY: "must-not-cross",
    },
  });

  assert.ok(args.includes("--network=none"));
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("--cap-drop=ALL"));
  assert.ok(args.includes("--pids-limit=64"));
  assert.ok(args.includes("--memory=256m"));
  assert.ok(args.includes("--cpus=1.5"));
  assert.ok(args.includes("--env=TANDEM_WORKER_TRANSPORT=stdio"));
  assert.ok(args.includes("--env=NODE_ENV=test"));
  assert.ok(args.includes("--env=TANDEM_WORKER_FAULT_ROLE=coder"));
  assert.ok(args.includes(IMAGE_ID));
  assert.equal(args.at(-2), "node");
  assert.equal(args.at(-1), "/app/server/agent-worker.mjs");
  assert.equal(args.some((value) => value.includes("OPENAI_API_KEY")), false);
  assert.equal(args.some((value) => value.includes("TANDEM_MODEL_API_KEY")), false);
});

test("container child uses JSON lines and force-removes on cancellation", async () => {
  const config = resolveSpecialistExecution({
    TANDEM_SPECIALIST_EXECUTION: "container",
    TANDEM_SPECIALIST_RUNTIME: "docker",
    TANDEM_SPECIALIST_IMAGE: "tandem-specialist:local",
  });
  const runtimeChildren = [];
  const cleanupCalls = [];
  let runArguments = null;

  const spawnImpl = (command, args) => {
    if (args[0] === "rm") {
      cleanupCalls.push([command, args]);
      return inertChild();
    }
    runArguments = args;
    const child = protocolChild();
    runtimeChildren.push(child);
    setImmediate(() => {
      child.stdout.write(
        `${JSON.stringify({ type: "ready", pid: 4242 })}\n`,
      );
    });
    return child;
  };

  const container = createContainerSpecialistChild({
    role: "researcher",
    config: /** @type {any} */ (config),
    parentEnv: process.env,
    dependencies: {
      inspectImage: async () => ({
        runtime: "docker",
        image: "tandem-specialist:local",
        imageId: IMAGE_ID,
      }),
      spawnImpl: /** @type {any} */ (spawnImpl),
    },
  });
  const [ready] = await once(container, "message");
  assert.deepEqual(ready, { type: "ready", pid: 4242 });
  assert.equal(container.connected, true);
  assert.equal(runArguments.includes(IMAGE_ID), true);

  const sent = new Promise((resolve) => {
    runtimeChildren[0].stdin.once("data", (chunk) => resolve(String(chunk)));
  });
  assert.equal(container.send({ type: "start", role: "researcher" }), true);
  assert.equal(
    await sent,
    '{"type":"start","role":"researcher"}\n',
  );

  container.kill();
  assert.deepEqual(cleanupCalls, [
    ["docker", ["rm", "--force", container.containerName]],
  ]);
  assert.equal(container.connected, false);
});

test(
  "agent worker supports the container JSON-lines protocol",
  { timeout: 5_000 },
  async (t) => {
    const child = spawn(
      process.execPath,
      [path.resolve("server/agent-worker.mjs")],
      {
        cwd: path.resolve("."),
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          TANDEM_WORKER_TRANSPORT: "stdio",
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });

    let buffer = "";
    const result = new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        buffer += String(chunk);
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const message = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          if (message.type === "ready") {
            child.stdin.write(
              `${JSON.stringify({
                type: "start",
                role: "researcher",
                messages: [{ role: "user", content: "Return a result." }],
                toolNames: [],
                model: {
                  provider: "compatible",
                  providerLabel: "stdio test",
                  model: "stdio-test",
                },
                timeoutMs: 2_000,
                maxModelRounds: 1,
                maxToolCalls: 0,
              })}\n`,
            );
          } else if (message.type === "model_request") {
            child.stdin.write(
              `${JSON.stringify({
                type: "model_response",
                requestId: message.requestId,
                response: {
                  message: {
                    role: "assistant",
                    content: "Stdio protocol result.",
                  },
                  finishReason: "stop",
                  usage: null,
                },
              })}\n`,
            );
          } else if (message.type === "result") {
            resolve(message);
          } else if (message.type === "error") {
            reject(new Error(message.error));
          }
          newline = buffer.indexOf("\n");
        }
      });
      child.once("error", reject);
    });

    assert.equal((await result).content, "Stdio protocol result.");
    child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
  },
);

test(
  "real container specialist executes and exits when an image is configured",
  {
    skip: !process.env.TANDEM_SPECIALIST_TEST_IMAGE,
    timeout: 30_000,
  },
  async (t) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", REAL_CONTAINER_PROBE],
      {
        cwd: path.resolve("."),
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr || stdout);
    assert.match(stdout, /container-specialist-ok/);
  },
);

const REAL_CONTAINER_PROBE = `
import { createWorker } from "./server/multi-agent-orchestrator.mjs";
const worker = createWorker("researcher", {
  env: {
    ...process.env,
    TANDEM_SPECIALIST_EXECUTION: "container",
    TANDEM_SPECIALIST_RUNTIME: process.env.TANDEM_SANDBOX_RUNTIME || "docker",
    TANDEM_SPECIALIST_IMAGE: process.env.TANDEM_SPECIALIST_TEST_IMAGE,
  },
  providerConfig: {
    configured: true,
    mode: "live",
    provider: "compatible",
    providerLabel: "Container test",
    endpoint: "https://container.test/v1/chat/completions",
    model: "container-test",
  },
  fetchImpl: async () => new Response(JSON.stringify({
    id: "container-completion",
    choices: [{
      index: 0,
      message: { role: "assistant", content: "container-specialist-ok" },
      finish_reason: "stop"
    }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
  }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  }),
  readyTimeoutMs: 10_000,
  specialistTimeoutMs: 10_000,
  modelTimeoutMs: 5_000
}, {
  execution: () => null,
  onToken: null,
  nextToolSequence: () => 1,
  model: "container-test",
  tools: []
});
await worker.ready;
const result = await worker.run({
  type: "start",
  role: "researcher",
  messages: [{ role: "user", content: "Return the probe result." }],
  toolNames: [],
  model: {
    provider: "compatible",
    providerLabel: "Container test",
    model: "container-test"
  },
  timeoutMs: 5_000,
  maxModelRounds: 1,
  maxToolCalls: 0
});
if (result.content !== "container-specialist-ok") {
  throw new Error("Unexpected container result.");
}
await worker.close();
process.stdout.write("container-specialist-ok\\n");
`;

function protocolChild() {
  const child = new EventEmitter();
  child.pid = 5151;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    child.exitCode = 0;
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit("close", 0, null));
    return true;
  };
  return child;
}

function inertChild() {
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
}
