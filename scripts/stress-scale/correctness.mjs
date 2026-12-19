import { performance } from "node:perf_hooks";
import { round } from "../lib/stress-tools.mjs";
import { workspaceHeaders } from "./runtime.mjs";

export async function runCorrectnessProbes(
  target,
  fixture,
  manifest,
  configuration,
  report,
) {
  const headers = workspaceHeaders(fixture);
  const checks = [];
  const request = async (name, url, expectedStatus, validate = null) => {
    const startedAt = performance.now();
    const response = await fetch(`${target.baseUrl}${url}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    const durationMs = round(performance.now() - startedAt, 1);
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // An empty or non-JSON error body is still valid for status assertions.
    }
    const validationError = validate?.(response, body, text) || null;
    const passed =
      response.status === expectedStatus && validationError === null;
    const check = {
      name,
      expectedStatus,
      actualStatus: response.status,
      durationMs,
      passed,
      validationError,
    };
    checks.push(check);
    if (!passed) {
      report.failures.push({
        stage: "correctness",
        message: `${name}: ${JSON.stringify(check)}`,
      });
    }
    return { response, body, text };
  };

  const tree = await request(
    "truncated tree contract",
    "/api/repository/tree",
    200,
    (_response, body) =>
      body?.truncated === true &&
      Array.isArray(body.files) &&
      Array.isArray(body.directories) &&
      body.files.length + body.directories.length <= 800
        ? null
        : "Tree was not bounded and truncated as expected.",
  );
  const representative = encodeURIComponent(manifest.representativePath);
  await request(
    "representative text read",
    `/api/repository/file?path=${representative}`,
    200,
    (_response, body) =>
      body?.path === manifest.representativePath &&
      typeof body.content === "string" &&
      body.content.length > 100
        ? null
        : "Representative file body did not match the fixture.",
  );
  const query = encodeURIComponent(manifest.searchNeedle);
  await request(
    "search marker across mixed repository",
    `/api/repository/search?q=${query}&limit=20`,
    200,
    (_response, body) =>
      body?.results?.some(
        (result) =>
          result.path === manifest.searchPath &&
          result.preview.includes(manifest.searchNeedle),
      )
        ? null
        : "The deterministic search marker was not found.",
  );
  const quota = await request(
    "quota exact file and byte accounting",
    "/api/repository/quota",
    200,
    (_response, body) =>
      body?.fileCount === manifest.expectedQuotaFileCount &&
      body?.totalBytes === manifest.expectedQuotaBytes &&
      body?.maxFiles === configuration.repositoryMaxFiles &&
      body?.exceeded === false
        ? null
        : `Expected files=${manifest.expectedQuotaFileCount}, bytes=${manifest.expectedQuotaBytes}, maxFiles=${configuration.repositoryMaxFiles}; got files=${body?.fileCount}, bytes=${body?.totalBytes}, maxFiles=${body?.maxFiles}.`,
  );
  for (const [name, relativePath, status] of [
    ["protected credential read", manifest.protectedPath, 403],
    ["ignored generated-file read", manifest.ignoredPath, 403],
    ["binary file read", manifest.binaryPath, 415],
    ["oversized text read", manifest.oversizedPath, 413],
  ]) {
    if (!relativePath) continue;
    await request(
      name,
      `/api/repository/file?path=${encodeURIComponent(relativePath)}`,
      status,
    );
  }
  await request(
    "traversal escape rejection",
    `/api/repository/file?path=${encodeURIComponent("../outside.txt")}`,
    400,
  );

  return {
    checks,
    passed: checks.filter((check) => check.passed).length,
    total: checks.length,
    tree: {
      fileEntries: tree.body?.files?.length || 0,
      directoryEntries: tree.body?.directories?.length || 0,
      truncated: tree.body?.truncated === true,
    },
    quota: {
      fileCount: quota.body?.fileCount,
      totalBytes: quota.body?.totalBytes,
      maxFiles: quota.body?.maxFiles,
    },
  };
}
