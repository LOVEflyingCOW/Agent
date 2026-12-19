import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");

export async function startTandem(configuration) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-scale-stress-"));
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
      TANDEM_MODEL_PROVIDER: "demo",
      TANDEM_FAST_TIMING: "1",
      TANDEM_DATA_DIR: dataDirectory,
      TANDEM_RATE_LIMIT_DISABLED: "1",
      TANDEM_LISTEN_BACKLOG: "8192",
      TANDEM_LOG_REQUESTS: "0",
      TANDEM_HOUSEKEEPING_INTERVAL_MS: "86400000",
      TANDEM_SHUTDOWN_TIMEOUT_MS: "5000",
      TANDEM_REPOSITORY_MAX_FILES: String(configuration.repositoryMaxFiles),
      TANDEM_REPOSITORY_MAX_BYTES: String(
        configuration.repositoryMaxBytesMiB * 1024 * 1024,
      ),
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
        return { root, dataDirectory, baseUrl, port, child, logs };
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
  const email = `scale-${Date.now()}-${process.pid}@example.test`;
  const registration = await fetch(`${target.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      displayName: "Scale Owner",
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
  if (!session || !csrf) throw new Error("Session cookies are missing.");

  const workspaceId = `scale-${randomHex(24)}`;
  const workspaceResponse = await fetch(`${target.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      Cookie: `tandem_session=${session}`,
      "x-csrf-token": csrf,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: workspaceId,
      name: "Scale Stress Workspace",
      state: workspaceState(),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (workspaceResponse.status !== 201) {
    throw new Error(
      `Workspace creation failed: ${workspaceResponse.status} ${await workspaceResponse.text()}`,
    );
  }
  const workspace = await workspaceResponse.json();
  if (!workspace.repositoryKey) {
    throw new Error("Workspace response did not include a repository key.");
  }
  return {
    email,
    cookie: `tandem_session=${session}`,
    csrf,
    workspaceId,
    repositoryKey: workspace.repositoryKey,
    initialStateBytes: Buffer.byteLength(JSON.stringify(workspace.state)),
  };
}

export async function stopTandem(target) {
  if (!target) return true;
  if (target.child.exitCode === null) {
    target.child.kill("SIGTERM");
    await Promise.race([once(target.child, "exit"), delay(6_000)]);
  }
  if (target.child.exitCode === null) {
    spawnSync("taskkill", ["/PID", String(target.child.pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 10_000,
    });
    await Promise.race([once(target.child, "exit"), delay(2_000)]);
  }
  await delay(250);
  try {
    rmSync(target.root, { recursive: true, force: true, maxRetries: 5 });
    return true;
  } catch (error) {
    console.error("Failed to remove scale stress fixture.", error);
    return false;
  }
}

export function workspaceHeaders(fixture) {
  return {
    Cookie: fixture.cookie,
    "x-csrf-token": fixture.csrf,
    "x-workspace-id": fixture.workspaceId,
    Accept: "application/json",
  };
}

export function workspaceState(conversationCount = 40) {
  return {
    schemaVersion: 1,
    conversations: Array.from(
      { length: conversationCount },
      (_, conversationIndex) => ({
        id: `conversation-${conversationIndex}`,
        title: `Scale conversation ${conversationIndex}`,
        projectId: `project-${conversationIndex % 8}`,
        createdAt: "09:00",
        updatedAt: "10:00",
        messages: Array.from({ length: 8 }, (_, messageIndex) => ({
          id: `message-${conversationIndex}-${messageIndex}`,
          role: messageIndex % 2 === 0 ? "user" : "assistant",
          content: `Scale fixture ${conversationIndex}/${messageIndex}. ${"Workspace serialization under mixed repository load. ".repeat(4)}`,
        })),
        tasks: [],
      }),
    ),
    activeConversationId: "conversation-0",
    agents: [],
    workflows: [],
    projects: Array.from({ length: 8 }, (_, index) => ({
      id: `project-${index}`,
      name: `Scale project ${index}`,
    })),
    library: [],
    settings: {
      memory: true,
      citations: true,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}

export function k6Command() {
  if (process.env.K6_PATH) return process.env.K6_PATH;
  if (process.platform === "win32") {
    return "C:\\Program Files\\k6\\k6.exe";
  }
  return "k6";
}

export async function findFreePort() {
  const server = net.createServer();
  server.unref();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  await once(server, "close");
  return port;
}

export function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function randomHex(bytes) {
  return Array.from({ length: bytes }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0"),
  ).join("");
}

export function readCookie(setCookies, name) {
  const prefix = `${name}=`;
  const found = setCookies.find((value) => value.startsWith(prefix));
  if (!found) return "";
  return decodeURIComponent(found.slice(prefix.length).split(";", 1)[0]);
}

export function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

export function tail(value, length) {
  return value.length <= length ? value : value.slice(-length);
}
