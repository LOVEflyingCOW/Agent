import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { delay } from "../lib/browser-cdp.mjs";

export async function getFreePort() {
  const server = createNetServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await closeServer(server);
  if (!port) throw new Error("Could not reserve a local test port.");
  return port;
}

export async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The fake provider did not expose a TCP address.");
  }
  return address;
}

export async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

export async function waitForHttp(url, timeout) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  throw new Error(
    `The API did not become ready at ${url}: ${
      lastError instanceof Error ? lastError.message : "unknown error"
    }`,
  );
}

export async function waitForChildExit(child, timeout) {
  if (child.exitCode !== null) return true;
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    delay(timeout),
  ]);
  return child.exitCode !== null;
}

export async function terminateProcessTree(pid) {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The process tree may already have exited.
      }
    }
    return;
  }

  await new Promise((resolve) => {
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.once("error", resolve);
    killer.once("exit", resolve);
  });
}

export async function removeDirectoryWithRetry(directory) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 39) {
        console.warn(
          `Could not remove temporary directory ${directory}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }
      await delay(250);
    }
  }
}

export async function assertProcessesReaped(pids, label) {
  const normalized = [...new Set(pids)].filter(
    (pid) => Number.isInteger(pid) && pid > 0,
  );
  if (!normalized.length) {
    throw new Error(`No PIDs were captured for ${label}.`);
  }
  await waitForValue(
    async () => normalized.every((pid) => !isProcessAlive(pid)),
    `${label} to exit`,
    15_000,
  );
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export async function waitForValue(probe, label, timeout) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(150);
  }
  throw new Error(
    `Timed out waiting for ${label}.${
      lastError ? ` Last error: ${lastError.message}` : ""
    }`,
  );
}
