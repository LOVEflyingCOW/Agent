import assert from "node:assert/strict";
import test from "node:test";
import {
  assertMfaConfiguration,
  buildTotpUri,
  createRecoveryCodes,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpCode,
  hashRecoveryCode,
  verifyTotpCode,
} from "./mfa.mjs";

test("TOTP matches the RFC 6238 SHA-1 known vector", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  assert.equal(
    generateTotpCode(secret, { timestamp: 59_000, digits: 8 }),
    "94287082",
  );
  assert.deepEqual(verifyTotpCode(secret, "287082", { timestamp: 59_000 }), {
    valid: true,
    step: 1,
  });
});

test("MFA configuration fails closed in production without an encryption key", () => {
  assert.throws(
    () => assertMfaConfiguration({ NODE_ENV: "production" }),
    /TANDEM_MFA_ENCRYPTION_KEY is required/,
  );
  assert.doesNotThrow(() =>
    assertMfaConfiguration({
      NODE_ENV: "production",
      TANDEM_MFA_ENCRYPTION_KEY: "production-test-key",
    }),
  );
});

test("TOTP secrets are encrypted with integrity protection", () => {
  const env = { TANDEM_MFA_ENCRYPTION_KEY: "encryption-test-key" };
  const secret = "JBSWY3DPEHPK3PXP";
  const encrypted = encryptTotpSecret(secret, env);

  assert.notEqual(encrypted, secret);
  assert.equal(decryptTotpSecret(encrypted, env), secret);

  const parts = encrypted.split(".");
  const ciphertext = Buffer.from(parts[3], "base64url");
  ciphertext[0] ^= 0xff;
  parts[3] = ciphertext.toString("base64url");
  assert.throws(() => decryptTotpSecret(parts.join("."), env));
});

test("TOTP enrollment URI and recovery codes validate", () => {
  const uri = buildTotpUri({
    issuer: "Tandem",
    account: "owner@example.test",
    secret: "JBSWY3DPEHPK3PXP",
  });
  assert.match(uri, /^otpauth:\/\/totp\/Tandem:owner%40example\.test\?/);
  assert.match(uri, /secret=JBSWY3DPEHPK3PXP/);

  const recovery = createRecoveryCodes("user-test-id", 3);
  assert.equal(recovery.codes.length, 3);
  assert.equal(new Set(recovery.codes).size, 3);
  for (const code of recovery.codes) {
    assert.match(code, /^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$/);
    assert.equal(
      recovery.hashes.includes(hashRecoveryCode("user-test-id", code)),
      true,
    );
  }
});
