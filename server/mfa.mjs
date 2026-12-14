import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const recoveryCodeCount = 10;
const totpDigits = 6;
const totpStepSeconds = 30;
const developmentKey = "tandem-development-only-mfa-key";

export function assertMfaConfiguration(env = process.env) {
  if (env.NODE_ENV !== "production") return;
  if (!String(env.TANDEM_MFA_ENCRYPTION_KEY || "").trim()) {
    throw new Error(
      "TANDEM_MFA_ENCRYPTION_KEY is required when NODE_ENV=production.",
    );
  }
}

export function generateTotpSecret() {
  return encodeBase32(randomBytes(20));
}

export function buildTotpUri(input) {
  const issuer = String(input.issuer || "Tandem").trim().slice(0, 80) || "Tandem";
  const account = String(input.account || "").trim().slice(0, 254);
  const secret = normalizeBase32(input.secret);
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const parameters = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(totpDigits),
    period: String(totpStepSeconds),
  });
  return `otpauth://totp/${label}?${parameters.toString()}`;
}

export function generateTotpCode(secret, options = {}) {
  const timestamp = Number(options.timestamp ?? Date.now());
  const step = Math.floor(timestamp / 1000 / totpStepSeconds);
  return hotp(normalizeBase32(secret), step, options.digits || totpDigits);
}

export function verifyTotpCode(secret, code, options = {}) {
  const normalizedCode = String(code || "").replace(/\s+/g, "");
  if (!new RegExp(`^\\d{${totpDigits}}$`).test(normalizedCode)) {
    return { valid: false, step: null };
  }
  const timestamp = Number(options.timestamp ?? Date.now());
  const currentStep = Math.floor(timestamp / 1000 / totpStepSeconds);
  const window = Math.max(0, Math.min(2, Number(options.window ?? 1)));
  for (let offset = -window; offset <= window; offset += 1) {
    const step = currentStep + offset;
    const expected = hotp(normalizeBase32(secret), step, totpDigits);
    if (
      Buffer.byteLength(expected) === Buffer.byteLength(normalizedCode) &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(normalizedCode))
    ) {
      return { valid: true, step };
    }
  }
  return { valid: false, step: null };
}

export function encryptTotpSecret(secret, env = process.env) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", mfaEncryptionKey(env), iv);
  const ciphertext = Buffer.concat([
    cipher.update(String(secret), "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptTotpSecret(encoded, env = process.env) {
  const parts = String(encoded || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("The encrypted TOTP secret has an unsupported format.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    mfaEncryptionKey(env),
    Buffer.from(parts[1], "base64url"),
  );
  decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(parts[3], "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function createRecoveryCodes(userId, count = recoveryCodeCount) {
  const codes = [];
  const hashes = [];
  for (let index = 0; index < Math.max(1, Math.min(20, count)); index += 1) {
    const compact = encodeBase32(randomBytes(10)).slice(0, 16);
    const code = compact.match(/.{1,4}/g)?.join("-") || compact;
    codes.push(code);
    hashes.push(hashRecoveryCode(userId, code));
  }
  return { codes, hashes };
}

export function hashRecoveryCode(userId, code) {
  const normalized = normalizeRecoveryCode(code);
  return createHash("sha256")
    .update(`${String(userId)}:${normalized}`, "utf8")
    .digest("hex");
}

export function normalizeRecoveryCode(code) {
  return String(code || "")
    .toLowerCase()
    .replace(/[^a-z2-7]/g, "");
}

export function isRecoveryCode(value) {
  return /^[a-z2-7]{16}$/.test(normalizeRecoveryCode(value));
}

function hotp(secret, counter, digits) {
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", decodeBase32(secret))
    .update(counterBuffer)
    .digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

function mfaEncryptionKey(env) {
  const configured = String(
    env.TANDEM_MFA_ENCRYPTION_KEY ||
      (env.NODE_ENV === "production" ? "" : developmentKey),
  ).trim();
  if (!configured) {
    throw new Error("MFA secret encryption is not configured.");
  }
  return createHash("sha256").update(configured, "utf8").digest();
}

function encodeBase32(buffer) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += base32Alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += base32Alphabet[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(value) {
  const normalized = normalizeBase32(value);
  let bits = 0;
  let accumulator = 0;
  const bytes = [];
  for (const character of normalized) {
    const index = base32Alphabet.indexOf(character);
    if (index < 0) throw new Error("The TOTP secret is not valid base32.");
    accumulator = (accumulator << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((accumulator >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function normalizeBase32(value) {
  const normalized = String(value || "")
    .toUpperCase()
    .replace(/[^A-Z2-7]/g, "");
  if (!normalized) throw new Error("The TOTP secret is empty.");
  return normalized;
}
