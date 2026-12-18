import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { promisify } from "node:util";
import {
  SandboxExecutionError,
  SandboxUnavailableError,
  buildSandboxArguments,
  inspectSandboxImage,
  normalizeSandboxOptions,
  parseExecutorResult,
  runSandboxedTask,
} from "./sandbox.mjs";

const execFileAsync = promisify(execFileCallback);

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
    "--user=65534:65534",
    "--env=HOME=/tmp",
    "--env=NO_COLOR=1",
    "--workdir=/workspace",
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
  assert.throws(
    () =>
      normalizeSandboxOptions({
        ...base,
        volumeName: "tandem-test-volume",
        volumeSubpath: "jobs/test",
      }),
    (error) => error instanceof SandboxExecutionError,
  );
  assert.throws(
    () =>
      normalizeSandboxOptions({
        ...base,
        repositoryPath: undefined,
        volumeName: "tandem-test-volume",
      }),
    (error) => error instanceof SandboxExecutionError,
  );
  assert.throws(
    () =>
      normalizeSandboxOptions({
        ...base,
        repositoryPath: undefined,
        volumeName: "tandem-test-volume",
        volumeSubpath: "../escape",
      }),
    (error) => error instanceof SandboxExecutionError,
  );
});

test("named-volume mounts use an explicit volume subpath", () => {
  const args = buildSandboxArguments({
    runtime: "docker",
    volumeName: "tandem-sandbox-work",
    volumeSubpath: "jobs/job-1",
    image: "example/node:22",
    command: ["node", "runner.mjs"],
    containerName: "tandem-volume",
    readOnly: false,
  });
  const mountIndex = args.indexOf("--mount");
  assert.equal(
    args[mountIndex + 1],
    "type=volume,source=tandem-sandbox-work,target=/workspace," +
      "volume-subpath=jobs/job-1",
  );
  assert.equal(args.includes("--workdir=/workspace"), false);
  assert.equal(args.includes("--entrypoint=/bin/sh"), true);
  assert.deepEqual(args.slice(-5), [
    "-c",
    'cd /workspace && exec "$@"',
    "tandem-sandbox",
    "node",
    "runner.mjs",
  ]);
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
  let childEnvironment = null;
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
      spawnImpl: (_command, _args, options) => {
        childEnvironment = options.env;
        return child;
      },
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
  assert.equal(childEnvironment.APPDATA, process.env.APPDATA);
  assert.equal(childEnvironment.LOCALAPPDATA, process.env.LOCALAPPDATA);
  assert.equal(childEnvironment.CONTAINER_HOST, process.env.CONTAINER_HOST);
  assert.deepEqual(parseExecutorResult(result.stdout), {
    summary: "sandboxed",
  });
  assert.deepEqual(runtimeCalls, []);
});

test("sandbox image inspection normalizes Docker and Podman IDs", async () => {
  const digest = "b".repeat(64);
  const runner = async () => ({ stdout: `${digest}\n` });
  const result = await inspectSandboxImage(
    {
      runtime: "podman",
      image: "node:24-slim",
    },
    {
      execFileImpl: runner,
    },
  );

  assert.equal(result.imageId, `sha256:${digest}`);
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

test(
  "sandbox executes against a real named-volume subpath",
  {
    skip: !process.env.TANDEM_SANDBOX_TEST_IMAGE,
  },
  async (t) => {
    const runtime = process.env.TANDEM_SANDBOX_RUNTIME || "docker";
    const image = process.env.TANDEM_SANDBOX_TEST_IMAGE;
    const volumeName = `tandem-sandbox-test-${randomUUID().slice(0, 12)}`;
    const volumeSubpath = `jobs/${randomUUID()}`;
    t.after(async () => {
      await docker(runtime, ["volume", "rm", "--force", volumeName]).catch(
        () => {},
      );
    });
    await docker(runtime, ["volume", "create", volumeName]);
    await docker(runtime, [
      "run",
      "--rm",
      "--pull=never",
      "--mount",
      `type=volume,source=${volumeName},target=/volume`,
      image,
      "node",
      "-e",
      [
        `const target = "/volume/${volumeSubpath}"`,
        'require("node:fs").mkdirSync(target, { recursive: true })',
        'require("node:fs").chownSync(target, 65534, 65534)',
      ].join(";"),
    ]);

    const result = await runSandboxedTask({
      runtime,
      volumeName,
      volumeSubpath,
      image,
      command: [
        "node",
        "-e",
        "require('node:fs').writeFileSync('/workspace/probe.txt', 'named-volume-ok')",
      ],
      timeoutMs: 30_000,
      readOnly: false,
    });
    assert.equal(result.exitCode, 0);

    const inspection = await docker(runtime, [
      "run",
      "--rm",
      "--pull=never",
      "--mount",
      `type=volume,source=${volumeName},target=/volume,readonly`,
      image,
      "node",
      "-e",
      `process.stdout.write(require("node:fs").readFileSync("/volume/${volumeSubpath}/probe.txt", "utf8"))`,
    ]);
    assert.equal(inspection.stdout, "named-volume-ok");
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

function docker(runtime, args) {
  return execFileAsync(runtime, args, {
    shell: false,
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
}
