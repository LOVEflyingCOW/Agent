import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendBounded,
  delay,
  findFreePort,
  randomHex,
  readCookie,
  waitFor,
} from "./utils.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");

export async function startTandem(providerBaseUrl, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-sse-capacity-"));
  const dataDirectory = path.join(root, "data");
  mkdirSync(dataDirectory, { recursive: true });
  const port = await findFreePort();
  const child = spawn(process.execPath, ["server/index.mjs"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      NODE_ENV: "production",
      TANDEM_MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      TANDEM_MODEL_PROVIDER: "compatible",
      TANDEM_MODEL: options.model || "sse-capacity-model",
      TANDEM_MODEL_BASE_URL: providerBaseUrl,
      TANDEM_DATA_DIR: dataDirectory,
      TANDEM_RATE_LIMIT_DISABLED: "1",
      TANDEM_LISTEN_BACKLOG: String(options.listenBacklog || 8192),
      ...(options.admissionChatCapacity
        ? {
            TANDEM_ADMISSION_CHAT_CAPACITY: String(
              options.admissionChatCapacity,
            ),
          }
        : {}),
      TANDEM_LOG_REQUESTS: "0",
      TANDEM_HOUSEKEEPING_INTERVAL_MS: "86400000",
      TANDEM_SHUTDOWN_TIMEOUT_MS: "5000",
      TANDEM_MODEL_TIMEOUT_MS: "30000",
      TANDEM_SPECIALIST_TIMEOUT_MS: "60000",
      TANDEM_WORKER_READY_TIMEOUT_MS: "10000",
      TANDEM_MAX_MODEL_ROUNDS: "3",
      TANDEM_MAX_TOOL_CALLS: "4",
      ...(options.maxBufferedBytes
        ? {
            TANDEM_SSE_MAX_BUFFERED_BYTES: String(options.maxBufferedBytes),
          }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const logs = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => appendBounded(logs, chunk));
  child.stderr.on("data", (chunk) => appendBounded(logs, chunk));

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Tandem exited during startup (${child.exitCode}).\n${logs.join("")}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/api/health/ready`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        return {
          root,
          dataDirectory,
          baseUrl,
          port,
          child,
          logs,
        };
      }
    } catch {
      // The listener is still starting.
    }
    await delay(100);
  }
  throw new Error(
    `Tandem did not become ready within 30 seconds.\n${logs.join("")}`,
  );
}

export async function bootstrapWorkspace(target) {
  const email = `sse-${Date.now()}-${process.pid}@example.test`;
  const registration = await fetch(`${target.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      displayName: "SSE Capacity Owner",
      password: "correct horse battery staple",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (registration.status !== 201) {
    throw new Error(
      `Registration failed: ${registration.status} ${await registration.text()}`,
    );
  }
  const setCookies = registration.headers.getSetCookie?.() || [];
  const session = readCookie(setCookies, "tandem_session");
  const csrf = readCookie(setCookies, "tandem_csrf");
  if (!session || !csrf) {
    throw new Error("Session cookies are missing from registration.");
  }

  const workspaceId = `sse-${randomHex(24)}`;
  const workspaceResponse = await fetch(`${target.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      Cookie: `tandem_session=${session}`,
      "x-csrf-token": csrf,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: workspaceId,
      name: "SSE Capacity Workspace",
      state: workspaceState(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (workspaceResponse.status !== 201) {
    throw new Error(
      `Workspace creation failed: ${workspaceResponse.status} ${await workspaceResponse.text()}`,
    );
  }
  const workspace = await workspaceResponse.json();
  return {
    email,
    cookie: `tandem_session=${session}`,
    csrf,
    workspaceId,
    repositoryKey: workspace.repositoryKey,
  };
}

export function chatHeaders(target, bootstrap) {
  return {
    Cookie: bootstrap.cookie,
    "x-csrf-token": bootstrap.csrf,
    "x-workspace-id": bootstrap.workspaceId,
    "Content-Type": "application/json",
  };
}

export function chatPayload(conversationId, extra = {}) {
  return {
    conversationId,
    message:
      extra.message ||
      "Run the process-isolated specialist chain and stream the answer.",
    attachments: [],
    history: [],
    knowledge: [],
    options: {
      agentMode: "team",
      contextMode: "workspace",
      ...(extra.options || {}),
    },
    settings: {
      memory: false,
      citations: false,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

export function workloadChatPayload(configuration, conversationId) {
  if (configuration.workloadMode === "solo") {
    return chatPayload(conversationId, {
      message:
        "TANDEM_BENCHMARK_STREAM_ONLY maintain one long-lived token stream without specialist processes.",
      options: {
        agentMode: "solo",
        contextMode: "none",
      },
    });
  }
  return chatPayload(conversationId);
}

export function benchmarkDagPayload(conversationId, message) {
  return chatPayload(conversationId, {
    message,
    options: {
      taskGraph: {
        key: "capacity-cancel-dag",
        name: "Parallel specialist cancellation benchmark",
        maxConcurrency: 4,
        nodes: [
          { key: "research", role: "researcher", title: "Research" },
          {
            key: "implement",
            role: "coder",
            title: "Implement",
            dependsOn: ["research"],
          },
          {
            key: "review",
            role: "reviewer",
            title: "Review",
            dependsOn: ["research"],
          },
          {
            key: "synthesize",
            role: "synthesizer",
            title: "Synthesize",
            dependsOn: ["implement", "review"],
          },
        ],
      },
    },
  });
}

export function workspaceState() {
  return {
    schemaVersion: 1,
    conversations: [
      {
        id: "conversation-benchmark",
        title: "SSE capacity fixture",
        projectId: "project-benchmark",
        createdAt: "09:00",
        updatedAt: "09:00",
        messages: [],
        tasks: [],
      },
    ],
    activeConversationId: "conversation-benchmark",
    agents: [],
    workflows: [],
    projects: [{ id: "project-benchmark", name: "SSE capacity fixture" }],
    library: [],
    settings: {
      memory: false,
      citations: false,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

export async function waitForPidsGone(pids, timeoutMs, startedAt) {
  return waitFor(
    () => pids.every((pid) => !isAlive(pid)),
    timeoutMs,
    startedAt,
  );
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export async function verifyHealth(baseUrl) {
  const response = await fetch(`${baseUrl}/api/health/ready`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw new Error(`Final readiness check failed with ${response.status}.`);
  }
  await response.arrayBuffer();
}

export async function stopTandem(target) {
  if (!target) return true;
  if (target.child.exitCode === null) {
    target.child.kill("SIGTERM");
    await Promise.race([once(target.child, "exit"), delay(6_000)]);
  }
  if (target.child.exitCode === null) {
    spawnSync(
      "taskkill",
      ["/PID", String(target.child.pid), "/T", "/F"],
      { windowsHide: true, timeout: 10_000 },
    );
    await Promise.race([once(target.child, "exit"), delay(2_000)]);
  }
  await delay(250);
  try {
    rmSync(target.root, { recursive: true, force: true, maxRetries: 5 });
    return true;
  } catch (error) {
    console.error("Failed to remove SSE capacity fixture.", error);
    return false;
  }
}

export async function stopMockProvider(target) {
  if (!target) return true;
  target.server.closeAllConnections?.();
  target.server.close();
  await Promise.race([once(target.server, "close"), delay(3_000)]);
  return true;
}
