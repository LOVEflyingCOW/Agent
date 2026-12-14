import {
  mkdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const DEFAULT_SCALE_FIXTURE = Object.freeze({
  textFileCount: 4_096,
  binaryFileCount: 384,
  ignoredFileCount: 128,
  protectedFileCount: 24,
  oversizedFileBytes: 640 * 1024,
  minDepth: 3,
  maxDepth: 8,
  seed: 0x5eed1234,
});

const textExtensions = [
  ".js",
  ".mjs",
  ".ts",
  ".tsx",
  ".json",
  ".md",
  ".css",
  ".py",
  ".sql",
  ".yaml",
  ".yml",
  ".txt",
];
const binaryExtensions = [".png", ".jpg", ".woff2", ".zip", ".pdf"];
const contentSizes = [384, 768, 1_536, 3_072, 6_144, 12_288, 24_576];

export function generateScaleRepository(root, input = {}) {
  const options = { ...DEFAULT_SCALE_FIXTURE, ...input };
  const textFileCount = positiveInteger(
    options.textFileCount,
    DEFAULT_SCALE_FIXTURE.textFileCount,
  );
  const binaryFileCount = nonNegativeInteger(
    options.binaryFileCount,
    DEFAULT_SCALE_FIXTURE.binaryFileCount,
  );
  const ignoredFileCount = nonNegativeInteger(
    options.ignoredFileCount,
    DEFAULT_SCALE_FIXTURE.ignoredFileCount,
  );
  const protectedFileCount = nonNegativeInteger(
    options.protectedFileCount,
    DEFAULT_SCALE_FIXTURE.protectedFileCount,
  );
  const oversizedFileBytes = Math.max(
    512 * 1024 + 1,
    positiveInteger(
      options.oversizedFileBytes,
      DEFAULT_SCALE_FIXTURE.oversizedFileBytes,
    ),
  );
  const seed = positiveInteger(options.seed, DEFAULT_SCALE_FIXTURE.seed);
  const searchNeedle = `TANDEM_SCALE_NEEDLE_${seed.toString(16).toUpperCase()}`;

  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });

  const relativePaths = [];
  const ignoredPaths = [];
  const protectedPaths = [];
  const extensionCounts = {};
  let totalTextBytes = 0;
  let maxDepth = 0;

  for (let index = 0; index < textFileCount; index += 1) {
    const relativePath = fixtureFilePath(index, {
      maxDepth: options.maxDepth,
      seed,
      extension: textExtensions[index % textExtensions.length],
    });
    const size = contentSizes[
      hash32(seed, index) % contentSizes.length
    ];
    const content = fixtureContent({
      index,
      relativePath,
      seed,
      targetBytes: size,
      searchNeedle,
    });
    writeFixtureFile(root, relativePath, content);
    relativePaths.push(relativePath);
    totalTextBytes += Buffer.byteLength(content);
    maxDepth = Math.max(
      maxDepth,
      path.posix.dirname(relativePath).split("/").length,
    );
    const extension = path.posix.extname(relativePath);
    extensionCounts[extension] = (extensionCounts[extension] || 0) + 1;
  }

  const representativePath = relativePaths[0];
  const benchmarkPath = "000-runtime-contract.md";
  const searchPath = benchmarkPath;
  const oversizedPath = "docs/limits/oversized-reference.md";
  const oversizedContent = createSizedText(
    "oversized repository file\n",
    oversizedFileBytes,
  );
  writeFixtureFile(root, oversizedPath, oversizedContent);
  totalTextBytes += Buffer.byteLength(oversizedContent);
  extensionCounts[".md"] = (extensionCounts[".md"] || 0) + 1;

  const benchmarkContent = [
    "# Scale Runtime Contract",
    "",
    `Source files: ${textFileCount}`,
    "This file is a normal readable repository document used by the",
    "mixed tree, file, search, and quota workload.",
    `Deterministic search marker: ${searchNeedle}`,
    "",
  ].join("\n");
  writeFixtureFile(root, benchmarkPath, benchmarkContent);
  totalTextBytes += Buffer.byteLength(benchmarkContent);
  extensionCounts[".md"] = (extensionCounts[".md"] || 0) + 1;

  const contractPaths = [];
  for (let index = 0; index < binaryFileCount; index += 1) {
    const extension = binaryExtensions[index % binaryExtensions.length];
    const relativePath = `assets/binary-${pad(index, 4)}${extension}`;
    const bytes = deterministicBytes(seed, index, 2_048 + (index % 13) * 512);
    writeFixtureFile(root, relativePath, bytes);
    if (index === 0) contractPaths.push(relativePath);
  }

  for (let index = 0; index < ignoredFileCount; index += 1) {
    const segment = ["node_modules", "dist", ".next", ".vite", ".git"][
      index % 5
    ];
    const relativePath = `${segment}/generated-${pad(index, 3)}.js`;
    ignoredPaths.push(relativePath);
    writeFixtureFile(
      root,
      relativePath,
      `export const ignored = ${index};\n`,
    );
  }

  const protectedNames = [".env.production", "package-lock.json"];
  for (let index = 0; index < protectedFileCount; index += 1) {
    const base = protectedNames[index % protectedNames.length];
    const relativePath =
      index < protectedNames.length
        ? base
        : `packages/package-${pad(index, 3)}/${base}`;
    protectedPaths.push(relativePath);
    writeFixtureFile(root, relativePath, "SECRET=must-not-be-readable\n");
  }
  writeFixtureFile(root, ".env.example", "TANDEM_EXAMPLE=1\n");
  const readmeContent = [
    "# Generated Scale Fixture",
    "",
    `This deterministic repository contains ${textFileCount} source files.`,
    `Search marker: ${searchNeedle}`,
    "",
  ].join("\n");
  writeFixtureFile(root, "README.md", readmeContent);
  totalTextBytes += Buffer.byteLength(readmeContent);
  extensionCounts[".md"] = (extensionCounts[".md"] || 0) + 1;
  extensionCounts[".env.example"] =
    (extensionCounts[".env.example"] || 0) + 1;

  const now = new Date(Date.UTC(2026, 0, 1));
  utimesSync(root, now, now);

  return {
    root,
    textFileCount,
    binaryFileCount,
    ignoredFileCount,
    protectedFileCount,
    expectedQuotaFileCount: textFileCount + 3,
    totalFiles:
      textFileCount +
      1 +
      1 +
      binaryFileCount +
      ignoredFileCount +
      protectedFileCount +
      2,
    totalTextBytes,
    approximateMiB: round(totalTextBytes / 1024 ** 2, 2),
    expectedQuotaBytes: totalTextBytes,
    directoryCount: new Set(
      relativePaths.map((relativePath) =>
        path.posix.dirname(relativePath),
      ),
    ).size,
    extensionCounts,
    maxDepth,
    representativePath,
    searchPath,
    searchNeedle,
    oversizedPath,
    benchmarkPath,
    binaryPath: contractPaths[0] || null,
    protectedPath: protectedPaths[0] || null,
    ignoredPath: ignoredPaths[0] || null,
    ignoredExamplePath: ".env.example",
    ignoredPaths,
    protectedPaths,
    generatedReadme: "README.md",
  };
}

export function fixtureFilePath(index, options = {}) {
  const extension = options.extension || ".js";
  const seed = positiveInteger(options.seed, 1);
  const maxDepth = clampInteger(options.maxDepth, 3, 8, 8);
  const bucket = hash32(seed, index) % 8;
  const item = pad(index, 5);
  const directoryDepth = clampInteger(
    3 + (hash32(index, seed) % Math.max(1, maxDepth - 2)),
    3,
    maxDepth,
    4,
  );
  const roots = [
    "src/services",
    "src/components",
    "packages/workspace",
    "tests/integration",
    "docs/architecture",
    "tools/benchmarks",
    "server/repository",
    "examples/production",
  ];
  const parts = [roots[bucket]];
  for (let level = 0; level < directoryDepth - 3; level += 1) {
    parts.push(`layer-${pad(level, 2)}`);
  }
  parts.push(`group-${pad(hash32(index, seed + 11) % 37, 2)}`);
  parts.push(`fixture-${item}${extension}`);
  return parts.join("/");
}

export function deterministicBytes(seed, index, size) {
  const output = Buffer.alloc(size);
  let state = hash32(seed, index) || 1;
  for (let offset = 0; offset < size; offset += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    output[offset] = state & 0xff;
  }
  return output;
}

export function hash32(left, right) {
  let value = (Number(left) ^ Math.imul(Number(right) + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  value ^= value >>> 16;
  value = Math.imul(value, 0x7feb352d) >>> 0;
  value ^= value >>> 15;
  value = Math.imul(value, 0x846ca68b) >>> 0;
  return (value ^ (value >>> 16)) >>> 0;
}

function fixtureContent({ index, relativePath, seed, targetBytes, searchNeedle }) {
  const marker =
    index === 37 ? `\nexport const scaleMarker = "${searchNeedle}";\n` : "";
  const lines = [
    `/** Generated deterministic fixture ${index}. */`,
    `export const fixture = {`,
    `  index: ${index},`,
    `  path: ${JSON.stringify(relativePath)},`,
    `  seed: ${seed},`,
    `  checksum: ${hash32(seed, index)},`,
    `  payload: "${"scale repository telemetry ".repeat(12)}",`,
    `};`,
    marker,
  ].join("\n");
  if (Buffer.byteLength(lines) >= targetBytes) return lines;
  return createSizedText(lines, targetBytes);
}

function createSizedText(prefix, targetBytes) {
  const textPrefix = String(prefix);
  const prefixBytes = Buffer.byteLength(textPrefix);
  if (prefixBytes >= targetBytes) {
    return Buffer.from(textPrefix).subarray(0, targetBytes).toString("utf8");
  }
  const line = "deterministic scale fixture data for repository traversal and search\n";
  const remaining = targetBytes - prefixBytes;
  const repeat = Math.floor(remaining / line.length);
  const tail = line.slice(0, remaining % line.length);
  return `${textPrefix}${line.repeat(repeat)}${tail}`;
}

function writeFixtureFile(root, relativePath, content) {
  const absolutePath = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content);
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.trunc(number);
}

function nonNegativeInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.trunc(number);
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

function pad(value, width) {
  return String(value).padStart(width, "0");
}

function round(value, digits) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
