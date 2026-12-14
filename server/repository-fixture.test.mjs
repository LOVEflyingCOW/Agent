import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  generateScaleRepository,
  hash32,
} from "../scripts/lib/repository-fixture.mjs";

test("scale fixture is deterministic and exposes test contracts", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-fixture-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = generateScaleRepository(root, {
    textFileCount: 128,
    binaryFileCount: 12,
    ignoredFileCount: 10,
    protectedFileCount: 4,
    oversizedFileBytes: 540 * 1024,
    minDepth: 3,
    maxDepth: 7,
    seed: 0xabc123,
  });

  assert.equal(manifest.textFileCount, 128);
  assert.equal(manifest.binaryFileCount, 12);
  assert.equal(manifest.ignoredPath, "node_modules/generated-000.js");
  assert.equal(manifest.protectedPath, ".env.production");
  assert.equal(manifest.benchmarkPath, "000-runtime-contract.md");
  assert.equal(manifest.searchPath, manifest.benchmarkPath);
  assert.equal(manifest.expectedQuotaFileCount, 131);
  assert.ok(manifest.expectedQuotaBytes > manifest.approximateMiB * 1024 ** 2 * 0.99);
  assert.match(
    readFileSync(path.join(root, manifest.searchPath), "utf8"),
    new RegExp(manifest.searchNeedle),
  );
  assert.doesNotMatch(
    readFileSync(path.join(root, manifest.representativePath), "utf8"),
    new RegExp(manifest.searchNeedle),
  );

  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /128 source files/);
  assert.ok(statSync(path.join(root, manifest.oversizedPath)).size > 512 * 1024);
  assert.ok(statSync(path.join(root, manifest.binaryPath)).size >= 2_048);
  assert.equal(
    hash32(0xabc123, 7),
    hash32(0xabc123, 7),
  );
  assert.notEqual(
    hash32(0xabc123, 7),
    hash32(0xabc123, 8),
  );
});

test("scale fixture path distribution spans mixed repository roots", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-fixture-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = generateScaleRepository(root, {
    textFileCount: 256,
    binaryFileCount: 6,
    ignoredFileCount: 5,
    protectedFileCount: 2,
    oversizedFileBytes: 540 * 1024,
    maxDepth: 8,
    seed: 0x5eed1234,
  });

  assert.ok(manifest.directoryCount > 20);
  assert.ok(manifest.maxDepth >= 5);
  assert.ok(Object.keys(manifest.extensionCounts).length >= 8);
  assert.ok(manifest.approximateMiB > 0);
  assert.deepEqual(manifest.protectedPaths.slice(0, 2), [
    ".env.production",
    "package-lock.json",
  ]);
  assert.ok(manifest.ignoredPaths.some((value) => value.startsWith("dist/")));
  assert.ok(manifest.ignoredPaths.some((value) => value.startsWith(".next/")));
});

test("scale fixture content changes with the seed", (t) => {
  const firstRoot = mkdtempSync(path.join(os.tmpdir(), "tandem-fixture-seed-a-"));
  const secondRoot = mkdtempSync(path.join(os.tmpdir(), "tandem-fixture-seed-b-"));
  t.after(() => {
    rmSync(firstRoot, { recursive: true, force: true });
    rmSync(secondRoot, { recursive: true, force: true });
  });
  const options = {
    textFileCount: 16,
    binaryFileCount: 1,
    ignoredFileCount: 1,
    protectedFileCount: 2,
    oversizedFileBytes: 540 * 1024,
  };
  const first = generateScaleRepository(firstRoot, { ...options, seed: 101 });
  const second = generateScaleRepository(secondRoot, { ...options, seed: 202 });

  assert.notEqual(
    readFileSync(path.join(firstRoot, first.representativePath), "utf8"),
    readFileSync(path.join(secondRoot, second.representativePath), "utf8"),
  );
  assert.notEqual(first.searchNeedle, second.searchNeedle);
});
