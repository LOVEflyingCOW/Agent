import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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
import { workspaceState } from "./fixtures.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");

export async function startTandem({
  rateLimit,
  publicRateLimit,
  rateLimitsEnabled = true,
  label,
}) {
  const root = mkdtempSync(path.join(os.tmpdir(), `tandem-${label}-`));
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
      TANDEM_RATE_LIMIT_PER_MINUTE: String(rateLimit),
      TANDEM_PUBLIC_RATE_LIMIT_PER_MINUTE: String(publicRateLimit),
      TANDEM_RATE_LIMIT_DISABLED: rateLimitsEnabled ? "0" : "1",
      TANDEM_LISTEN_BACKLOG: "4096",
      TANDEM_LOG_REQUESTS: "0",
      TANDEM_HOUSEKEEPING_INTERVAL_MS: "86400000",
      TANDEM_SHUTDOWN_TIMEOUT_MS: "3000",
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
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Tandem ${label} exited during startup (${child.exitCode}).\n${logs.join("")}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/api/health/ready`);
      if (response.ok) break;
    } catch {
      // The listener is still starting.
    }
    await delay(100);
  }
  const ready = await fetch(`${baseUrl}/api/health/ready`, {
    signal: AbortSignal.timeout(2_000),
  });
  if (!ready.ok) {
    throw new Error(
      `Tandem ${label} did not become ready (${ready.status}).\n${logs.join("")}`,
    );
  }
  return {
    root,
    dataDirectory,
    baseUrl,
    port,
    child,
    logs,
  };
}

export async function stopTandem(target) {
  if (!target) return true;
  if (target.child.exitCode === null) {
    target.child.kill("SIGTERM");
    const timeout = setTimeout(() => {
      if (target.child.exitCode === null) target.child.kill("SIGKILL");
    }, 5_000);
    timeout.unref?.();
    await Promise.race([
      once(target.child, "exit").catch(() => undefined),
      delay(6_000),
    ]);
    clearTimeout(timeout);
  }
  await delay(250);
  try {
    rmSync(target.root, { recursive: true, force: true, maxRetries: 5 });
    return true;
  } catch (error) {
    console.error("Failed to remove stress fixture", error);
    return false;
  }
}

export async function bootstrapWorkspace(target) {
  const email = `stress-${Date.now()}-${process.pid}@example.test`;
  const registration = await fetch(`${target.baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      displayName: "Stress Owner",
      password: "correct horse battery staple",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (registration.status !== 201) {
    throw new Error(
      `Registration failed: ${registration.status} ${await registration.text()}`,
    );
  }
  const cookies = registration.headers.getSetCookie();
  const session = readCookie(cookies, "tandem_session");
  const csrf = readCookie(cookies, "tandem_csrf");
  if (!session || !csrf) throw new Error("Session cookies are missing.");

  const workspaceId = `stress-${randomHex(24)}`;
  const workspaceResponse = await fetch(`${target.baseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      Cookie: `tandem_session=${session}`,
      "x-csrf-token": csrf,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: workspaceId,
      name: "Capacity Workspace",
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
    initialStateBytes: Buffer.byteLength(JSON.stringify(workspace.state)),
  };
}

export async function createRepositoryFixture(target, bootstrap) {
  if (!bootstrap.repositoryKey) {
    throw new Error("Workspace response did not include a repository key.");
  }
  const root = path.join(
    target.dataDirectory,
    "repositories",
    bootstrap.repositoryKey,
  );
  mkdirSync(root, { recursive: true });
  let fileCount = 0;
  for (let directory = 0; directory < 24; directory += 1) {
    const directoryPath = path.join(
      root,
      "src",
      `module-${String(directory).padStart(2, "0")}`,
    );
    mkdirSync(directoryPath, { recursive: true });
    for (let file = 0; file < 24; file += 1) {
      const content = [
        `export const module${directory}_${file} = {`,
        `  id: "${directory}-${file}",`,
        `  description: "${"repository fixture content ".repeat(8)}",`,
        "  enabled: true,",
        "};",
        "",
      ].join("\n");
      writeFileSync(
        path.join(
          directoryPath,
          `fixture-${String(file).padStart(2, "0")}.js`,
        ),
        content,
        "utf8",
      );
      fileCount += 1;
    }
  }
  return {
    repositoryKey: bootstrap.repositoryKey,
    repositoryRoot: root,
    fileCount,
    directoryCount: 25,
    approximateBytes: 576 * 400,
    workspaceSnapshotBytes: bootstrap.initialStateBytes,
    expectedTreeTruncated: true,
  };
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

export function k6Command() {
  if (process.env.K6_PATH) return process.env.K6_PATH;
  if (process.platform === "win32") {
    return "C:\\Program Files\\k6\\k6.exe";
  }
  return "k6";
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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

export function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

export function readCookie(setCookies, name) {
  const prefix = `${name}=`;
  const found = setCookies.find((value) => value.startsWith(prefix));
  if (!found) return "";
  return decodeURIComponent(found.slice(prefix.length).split(";", 1)[0]);
}
