import { randomBytes } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { round } from "../lib/stress-tools.mjs";

export function stats(values) {
  const clean = values.filter((value) => Number.isFinite(value));
  if (!clean.length) {
    return { samples: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  clean.sort((left, right) => left - right);
  return {
    samples: clean.length,
    p50: round(percentile(clean, 0.5), 1),
    p95: round(percentile(clean, 0.95), 1),
    p99: round(percentile(clean, 0.99), 1),
    max: round(clean[clean.length - 1], 1),
    mean: round(
      clean.reduce((sum, value) => sum + value, 0) / clean.length,
      1,
    ),
  };
}

export function intervals(values) {
  const result = [];
  for (let index = 1; index < values.length; index += 1) {
    result.push(values[index] - values[index - 1]);
  }
  return result;
}

function percentile(sorted, target) {
  if (!sorted.length) return 0;
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * target))
  ];
}

export function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export async function waitFor(
  predicate,
  timeoutMs,
  startedAt = performance.now(),
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return performance.now() - startedAt;
    await delay(25);
  }
  return null;
}

export async function waitForAsync(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(50);
  }
  throw new Error("Timed out while waiting for persistence.");
}

export function readCookie(setCookies, name) {
  const prefix = `${name}=`;
  const found = setCookies.find((value) => value.startsWith(prefix));
  if (!found) return "";
  return decodeURIComponent(found.slice(prefix.length).split(";", 1)[0]);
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

export function randomHex(bytes) {
  return randomBytes(bytes).toString("hex");
}

export function appendBounded(target, chunk) {
  target.push(String(chunk));
  if (target.length > 30) target.splice(0, target.length - 30);
}

export function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
