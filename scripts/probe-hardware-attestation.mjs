import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const outputPath = path.join(
  projectRoot,
  "tmp",
  "evidence",
  "hardware-attestation-probe.json",
);
const requireReady = process.argv.includes("--require-ready");

const result = {
  schemaVersion: 1,
  capturedAt: new Date().toISOString(),
  platform: {
    name: os.type(),
    release: os.release(),
    architecture: os.arch(),
    hostname: os.hostname(),
  },
  probes: {},
  assessment: {
    tpmDeviceReported: false,
    managementInterfaceAccessible: false,
    hardwareQuoteObserved: false,
    hardwareRootedAttestationVerified: false,
    explanation:
      "A visible TPM device is not, by itself, hardware-backed worker attestation. This probe does not provision an attestation identity key, request a TPM quote, verify a nonce-bound quote, or bind worker measurements to a trust policy.",
  },
};

if (process.platform === "win32") {
  const tpmTool = runCommand("tpmtool", ["getdeviceinformation"]);
  const cim = runPowerShell(`
$ErrorActionPreference = 'SilentlyContinue'
$value = Get-CimInstance -Namespace 'root/cimv2/security/microsofttpm' -Class Win32_Tpm |
  Select-Object IsEnabled_InitialValue, IsActivated_InitialValue, IsOwned_InitialValue,
    SpecVersion, ManufacturerIdTxt, ManufacturerVersion
$value | ConvertTo-Json -Depth 4 -Compress
`);
  const cmdlet = runPowerShell(`
$ErrorActionPreference = 'SilentlyContinue'
if (Get-Command Get-Tpm -ErrorAction SilentlyContinue) {
  Get-Tpm |
    Select-Object TpmPresent, TpmReady, TpmEnabled, TpmActivated, TpmOwned,
      ManufacturerIdTxt, ManufacturerVersion, SpecVersion |
    ConvertTo-Json -Depth 4 -Compress
} else {
  '{"GetTpmAvailable":false}'
}
`);
  const cimValue = parseJson(cim.stdout);
  const cmdletValue = parseJson(cmdlet.stdout);

  Object.assign(result.probes, {
    tpmtool: summarizeCommand(tpmTool),
    win32Tpm: {
      ...summarizeCommand(cim),
      parsed: cimValue,
    },
    getTpm: {
      ...summarizeCommand(cmdlet),
      parsed: cmdletValue,
    },
  });

  result.assessment.tpmDeviceReported =
    tpmTool.status === 0 &&
    /TPM/i.test(`${tpmTool.stdout}\n${tpmTool.stderr}`);
  result.assessment.managementInterfaceAccessible =
    hasTpmManagementDetails(cimValue, [
      "IsEnabled_InitialValue",
      "IsActivated_InitialValue",
      "IsOwned_InitialValue",
      "SpecVersion",
      "ManufacturerIdTxt",
      "ManufacturerVersion",
    ]) ||
    hasTpmManagementDetails(cmdletValue, [
      "TpmPresent",
      "TpmReady",
      "TpmEnabled",
      "TpmActivated",
      "TpmOwned",
      "SpecVersion",
    ]);
} else {
  const sysfs = runCommand("sh", [
    "-c",
    "if [ -e /sys/class/tpm/tpm0 ]; then printf present; else printf absent; fi",
  ]);
  Object.assign(result.probes, {
    linuxSysfs: summarizeCommand(sysfs),
  });
  result.assessment.tpmDeviceReported = sysfs.stdout.trim() === "present";
}

mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");

console.log(
  JSON.stringify(
    {
      outputPath,
      tpmDeviceReported: result.assessment.tpmDeviceReported,
      managementInterfaceAccessible:
        result.assessment.managementInterfaceAccessible,
      hardwareRootedAttestationVerified: false,
    },
    null,
    2,
  ),
);

if (requireReady && !result.assessment.managementInterfaceAccessible) {
  console.error(
    "The TPM is not accessible through a usable management interface; hardware-rooted attestation cannot be configured.",
  );
  process.exitCode = 2;
}

function runCommand(command, args) {
  const execution = spawnSync(command, args, {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  return {
    command,
    args,
    status: execution.status,
    signal: execution.signal,
    stdout: normalizeText(execution.stdout),
    stderr: normalizeText(execution.stderr),
    error: execution.error ? execution.error.message : null,
  };
}

function runPowerShell(script) {
  return runCommand("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
}

function summarizeCommand(execution) {
  return {
    command: [execution.command, ...execution.args].join(" "),
    status: execution.status,
    signal: execution.signal,
    error: execution.error,
    stdout: bound(execution.stdout),
    stderr: bound(execution.stderr),
  };
}

function parseJson(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function hasTpmManagementDetails(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return fields.some((field) => {
    const fieldValue = value[field];
    if (fieldValue === null || fieldValue === undefined) return false;
    if (typeof fieldValue === "string") return fieldValue.trim().length > 0;
    return true;
  });
}

function normalizeText(value) {
  return String(value || "")
    .replaceAll("\0", "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function bound(value) {
  const text = String(value || "");
  return text.length <= 8_000 ? text : `${text.slice(0, 8_000)}\n[truncated]`;
}
