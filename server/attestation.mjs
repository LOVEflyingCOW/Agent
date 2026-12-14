import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";

export const ATTESTATION_PROTOCOL_VERSION =
  "tandem-sandbox-attestation/v1";

const IMAGE_ID_PATTERN = /^sha256:[a-f0-9]{64}$/i;
const ISO_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const MAX_ATTESTATION_TTL_MS = 10 * 60 * 1_000;
const CLOCK_SKEW_MS = 60 * 1_000;

export function generateWorkerSigningKeyPair() {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: pair.privateKey.export({
      type: "pkcs8",
      format: "pem",
    }).toString(),
    publicKeyPem: pair.publicKey.export({
      type: "spki",
      format: "pem",
    }).toString(),
  };
}

export function normalizeEd25519PublicKey(publicKeyPem) {
  const text = String(publicKeyPem || "").trim();
  if (
    text.length < 80 ||
    text.length > 4_096 ||
    !text.includes("BEGIN PUBLIC KEY") ||
    !text.includes("END PUBLIC KEY")
  ) {
    throw new TypeError("A PEM-encoded Ed25519 public key is required.");
  }
  let key;
  try {
    key = createPublicKey(text);
  } catch {
    throw new TypeError("The worker public key is not valid PEM.");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new TypeError("Worker signing keys must use Ed25519.");
  }
  return {
    publicKeyPem: text,
    fingerprint: workerPublicKeyFingerprint(text),
  };
}

export function workerPublicKeyFingerprint(publicKeyPem) {
  const key = createPublicKey(publicKeyPem);
  const der = key.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

export function canonicalJson(value) {
  return JSON.stringify(normalizeCanonicalValue(value));
}

export function signAttestationClaims(privateKeyPem, claims) {
  const key = createPrivateKey({
    key: String(privateKeyPem || ""),
    format: "pem",
  });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new TypeError("The worker signing key must use Ed25519.");
  }
  return sign(null, Buffer.from(canonicalJson(claims), "utf8"), key)
    .toString("base64url");
}

export function verifyAttestationSignature(publicKeyPem, claims, signature) {
  if (
    typeof signature !== "string" ||
    !/^[A-Za-z0-9_-]{80,128}$/.test(signature)
  ) {
    return false;
  }
  try {
    return verify(
      null,
      Buffer.from(canonicalJson(claims), "utf8"),
      createPublicKey(publicKeyPem),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

export function nonceHash(nonce) {
  return createHash("sha256").update(String(nonce), "utf8").digest("hex");
}

export function nonceMatches(nonce, expectedHash) {
  const actual = Buffer.from(nonceHash(nonce), "hex");
  const expected = Buffer.from(String(expectedHash || ""), "hex");
  return (
    actual.length === expected.length &&
    actual.length === 32 &&
    timingSafeEqual(actual, expected)
  );
}

export function validateAttestationClaims(
  claims,
  context,
  now = new Date(),
) {
  if (
    !claims ||
    typeof claims !== "object" ||
    Array.isArray(claims)
  ) {
    throw new AttestationClaimError("Attestation claims must be an object.");
  }
  const requiredStrings = [
    "protocolVersion",
    "challengeId",
    "nonce",
    "keyId",
    "workerId",
    "workspaceId",
    "runtime",
    "serverVersion",
    "sandbox",
    "image",
    "imageId",
    "issuedAt",
    "expiresAt",
  ];
  for (const field of requiredStrings) {
    if (typeof claims[field] !== "string" || !claims[field].trim()) {
      throw new AttestationClaimError(`Attestation claim ${field} is required.`);
    }
  }
  if (claims.protocolVersion !== ATTESTATION_PROTOCOL_VERSION) {
    throw new AttestationClaimError("The attestation protocol version is invalid.");
  }
  if (claims.workerId !== context.workerId) {
    throw new AttestationClaimError("The attested worker identity does not match.");
  }
  if (claims.workspaceId !== context.workspaceId) {
    throw new AttestationClaimError("The attested workspace identity does not match.");
  }
  if (claims.keyId !== context.keyId) {
    throw new AttestationClaimError("The attested signing key does not match.");
  }
  if (claims.challengeId !== context.challengeId) {
    throw new AttestationClaimError("The attestation challenge does not match.");
  }
  if (claims.sandbox !== "container") {
    throw new AttestationClaimError("Only container sandboxes can be attested.");
  }
  if (!["docker", "podman"].includes(claims.runtime)) {
    throw new AttestationClaimError("The attested container runtime is unsupported.");
  }
  if (!IMAGE_ID_PATTERN.test(claims.imageId)) {
    throw new AttestationClaimError(
      "The attested image ID must be an immutable sha256 digest.",
    );
  }
  if (
    claims.serverVersion.length > 120 ||
    claims.image.length > 512 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(claims.image)
  ) {
    throw new AttestationClaimError("The attested runtime or image value is invalid.");
  }

  const issuedAt = parseIsoDate(claims.issuedAt, "issuedAt");
  const expiresAt = parseIsoDate(claims.expiresAt, "expiresAt");
  const nowMs = now.getTime();
  if (issuedAt.getTime() > nowMs + CLOCK_SKEW_MS) {
    throw new AttestationClaimError("The attestation issue time is in the future.");
  }
  if (expiresAt.getTime() <= nowMs) {
    throw new AttestationClaimError("The attestation has expired.");
  }
  if (expiresAt.getTime() <= issuedAt.getTime()) {
    throw new AttestationClaimError("The attestation validity window is invalid.");
  }
  if (expiresAt.getTime() - issuedAt.getTime() > MAX_ATTESTATION_TTL_MS) {
    throw new AttestationClaimError("The attestation validity window is too long.");
  }
  if (
    context.challengeExpiresAt &&
    now.getTime() >= new Date(context.challengeExpiresAt).getTime()
  ) {
    throw new AttestationClaimError("The attestation challenge has expired.");
  }
  return claims;
}

export class AttestationClaimError extends Error {
  constructor(message) {
    super(message);
    this.name = "AttestationClaimError";
  }
}

function normalizeCanonicalValue(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON cannot contain non-finite numbers.");
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeCanonicalValue);
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, normalizeCanonicalValue(value[key])]),
    );
  }
  throw new TypeError("Canonical JSON contains an unsupported value.");
}

function parseIsoDate(value, field) {
  if (!ISO_DATE_PATTERN.test(value)) {
    throw new AttestationClaimError(`Attestation claim ${field} is not an ISO date.`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new AttestationClaimError(`Attestation claim ${field} is invalid.`);
  }
  return date;
}
