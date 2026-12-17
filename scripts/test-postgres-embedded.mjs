import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : null;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  if (!port) throw new Error("Could not reserve a local PostgreSQL port.");
  return port;
}

async function runMigrationTests(connectionString) {
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--test",
        "server/postgres-migration.test.mjs",
        "server/distributed-store.test.mjs",
        "server/distributed-effect.test.mjs",
      ],
      {
        env: {
          ...process.env,
          TANDEM_TEST_POSTGRES_URL: connectionString,
        },
        stdio: "inherit",
      },
    );
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
  if (exitCode !== 0) {
    throw new Error(`PostgreSQL integration tests exited with code ${exitCode}.`);
  }
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), "tandem-embedded-pg-"));
  const port = await reservePort();
  const postgres = new EmbeddedPostgres({
    databaseDir: path.join(root, "data"),
    user: "postgres",
    password: "tandem_local_test",
    port,
    persistent: false,
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: (error) => console.error(error),
  });
  let started = false;

  try {
    await postgres.initialise();
    await postgres.start();
    started = true;
    await runMigrationTests(
      `postgresql://postgres:tandem_local_test@127.0.0.1:${port}/postgres`,
    );
  } finally {
    if (started) {
      await postgres.stop().catch((error) => {
        console.error("Failed to stop embedded PostgreSQL:", error);
      });
    }
    await rm(root, { recursive: true, force: true });
  }
}

await main();
