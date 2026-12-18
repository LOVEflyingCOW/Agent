# Worker Sandbox Attestation Boundaries

## Status

Completed on 2026-12-10 as production-hardening backlog item 18.

The implementation is software attestation with an Ed25519 signature. It is
not a TPM, measured-boot, or hardware-rooted attestation system.

## Implementation

The attestation boundary is implemented in
[server/attestation.mjs](../../server/attestation.mjs) and exercised through
the worker API and runtime tests.

The protocol is `tandem-sandbox-attestation/v1`. It uses:

- a server-issued nonce and challenge;
- a signed worker claim;
- an Ed25519 software key;
- a maximum claim TTL of 10 minutes;
- 60 seconds of clock-skew allowance;
- expiry and future-time checks;
- replay rejection;
- key revocation;
- immutable `sha256` image-digest binding;
- worker ownership checks.

The worker-management surface exposes the signing-key and attestation state so
an owner can inspect or revoke a key.

## Accepted Limits

- A software key proves possession of that key, not a hardware root of trust.
- The image digest binds a claim to an image identifier; it does not prove
  measured boot or that the host runtime is trustworthy.
- Key compromise defeats claims made with that key until revocation.
- A valid attestation does not guarantee that the submitted task will
  succeed, remain within resource limits, or avoid a runtime defect.
- The current workspace has not exercised attestation against a live remote
  worker host.

## Alternatives Considered

| Alternative | Benefit | Cost or risk | Decision |
| --- | --- | --- | --- |
| Accept a self-declared sandbox flag | No enrollment work | Trivially forgeable and not evidence | Rejected |
| Software-signed claims with server challenges | Adds replay, expiry, image binding, and revocation checks without hardware procurement | Still software-rooted | Chosen |
| TPM-backed attestation | Stronger hardware binding | Platform availability, provisioning, and operational complexity | Deferred |
| mTLS plus signed claims | Strong mutual authentication option | Still does not automatically prove measured runtime state; adds certificate lifecycle | Deferred |

## Defects Learned

- A nonce that can be reused is not a viable replay defense.
- A timestamp check must reject both expired and future-dated claims outside
  the allowed skew.
- A key revocation check must happen before accepting an otherwise valid
  signature.
- Image binding is incomplete if the digest is not immutable in the signed
  payload.
- Worker ownership and sandbox claims are separate authorization checks.

## Verified Evidence

Focused backend tests cover nonce issue, expiry, future time, replay,
substituted claims, signature failure, image binding, owner checks, and key
revocation. The aggregate verification passed:

```text
npm.cmd run verify
Server static checks passed
Backend: 165 discovered, 156 passed, 0 failed, 9 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build passed
```

The worker-management browser E2E also registered a worker, inspected
capabilities and attestation state, disabled the worker, and confirmed the
backend state changed.

## Mocked Evidence

The tests use generated software keys and mocked remote-worker boundaries.
They do not establish that a live worker process is running under a trusted
TPM, secure enclave, or measured-boot chain.

## Blocked or Unverified Evidence

- No hardware-backed attestation is implemented.
- No live remote worker attestation was observed on a second host.
- No key-compromise drill, hardware rollover, or external certificate
  authority integration is recorded.
- Hosted CI has not observed the workflow.

## Explicit Non-Claims

- This is not hardware-backed attestation.
- This is not a guarantee that a worker's host or container engine is
  uncompromised.
- This is not proof that a signed image digest corresponds to a trusted
  registry image.
- A valid signature does not make the task execution semantically correct.
