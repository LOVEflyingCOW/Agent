import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseStartArgs, UsageError } from "../scripts/start-tandem/args.mjs";
import {
  analyzeComposeConfig,
  collectOllamaModels,
  findPublishedPort,
  inspectLocalOllamaModel,
  isSupportedNodeVersion,
  parseNodeVersion,
  parseOllamaModelReference,
} from "../scripts/start-tandem/checks.mjs";
import { inspectEnvironment } from "../scripts/start-tandem/preflight.mjs";
import {
  findMissingOllamaModels,
  ollamaHostSideBaseUrl,
  probeDistributedApi,
  probeNativeApi,
  probeOllamaService,
  probeTandemUi,
} from "../scripts/start-tandem/probes.mjs";
import {
  COMPOSE_PS_ARGS,
  COMPOSE_STOP_ARGS,
  COMPOSE_UP_ARGS,
  evaluateComposeHealth,
  parseComposePsOutput,
  runCli,
} from "../scripts/start-tandem/runner.mjs";
import { probeLocalPort } from "../scripts/start-tandem/system.mjs";
import { dockerImageRemediation } from "../scripts/start-tandem/preflight.mjs";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

test("startup arguments default to all and support check-only modes", () => {
  assert.deepEqual(parseStartArgs([]), {
    mode: "all",
    checkOnly: false,
    help: false,
  });
  assert.deepEqual(parseStartArgs(["--mode", "local", "--check"]), {
    mode: "local",
    checkOnly: true,
    help: false,
  });
  assert.deepEqual(parseStartArgs(["--mode=check"]), {
    mode: "all",
    checkOnly: true,
    help: false,
  });
  assert.throws(() => parseStartArgs(["--mode=watch"]), UsageError);
  assert.throws(() => parseStartArgs(["--unknown"]), UsageError);
});

test("Node version validation requires Node 24 or newer", () => {
  assert.deepEqual(parseNodeVersion("v24.18.0"), {
    major: 24,
    minor: 18,
    patch: 0,
  });
  assert.equal(isSupportedNodeVersion("v24.0.0"), true);
  assert.equal(isSupportedNodeVersion("v23.9.9"), false);
  assert.equal(isSupportedNodeVersion("not-a-version"), false);
});

test("Ollama references resolve to local manifest paths and reject unsafe segments", () => {
  const parsed = parseOllamaModelReference("qwen2.5-coder:3b");
  assert.equal(parsed.registry, "registry.ollama.ai");
  assert.equal(parsed.namespace, "library");
  assert.equal(parsed.name, "qwen2.5-coder");
  assert.equal(parsed.tag, "3b");
  assert.equal(
    parsed.manifestRelativePath,
    path.join(
      "manifests",
      "registry.ollama.ai",
      "library",
      "qwen2.5-coder",
      "3b",
    ),
  );

  const namespaced = parseOllamaModelReference(
    "registry.example.test/team/model:latest",
  );
  assert.equal(namespaced.registry, "registry.example.test");
  assert.equal(namespaced.namespace, "team");
  assert.throws(
    () => parseOllamaModelReference("../escape:latest"),
    /unsafe segment/,
  );
  assert.throws(
    () => parseOllamaModelReference(`model@sha256:${DIGEST_A}`),
    /uses a digest/,
  );
});

test("local Ollama manifests verify every referenced blob and its size", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-ollama-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reference = "qwen2.5-coder:3b";
  const manifestPath = path.join(
    root,
    "manifests",
    "registry.ollama.ai",
    "library",
    "qwen2.5-coder",
    "3b",
  );
  mkdirSync(path.dirname(manifestPath), { recursive: true });
  mkdirSync(path.join(root, "blobs"), { recursive: true });
  writeFileSync(path.join(root, "blobs", `sha256-${DIGEST_A}`), "12345");
  writeFileSync(path.join(root, "blobs", `sha256-${DIGEST_B}`), "1234567");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      config: { digest: `sha256:${DIGEST_A}`, size: 5 },
      layers: [{ digest: `sha256:${DIGEST_B}`, size: 7 }],
    }),
  );

  const valid = inspectLocalOllamaModel(root, reference);
  assert.equal(valid.ok, true);
  assert.equal(valid.filesChecked, 2);

  writeFileSync(path.join(root, "blobs", `sha256-${DIGEST_B}`), "short");
  const wrongSize = inspectLocalOllamaModel(root, reference);
  assert.equal(wrongSize.ok, false);
  assert.match(wrongSize.errors.join(" "), /expects 7/);

  rmSync(path.join(root, "blobs", `sha256-${DIGEST_A}`));
  const missingBlob = inspectLocalOllamaModel(root, reference);
  assert.equal(missingBlob.ok, false);
  assert.match(missingBlob.errors.join(" "), /missing its blob/);
});

test("role model collection deduplicates equivalent Ollama references", () => {
  const models = collectOllamaModels(
    {
      TANDEM_RESEARCHER_MODEL: "qwen2.5-coder:3b",
      TANDEM_CODER_MODEL: "library/qwen2.5-coder:3b",
      TANDEM_REVIEWER_MODEL: "qwen2.5-coder:7b",
    },
    {
      provider: "ollama",
      configured: true,
      model: "qwen2.5-coder:3b",
    },
  );
  assert.deepEqual(models, [
    { name: "qwen2.5-coder:3b", key: "qwen2.5-coder:3b" },
    { name: "qwen2.5-coder:7b", key: "qwen2.5-coder:7b" },
  ]);
});

test("Compose analysis includes sandbox allowlist images and published ports", () => {
  const digestImage = `node@sha256:${DIGEST_A}`;
  const analysis = analyzeComposeConfig({
    services: {
      postgres: {
        image: "pgvector/pgvector:pg16",
        healthcheck: { test: ["CMD", "true"] },
        restart: "unless-stopped",
      },
      bootstrap: {
        image: "tandem-distributed-runtime:local",
        restart: "no",
      },
      "api-a": {
        image: "tandem-distributed-runtime:local",
        ports: [{ target: 8787, published: "18787" }],
        environment: {
          TANDEM_MODEL_PROVIDER: "demo",
        },
        healthcheck: { test: ["CMD", "true"] },
        restart: "unless-stopped",
      },
      "sandbox-broker": {
        image: "tandem-distributed-runtime:local",
        environment: {
          TANDEM_SANDBOX_ALLOWED_IMAGES: digestImage,
        },
        healthcheck: { test: ["CMD", "true"] },
        restart: "unless-stopped",
      },
    },
  });

  assert.equal(analysis.apiPort, 18787);
  assert.ok(analysis.images.includes("tandem-distributed-runtime:local"));
  assert.ok(analysis.images.includes("pgvector/pgvector:pg16"));
  assert.ok(analysis.images.includes(digestImage));
  assert.equal(analysis.healthchecks["api-a"], true);
  assert.equal(analysis.healthchecks.bootstrap, undefined);
  assert.equal(
    analysis.errors.some((message) => message.includes("api-a provider")),
    false,
  );
  assert.equal(findPublishedPort({ services: { api: { ports: ["127.0.0.1:9000:8787"] } } }, "api", 8787), 9000);
  assert.equal(
    dockerImageRemediation([
      "tandem-distributed-runtime:local",
      "pgvector/pgvector:pg16",
    ]),
    "docker build -f Dockerfile.distributed -t tandem-distributed-runtime:local .\ndocker pull pgvector/pgvector:pg16",
  );
});

test("startup initializer treats explicit demo mode as valid configuration", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-preflight-demo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    TANDEM_MODEL_PROVIDER: "demo",
    HOST: "127.0.0.1",
    PORT: "65530",
  };
  const result = await inspectEnvironment({
    root,
    mode: "local",
    checkOnly: true,
    env,
    platform: "linux",
    fetchImpl: async () => {
      throw new Error("unexpected fetch");
    },
  });
  const providerCheck = result.checks.find(
    (check) => check.label === "Native model provider",
  );
  assert.equal(providerCheck?.status, "ok");
  assert.doesNotMatch(providerCheck.detail, /invalid/);
});

test("Compose startup arguments forbid builds and pulls while stop preserves volumes", () => {
  assert.deepEqual([...COMPOSE_UP_ARGS], [
    "compose",
    "up",
    "-d",
    "--no-build",
    "--pull",
    "never",
  ]);
  assert.deepEqual([...COMPOSE_PS_ARGS], [
    "compose",
    "ps",
    "--all",
    "--format",
    "json",
  ]);
  assert.deepEqual([...COMPOSE_STOP_ARGS], ["compose", "stop"]);
});

test("Compose ps parsing handles arrays and NDJSON and evaluates health", () => {
  const arrayEntries = parseComposePsOutput(
    JSON.stringify([
      { ID: "1", Service: "api-a", State: "running", Health: "healthy" },
      { ID: "2", Service: "postgres", State: "running", Health: "healthy" },
    ]),
  );
  assert.equal(arrayEntries.length, 2);
  assert.equal(arrayEntries[0].service, "api-a");

  const ndjsonEntries = parseComposePsOutput(
    [
      JSON.stringify({ ID: "3", Service: "api-a", State: "running" }),
      JSON.stringify({ ID: "4", Service: "postgres", State: "running" }),
    ].join("\n"),
  );
  assert.equal(ndjsonEntries.length, 2);

  const analysis = {
    longRunningServices: ["api-a", "postgres"],
    healthchecks: { "api-a": true, postgres: true },
  };
  assert.deepEqual(evaluateComposeHealth(arrayEntries, analysis), {
    ready: true,
    problems: [],
  });
  const unhealthy = evaluateComposeHealth(
    [
      { service: "api-a", state: "running", health: "starting" },
      { service: "postgres", state: "running", health: "healthy" },
    ],
    analysis,
  );
  assert.equal(unhealthy.ready, false);
  assert.match(unhealthy.problems.join(" "), /api-a health is starting/);
  const missing = evaluateComposeHealth([], analysis);
  assert.equal(missing.ready, false);
  assert.equal(missing.problems.length, 2);
});

test("Ollama probes use the tags API and compare normalized model names", async () => {
  const requestedUrls = [];
  const probe = await probeOllamaService("http://127.0.0.1:11434/v1", {
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      return responseJson(200, {
        models: [{ name: "qwen2.5-coder:3b" }],
      });
    },
  });
  assert.equal(probe.recognized, true);
  assert.deepEqual(probe.models, ["qwen2.5-coder:3b"]);
  assert.deepEqual(requestedUrls, ["http://127.0.0.1:11434/api/tags"]);
  assert.deepEqual(
    findMissingOllamaModels(probe.models, [
      { name: "qwen2.5-coder:3b", key: "qwen2.5-coder:3b" },
      { name: "qwen2.5-coder:7b", key: "qwen2.5-coder:7b" },
    ]),
    [{ name: "qwen2.5-coder:7b", key: "qwen2.5-coder:7b" }],
  );
  assert.equal(
    ollamaHostSideBaseUrl("http://host.docker.internal:11434/v1"),
    "http://127.0.0.1:11434/v1",
  );
});

test("native, UI, and distributed readiness probes recognize Tandem responses", async () => {
  const native = await probeNativeApi(8787, {
    fetchImpl: async (url) => {
      assert.equal(url, "http://127.0.0.1:8787/api/health/ready");
      return responseJson(200, {
        ok: true,
        status: "ready",
        persistence: "sqlite",
      });
    },
  });
  assert.equal(native.ready, true);

  const ui = await probeTandemUi(5173, {
    fetchImpl: async () =>
      responseText(
        200,
        "<title>Tandem Agent Workspace</title><script src=\"/@vite/client\"></script>",
      ),
  });
  assert.equal(ui.ready, true);

  const distributed = await probeDistributedApi(18787, {
    fetchImpl: async (url) => {
      assert.equal(url, "http://127.0.0.1:18787/readyz");
      return responseJson(200, {
        status: "ready",
        store: "postgres",
        schemaVersion: 6,
      });
    },
  });
  assert.equal(distributed.ready, true);
});

test("local port checks distinguish open and closed ports", async () => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  assert.equal((await probeLocalPort("127.0.0.1", port)).state, "open");
  server.close();
  await once(server, "close");
  assert.equal((await probeLocalPort("127.0.0.1", port)).state, "closed");
});

test("Vite proxy reads the native API port supplied by the launcher", async () => {
  const previous = process.env.TANDEM_DEV_API_PORT;
  process.env.TANDEM_DEV_API_PORT = "9123";
  try {
    const configModule = await import(`../vite.config.ts?api-port=${Date.now()}`);
    assert.equal(
      configModule.default.server.proxy["/api"],
      "http://127.0.0.1:9123",
    );
  } finally {
    if (previous === undefined) delete process.env.TANDEM_DEV_API_PORT;
    else process.env.TANDEM_DEV_API_PORT = previous;
  }
});

test("check-only CLI runs preflight without starting or installing anything", async () => {
  const io = captureIo();
  const environment = baseEnvironment({ mode: "all", checkOnly: true });
  let sideEffects = 0;
  const exitCode = await runCli({
    argv: ["--mode=check"],
    root: "C:\\repo",
    env: {},
    platform: "win32",
    io: io.io,
    inspectEnvironment: async () => environment,
    launchDetached: async () => {
      sideEffects += 1;
    },
    startManagedProcess: () => {
      sideEffects += 1;
      throw new Error("should not start");
    },
    runCommandAsync: async () => {
      sideEffects += 1;
      return { ok: true };
    },
  });
  assert.equal(exitCode, 0);
  assert.equal(sideEffects, 0);
  assert.match(io.text(), /Preflight passed\. No services were started/);
});

test("CLI help and usage errors return without side effects", async () => {
  const helpIo = captureIo();
  assert.equal(
    await runCli({ argv: ["--help"], io: helpIo.io }),
    0,
  );
  assert.match(helpIo.text(), /Usage: start-tandem\.cmd/);

  const errorIo = captureIo();
  assert.equal(
    await runCli({ argv: ["--mode=invalid"], io: errorIo.io }),
    2,
  );
  assert.match(errorIo.text(), /Unknown mode/);
});

test("launcher starts verified services and passes the API port to Vite", async () => {
  const io = captureIo();
  const calls = [];
  const records = [];
  const waited = [];
  const environment = baseEnvironment({ mode: "all" });
  environment.notes = ["Verified configuration note."];
  const env = { TANDEM_MODEL_PROVIDER: "ollama" };
  const exitCode = await runCli({
    argv: ["--mode=all"],
    root: "C:\\repo",
    env,
    platform: "win32",
    nodeExecutable: "C:\\node.exe",
    io: io.io,
    inspectEnvironment: async () => environment,
    runCommandAsync: async (command, args, options) => {
      calls.push({ kind: "command", command, args: [...args], options });
      if (args[0] === "compose" && args[1] === "up") {
        return commandResult(0);
      }
      if (args[0] === "compose" && args[1] === "ps") {
        return commandResult(
          0,
          JSON.stringify([
            {
              ID: "container-1",
              Service: "api-a",
              State: "running",
              Health: "healthy",
            },
          ]),
        );
      }
      return commandResult(0);
    },
    startManagedProcess: (options) => {
      calls.push({ kind: "process", options });
      const record = {
        name: options.name,
        detached: Boolean(options.detached),
        isRunning: () => true,
        done: new Promise(() => {}),
      };
      records.push(record);
      return record;
    },
    stopManagedProcess: async () => true,
    pollUntil: async (operation) => operation(),
    probeOllamaService: async () => ({
      recognized: true,
      models: ["qwen2.5-coder:3b"],
    }),
    probeDistributedApi: async () => ({ ready: true, status: 200 }),
    probeNativeApi: async () => ({ ready: true, status: 200 }),
    probeTandemUi: async () => ({ ready: true, status: 200 }),
    verifyOllamaServices: async () => [],
    waitForManagedProcesses: async (managed) => {
      waited.push(...managed);
    },
  });

  assert.equal(exitCode, 0);
  const composeUp = calls.find(
    (call) =>
      call.kind === "command" &&
      call.args[0] === "compose" &&
      call.args[1] === "up",
  );
  assert.deepEqual(composeUp.args, [...COMPOSE_UP_ARGS]);
  assert.equal(
    calls.some(
      (call) =>
        call.kind === "command" &&
        call.args[0] === "compose" &&
        call.args[1] === "stop",
    ),
    false,
  );

  const processes = calls
    .filter((call) => call.kind === "process")
    .map((call) => call.options);
  const ollama = processes.find((entry) => entry.name === "ollama:11434");
  assert.equal(ollama.detached, true);
  assert.equal(ollama.env.OLLAMA_MODELS, "C:\\models");
  assert.equal(ollama.env.OLLAMA_HOST, "127.0.0.1:11434");
  const api = processes.find((entry) => entry.name === "api");
  assert.equal(api.command, "C:\\node.exe");
  assert.match(api.args[0].replaceAll("\\", "/"), /\/server\/index\.mjs$/);
  const vite = processes.find((entry) => entry.name === "vite");
  assert.equal(vite.env.TANDEM_DEV_API_PORT, "9123");
  assert.deepEqual(
    waited.map((record) => record.name),
    ["api", "vite"],
  );
  assert.match(io.text(), /Workspace UI: http:\/\/127\.0\.0\.1:5173/);
  assert.match(io.text(), /Distributed API: http:\/\/127\.0\.0\.1:18787/);
  assert.match(io.text(), /Detached background services: ollama:11434/);
  assert.equal(io.text().match(/Verified configuration note\./g)?.length, 1);
});

test("CLI does not wait when only detached background providers were started", async () => {
  const io = captureIo();
  const environment = baseEnvironment({ mode: "local" });
  environment.native.apiReuse = true;
  environment.native.uiReuse = true;
  let waitCalls = 0;

  const exitCode = await runCli({
    argv: ["--mode=local"],
    root: "C:\\repo",
    env: {},
    platform: "win32",
    io: io.io,
    inspectEnvironment: async () => environment,
    startManagedProcess: (options) => {
      assert.equal(options.name, "ollama:11434");
      assert.equal(options.detached, true);
      return {
        name: options.name,
        detached: true,
        isRunning: () => true,
        done: new Promise(() => {}),
      };
    },
    pollUntil: async (operation) => operation(),
    probeOllamaService: async () => ({
      recognized: true,
      models: ["qwen2.5-coder:3b"],
    }),
    verifyOllamaServices: async () => [],
    waitForManagedProcesses: async () => {
      waitCalls += 1;
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(waitCalls, 0);
  assert.match(io.text(), /Native API: http:\/\/127\.0\.0\.1:9123 \(reused\)/);
  assert.match(io.text(), /Detached background services: ollama:11434/);
});

test("preflight failure stops before Docker, providers, Compose, or native services start", async () => {
  const io = captureIo();
  const environment = baseEnvironment({ mode: "all" });
  environment.issues = [{ message: "Missing required image.", fix: "Pull it manually." }];
  environment.distributed.needsEngineStart = true;
  let sideEffects = 0;
  const exitCode = await runCli({
    argv: ["--mode=all"],
    root: "C:\\repo",
    env: {},
    platform: "win32",
    io: io.io,
    inspectEnvironment: async () => environment,
    launchDetached: async () => {
      sideEffects += 1;
    },
    runCommandAsync: async () => {
      sideEffects += 1;
      return { ok: true };
    },
    startManagedProcess: () => {
      sideEffects += 1;
      throw new Error("should not start");
    },
  });
  assert.equal(exitCode, 1);
  assert.equal(sideEffects, 0);
  assert.match(io.text(), /Missing required image/);
  assert.match(io.text(), /Nothing was started/);
});

test("Compose startup failure stops providers it launched and restores the prior stack", async () => {
  const io = captureIo();
  const environment = baseEnvironment({ mode: "all" });
  const commandCalls = [];
  const stopped = [];
  let providerRecord;
  const exitCode = await runCli({
    argv: ["--mode=all"],
    root: "C:\\repo",
    env: {},
    platform: "win32",
    io: io.io,
    inspectEnvironment: async () => environment,
    startManagedProcess: (options) => {
      providerRecord = {
        name: options.name,
        isRunning: () => true,
        done: new Promise(() => {}),
      };
      return providerRecord;
    },
    stopManagedProcess: async (record) => {
      stopped.push(record);
      return true;
    },
    pollUntil: async (operation) => operation(),
    probeOllamaService: async () => ({
      recognized: true,
      models: ["qwen2.5-coder:3b"],
    }),
    runCommandAsync: async (command, args) => {
      commandCalls.push([...args]);
      if (args[1] === "up") {
        return {
          ok: false,
          code: 1,
          stdout: "",
          stderr: "compose up failed",
        };
      }
      return commandResult(0);
    },
  });

  assert.equal(exitCode, 1);
  assert.ok(
    commandCalls.some(
      (args) => JSON.stringify(args) === JSON.stringify([...COMPOSE_STOP_ARGS]),
    ),
  );
  assert.deepEqual(stopped, [providerRecord]);
  assert.match(io.text(), /Docker Compose could not start the stack/);
});

test("Ctrl+C during compose startup leaves Compose running while stopping owned providers", async () => {
  const io = captureIo();
  const environment = baseEnvironment({ mode: "all" });
  const controller = new AbortController();
  const commandCalls = [];
  let stopCount = 0;
  const exitCode = await runCli({
    argv: ["--mode=all"],
    root: "C:\\repo",
    env: {},
    platform: "win32",
    signal: controller.signal,
    io: io.io,
    inspectEnvironment: async () => environment,
    startManagedProcess: (options) => ({
      name: options.name,
      isRunning: () => true,
      done: new Promise(() => {}),
    }),
    stopManagedProcess: async () => {
      stopCount += 1;
      return true;
    },
    pollUntil: async (operation) => operation(),
    probeOllamaService: async () => ({
      recognized: true,
      models: ["qwen2.5-coder:3b"],
    }),
    runCommandAsync: async (command, args) => {
      commandCalls.push([...args]);
      if (args[1] === "up") {
        controller.abort();
        return { ...commandResult(null), aborted: true };
      }
      return commandResult(0);
    },
  });

  assert.equal(exitCode, 130);
  assert.equal(stopCount, 1);
  assert.equal(
    commandCalls.some((args) => args[1] === "stop"),
    false,
  );
  assert.match(io.text(), /Compose containers were left running/);
});

test("a stopped Docker engine is started, rechecked, and left running after startup", async () => {
  const io = captureIo();
  const initial = baseEnvironment({ mode: "distributed" });
  initial.distributed.needsEngineStart = true;
  initial.distributed.engineRunning = false;
  initial.distributed.stackReuse = false;
  const refreshed = baseEnvironment({ mode: "distributed" });
  refreshed.distributed.needsEngineStart = false;
  refreshed.distributed.stackReuse = true;

  let inspections = 0;
  const launched = [];
  let stopRequests = 0;
  const exitCode = await runCli({
    argv: ["--mode=distributed"],
    root: "C:\\repo",
    env: {},
    platform: "win32",
    io: io.io,
    inspectEnvironment: async () => {
      inspections += 1;
      return inspections === 1 ? initial : refreshed;
    },
    launchDetached: async (command, args) => {
      launched.push({ command, args });
      return 1234;
    },
    runCommandAsync: async (command, args) => {
      if (args[0] === "info") return commandResult(0, "29.3.1\n");
      if (args[1] === "ps") {
        return commandResult(
          0,
          JSON.stringify([
            {
              ID: "container-1",
              Service: "api-a",
              State: "running",
              Health: "healthy",
            },
          ]),
        );
      }
      if (args[1] === "stop") stopRequests += 1;
      return commandResult(0);
    },
    pollUntil: async (operation) => operation(),
    probeDistributedApi: async () => ({ ready: true, status: 200 }),
  });

  assert.equal(exitCode, 0);
  assert.equal(inspections, 2);
  assert.equal(launched.length, 1);
  assert.match(launched[0].command, /Docker Desktop/i);
  assert.equal(stopRequests, 0);
  assert.match(io.text(), /Compose services continue in the background/);
});

function baseEnvironment({ mode, checkOnly = false }) {
  const nativeEnabled = mode === "all" || mode === "local";
  const distributedEnabled = mode === "all" || mode === "distributed";
  const ollamaServices =
    mode === "distributed"
      ? []
      : [
          {
            origin: "http://127.0.0.1:11434",
            baseUrl: "http://127.0.0.1:11434/v1",
            host: "127.0.0.1",
            port: 11434,
            labels: ["native API"],
            models: [
              { name: "qwen2.5-coder:3b", key: "qwen2.5-coder:3b" },
            ],
            needsStart: true,
            executable: "C:\\Ollama\\ollama.exe",
            modelsRoot: "C:\\models",
          },
        ];
  return {
    mode,
    checkOnly,
    root: "C:\\repo",
    envPath: "C:\\repo\\.env",
    checks: [],
    issues: [],
    notes: [],
    native: {
      enabled: nativeEnabled,
      host: "127.0.0.1",
      port: 9123,
      portText: "9123",
      uiPort: 5173,
      provider: null,
      apiReuse: false,
      uiReuse: false,
      apiUrl: "http://127.0.0.1:9123",
      uiUrl: "http://127.0.0.1:5173",
    },
    distributed: {
      enabled: distributedEnabled,
      dockerCli: "C:\\Docker\\docker.exe",
      dockerDesktopExecutable: "C:\\Docker\\Docker Desktop.exe",
      engineRunning: true,
      engineVersion: "29.3.1",
      needsEngineStart: false,
      composeConfig: null,
      analysis: {
        ok: true,
        errors: [],
        images: ["tandem-distributed-runtime:local"],
        apiPort: 18787,
        services: ["api-a"],
        longRunningServices: ["api-a"],
        healthchecks: { "api-a": true },
        provider: null,
      },
      hostPort: 18787,
      apiUrl: "http://127.0.0.1:18787/readyz",
      stackReuse: false,
      imagesVerified: true,
      missingImages: [],
    },
    ollama: {
      services: ollamaServices,
      requiredBy: nativeEnabled ? ["native API"] : [],
    },
  };
}

function responseJson(status, body) {
  return responseText(status, JSON.stringify(body));
}

function responseText(status, text) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => text,
  };
}

function commandResult(code, stdout = "", stderr = "") {
  return {
    ok: code === 0,
    code,
    signal: null,
    stdout,
    stderr,
    error: null,
    timedOut: false,
    aborted: false,
  };
}

function captureIo() {
  const lines = [];
  return {
    lines,
    io: {
      log(message) {
        lines.push(String(message));
      },
    },
    text() {
      return lines.join("\n");
    },
  };
}
