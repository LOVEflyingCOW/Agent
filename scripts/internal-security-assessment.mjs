import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const outputPath = path.join(
  projectRoot,
  "tmp",
  "evidence",
  "internal-security-assessment.json",
);
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const secretPatterns = [
  {
    type: "private-key",
    expression:
      /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
  },
  {
    type: "github-token",
    expression:
      /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g,
  },
  {
    type: "openai-key",
    expression: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/g,
  },
  {
    type: "aws-access-key",
    expression: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    type: "google-api-key",
    expression: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    type: "slack-token",
    expression: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g,
  },
];

const report = {
  schemaVersion: 1,
  capturedAt: new Date().toISOString(),
  scope:
    "Repository-contained internal security assessment. This is not an independent audit, penetration test, or compliance certification.",
  environment: {
    platform: process.platform,
    architecture: process.arch,
    node: process.version,
    git: commandVersion("git", ["--version"]),
    docker: commandVersion("docker", ["--version"]),
  },
  checks: {},
  findings: [],
  blockedPrerequisites: [],
  conclusion: {
    internalReleaseGatePassed: false,
    independentAuditCompleted: false,
  },
};

try {
  report.checks.productionDependencies = auditDependencies(true);
  report.checks.allDependencies = auditDependencies(false);
  report.checks.trackedSecrets = scanTrackedFiles();
  report.checks.composeCredentialScope = runNodeScript(
    "scripts/verify-compose-credential-scope.mjs",
  );
  report.checks.composeProviderScope = checkComposeProviderScope();
  report.checks.trackedEnvironmentFile = checkTrackedEnvironmentFiles();

  if (!report.checks.productionDependencies.highOrCriticalPassed) {
    report.findings.push(
      "Production dependencies contain a high or critical advisory.",
    );
  }
  if (report.checks.trackedSecrets.findings.length > 0) {
    report.findings.push(
      `Tracked-file secret scan reported ${report.checks.trackedSecrets.findings.length} potential secret(s).`,
    );
  }
  if (!report.checks.composeCredentialScope.passed) {
    report.findings.push("Compose credential-scope verification failed.");
  }
  if (report.checks.composeProviderScope.status === "failed") {
    report.findings.push("Compose provider-scope verification failed.");
  }
  if (report.checks.composeProviderScope.status === "blocked") {
    report.blockedPrerequisites.push(
      report.checks.composeProviderScope.reason,
    );
  }
  if (!report.checks.trackedEnvironmentFile.passed) {
    report.findings.push("A tracked environment file was detected.");
  }
  report.conclusion.internalReleaseGatePassed =
    report.findings.length === 0;
} catch (error) {
  report.findings.push(
    `Assessment execution failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(
  JSON.stringify(
    {
      outputPath,
      findings: report.findings,
      blockedPrerequisites: report.blockedPrerequisites,
      productionDependencySummary:
        report.checks.productionDependencies?.summary || null,
      trackedSecretFindings:
        report.checks.trackedSecrets?.findings || null,
      internalReleaseGatePassed:
        report.conclusion.internalReleaseGatePassed,
      independentAuditCompleted: false,
    },
    null,
    2,
  ),
);

if (!report.conclusion.internalReleaseGatePassed) process.exitCode = 1;

function auditDependencies(omitDev) {
  const args = ["audit", "--json"];
  if (omitDev) args.splice(1, 0, "--omit=dev");
  const execution = spawnSync(npmCommand, args, {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    shell: process.platform === "win32",
  });
  const parsed = parseAuditJson(execution.stdout);
  const vulnerabilities = parsed?.metadata?.vulnerabilities || {};
  const highOrCritical =
    Number(vulnerabilities.high || 0) + Number(vulnerabilities.critical || 0);
  return {
    omitDev,
    exitCode: execution.status,
    parseSucceeded: Boolean(parsed),
    summary: {
      info: Number(vulnerabilities.info || 0),
      low: Number(vulnerabilities.low || 0),
      moderate: Number(vulnerabilities.moderate || 0),
      high: Number(vulnerabilities.high || 0),
      critical: Number(vulnerabilities.critical || 0),
      total: Number(vulnerabilities.total || 0),
    },
    highOrCriticalPassed: highOrCritical === 0 && Boolean(parsed),
    error: execution.error ? execution.error.message : null,
    stderr: bound(execution.stderr),
  };
}

function scanTrackedFiles() {
  const files = execFileSync("git", ["ls-files", "-z"], {
    cwd: projectRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const findings = [];
  let scannedFiles = 0;

  for (const relativePath of files) {
    const absolutePath = path.join(projectRoot, relativePath);
    if (!existsSync(absolutePath)) continue;
    const metadata = statSync(absolutePath);
    if (!metadata.isFile() || metadata.size > 2 * 1024 * 1024) continue;
    let source;
    try {
      source = readFileSync(absolutePath, "utf8");
    } catch {
      continue;
    }
    if (source.includes("\0")) continue;
    scannedFiles += 1;
    const lines = source.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      for (const pattern of secretPatterns) {
        pattern.expression.lastIndex = 0;
        if (!pattern.expression.test(lines[index])) continue;
        findings.push({
          type: pattern.type,
          path: relativePath,
          line: index + 1,
          value: "[redacted]",
        });
      }
    }
  }

  return {
    passed: findings.length === 0,
    scannedFiles,
    findings,
  };
}

function checkTrackedEnvironmentFiles() {
  const output = execFileSync(
    "git",
    ["ls-files", ".env", ".env.*", "*/.env", "*/.env.*"],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  ).trim();
  const trackedFiles = output
    ? output
        .split(/\r?\n/)
        .filter(Boolean)
        .filter((relativePath) => !isEnvironmentTemplate(relativePath))
    : [];
  return {
    passed: trackedFiles.length === 0,
    trackedFiles,
    allowedTemplates: output
      ? output.split(/\r?\n/).filter(Boolean).filter(isEnvironmentTemplate)
      : [],
  };
}

function checkComposeProviderScope() {
  const provider = clean(process.env.TANDEM_DISTRIBUTED_MODEL_PROVIDER);
  const apiKey = clean(process.env.TANDEM_DISTRIBUTED_MODEL_API_KEY);
  if (!provider || ["demo", "offline", "none"].includes(provider.toLowerCase())) {
    return {
      status: "blocked",
      passed: false,
      reason:
        "Live provider credential-scope verification requires TANDEM_DISTRIBUTED_MODEL_PROVIDER and TANDEM_DISTRIBUTED_MODEL_API_KEY.",
    };
  }
  if (!apiKey) {
    return {
      status: "blocked",
      passed: false,
      reason:
        "Live provider credential-scope verification requires TANDEM_DISTRIBUTED_MODEL_API_KEY.",
    };
  }
  const result = runNodeScript("scripts/verify-compose-provider-scope.mjs");
  return {
    ...result,
    status: result.passed ? "passed" : "failed",
  };
}

function isEnvironmentTemplate(relativePath) {
  const basename = path.basename(relativePath).toLowerCase();
  if (!basename.startsWith(".env")) return false;
  return [".example", ".sample", ".template"].some((suffix) =>
    basename.endsWith(suffix),
  );
}

function runNodeScript(relativePath) {
  const execution = spawnSync(process.execPath, [relativePath], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
  return {
    passed: execution.status === 0,
    exitCode: execution.status,
    stdout: bound(execution.stdout),
    stderr: bound(execution.stderr),
  };
}

function commandVersion(command, args) {
  const execution = spawnSync(command, args, {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  return execution.status === 0
    ? normalizeText(execution.stdout || execution.stderr)
    : null;
}

function parseAuditJson(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function normalizeText(value) {
  return String(value || "").replace(/\r\n/g, "\n").trim();
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function bound(value) {
  const text = normalizeText(value);
  return text.length <= 20_000 ? text : `${text.slice(0, 20_000)}\n[truncated]`;
}
