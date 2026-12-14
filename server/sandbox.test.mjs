import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  SandboxExecutionError,
  SandboxUnavailableError,
  buildSandboxArguments,
  normalizeSandboxOptions,
  parseExecutorResult,
  runSandboxedTask,
} from "./sandbox.mjs";

test("sandbox arguments enforce a fail-closed container policy", (t) => {
  const repository = createRepository(t);
  const args = buildSandboxArguments({
    runtime: "docker",
    repositoryPath: repository,
    image: "example/node:22",
    command: ["node", "runner.mjs", "--job", "1"],
    containerName: "tandem-test",
    timeoutMs: 1_000,
    memory: "256m",
    cpus: 1.5,
    pidsLimit: 64,
    tmpfsSize: "32m",
  });

  assert.deepEqual(args, [
    "run",
    "--rm",
    "--init",
    "--pull=never",
    "--name",
    "tandem-test",
    "--interactive",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=64",
    "--memory=256m",
    "--memory-swap",
    "256m",
    "--cpus=1.5",
    "--ulimit=nofile=1024:1024",
    "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=32m",
    "--mount",
    `type=bind,source=${repository.replaceAll("\\", "/")},target=/workspace,readonly`,
    "--workdir=/workspace",
    "--user=65534:65534",
    "--env=HOME=/tmp",
    "--env=NO_COLOR=1",
    "example/node:22",
    "node",
    "runner.mjs",
    "--job",
    "1",
  ]);
});

test("sandbox option validation rejects unsafe boundaries", (t) => {
  const repository = createRepository(t);
  const base = {
    runtime: "docker",
    repositoryPath: repository,
    image: "example/node:22",
    command: ["node", "runner.mjs"],
    containerName: "tandem-safe",
  };

  assert.throws(
    () => normalizeSandboxOptions({ ...base, network: true }),
    (error) => error instanceof SandboxExecutionError,
  );
  assert.throws(
    () => normalizeSandboxOptions({ ...base, image: "--privileged" }),
    (error) => error instanceof SandboxExecutionError,
  );
  assert.throws(
    () =>
      normalizeSandboxOptions({
        ...base,
        repositoryPath: "relative/repository",
      }),
    (error) => error instanceof SandboxExecutionError,
  );
  assert.throws(
    () =>
      normalizeSandboxOptions({
        ...base,
        command: [],
      }),
    (error) => error instanceof SandboxExecutionError,
  );
});

test("sandbox execution fails closed when no container runtime is usable", async (t) => {
  const repository = createRepository(t);
  let spawnCalled = false;
  await assert.rejects(
    runSandboxedTask(
      {
        repositoryPath: repository,
        image: "example/node:22",
        command: ["node", "runner.mjs"],
      },
      {
        execFileImpl: async () => {
          throw new Error("container runtime missing");
        },
        spawnImpl: () => {
          spawnCalled = true;
          throw new Error("spawn must not be reached");
        },
      },
    ),
    (error) =>
      error instanceof SandboxUnavailableError &&
      error.code === "SANDBOX_UNAVAILABLE",
  );
  assert.equal(spawnCalled, false);
});

test("sandbox execution captures stdin, stdout, and a successful exit", async (t) => {
  const repository = createRepository(t);
  const runtimeCalls = [];
  const child = createMockChild({
    stdout: '{"summary":"sandboxed"}\n',
    stderr: "worker ready\n",
    exitCode: 0,
  });

  const result = await runSandboxedTask(
    {
      runtime: "docker",
      repositoryPath: repository,
      image: "example/node:22",
      command: ["node", "runner.mjs"],
      containerName: "tandem-success",
      input: { task: "verify", count: 2 },
    },
    {
      spawnImpl: () => child,
      execFileImpl: async (...args) => {
        runtimeCalls.push(args);
      },
    },
  );

  assert.deepEqual(child.inputValues, [
    '{"task":"verify","count":2}\n',
  ]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '{"summary":"sandboxed"}\n');
  assert.equal(result.stderr, "worker ready\n");
  assert.deepEqual(parseExecutorResult(result.stdout), {
    summary: "sandboxed",
  });
  assert.deepEqual(runtimeCalls, []);
});

test("sandbox failures return bounded diagnostics and force cleanup", async (t) => {
  const repository = createRepository(t);
  const runtimeCalls = [];
  const child = createMockChild({
    stdout: "partial output\n",
    stderr: "runner failed\n",
    exitCode: 17,
  });

  await assert.rejects(
    runSandboxedTask(
      {
        runtime: "docker",
        repositoryPath: repository,
        image: "example/node:22",
        command: ["node", "runner.mjs"],
        containerName: "tandem-failure",
        input: { task: "verify" },
      },
      {
        spawnImpl: () => child,
        execFileImpl: async (...args) => {
          runtimeCalls.push(args);
        },
      },
    ),
    (error) =>
      error instanceof SandboxExecutionError &&
      error.details.code === 17 &&
      error.details.stdout === "partial output\n" &&
      error.details.stderr === "runner failed\n",
  );

  assert.deepEqual(runtimeCalls, [
    [
      "docker",
      ["rm", "--force", "tandem-failure"],
      {
        shell: false,
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
    ],
  ]);
});

test("sandbox cancellation terminates the child and removes the container", async (t) => {
  const repository = createRepository(t);
  const controller = new AbortController();
  const runtimeCalls = [];
  let child;
  child = createMockChild({
    stdout: "",
    stderr: "",
    exitCode: null,
    closeSignal: "SIGTERM",
    closeOnKill: true,
  });

  await assert.rejects(
    runSandboxedTask(
      {
        runtime: "docker",
        repositoryPath: repository,
        image: "example/node:22",
        command: ["node", "runner.mjs"],
        containerName: "tandem-cancelled",
        input: { task: "long-running" },
        signal: controller.signal,
      },
      {
        spawnImpl: () => {
          setImmediate(() => controller.abort());
          return child;
        },
        execFileImpl: async (...args) => {
          runtimeCalls.push(args);
        },
      },
    ),
    (error) =>
      error instanceof Error &&
      error.name === "AbortError" &&
      error.details.signal === "SIGTERM",
  );

  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  assert.equal(runtimeCalls.length, 1);
  assert.deepEqual(runtimeCalls[0][1], [
    "rm",
    "--force",
    "tandem-cancelled",
  ]);
});

test(
  "sandbox executes a real container lifecycle when an image is configured",
  {
    skip: !process.env.TANDEM_SANDBOX_TEST_IMAGE,
  },
  async (t) => {
    const repository = createRepository(t);
    const result = await runSandboxedTask({
      runtime: process.env.TANDEM_SANDBOX_RUNTIME || "docker",
      repositoryPath: repository,
      image: process.env.TANDEM_SANDBOX_TEST_IMAGE,
      command: [
        "node",
        "-e",
        "process.stdout.write(JSON.stringify({ok:true}))",
      ],
      timeoutMs: 30_000,
      input: { probe: "real-container" },
    });

    assert.deepEqual(parseExecutorResult(result.stdout), { ok: true });
  },
);

test("executor output normalization always returns an object", () => {
  assert.deepEqual(parseExecutorResult('{"summary":"ok"}'), { summary: "ok" });
  assert.deepEqual(parseExecutorResult("[1,2,3]"), { output: [1, 2, 3] });
  assert.deepEqual(parseExecutorResult("42"), { output: 42 });
  assert.deepEqual(parseExecutorResult("plain text"), { output: "plain text" });
  assert.deepEqual(parseExecutorResult(""), {});
});

function createRepository(t) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tandem-sandbox-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function createMockChild({
  stdout = "",
  stderr = "",
  exitCode = 0,
  closeSignal = null,
  closeOnKill = false,
}) {
  const child = new EventEmitter();
  const inputValues = [];
  const killSignals = [];
  let closed = false;

  child.pid = 4242;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = {
    end(value) {
      inputValues.push(value);
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      setImmediate(() => close(exitCode, closeSignal));
    },
  };
  child.kill = (signalName) => {
    killSignals.push(signalName);
    if (closeOnKill) {
      setImmediate(() => close(null, signalName));
    }
    return true;
  };
  child.inputValues = inputValues;
  child.killSignals = killSignals;

  function close(code, signalName) {
    if (closed) return;
    closed = true;
    child.stdout.end();
    child.stderr.end();
    child.emit("close", code, signalName);
  }

  return child;
}
