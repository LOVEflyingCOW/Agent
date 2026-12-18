# Sandbox Boundaries

## Status

Completed on 2026-12-10 as production-hardening backlog item 17.

The sandbox wrapper is implemented and fails closed when a supported container
runtime is unavailable. On 2026-12-18, Docker Engine 29.3.1 and rootless
Podman 5.8.10/5.8.11 passed the real container lifecycle suites with
`node:24-slim`, including the read-only bind mount, network isolation,
unprivileged user, resource limits, JSON output, named-volume subpaths, and
cleanup. The optional hosted Podman job remains unobserved.

## Implementation

The sandbox command construction is in
[server/sandbox.mjs](../../server/sandbox.mjs). It supports Docker or Podman
only and rejects an unavailable runtime instead of falling back to host
execution.

The container command applies:

- `--pull=never`;
- network disabled;
- repository mounted read-only;
- read-only container root;
- `--cap-drop=ALL`;
- `--security-opt=no-new-privileges`;
- user `65534:65534`;
- memory `512m` with equal swap;
- CPU limit `1`;
- PID limit `128`;
- `64m` tmpfs with `noexec,nosuid,nodev`;
- default timeout `180s`.

Input is bounded:

- command arguments: 1 to 64 arguments;
- task input: 120,000 characters;
- captured stdout: 1 MiB;
- captured stderr: 1 MiB.

The wrapper handles process exit, timeout, cancellation, and cleanup paths.

## Accepted Limits

- Docker or Podman must be installed and its Linux engine must be usable.
- The repository mount must work with the host's filesystem and container
  bind-mount policy. Windows Docker Desktop differences are not validated.
- A container is not a virtual machine. Host kernel vulnerabilities and
  runtime escape defects remain outside this wrapper.
- Image provenance, registry trust, and image supply-chain controls are not
  proven by the command flags.
- The repository is mounted read-only, so the sandbox is not an unrestricted
  coding environment.
- The verified image and runtime combinations are the local Docker Desktop and
  rootless Podman configurations recorded on this host; hosted Podman and every
  deployment storage driver are not covered.

## Alternatives Considered

| Alternative | Benefit | Cost or risk | Decision |
| --- | --- | --- | --- |
| Run the worker on the host | Simplest and fastest | No OS boundary against a malicious task | Rejected |
| Use a WebAssembly runtime | Portable and potentially light | Different capability model, dependency support, and filesystem constraints | Deferred |
| Use a microVM | Stronger isolation boundary | Higher operational cost and a different lifecycle design | Deferred |
| Use Docker or Podman with fail-closed flags | Implementable locally and reviewable | Depends on host runtime and image supply chain | Chosen |

## Defects Learned

- A declared sandbox capability is not proof that a container ran.
- A missing runtime must fail closed rather than silently use the host.
- A read-only repository mount prevents accidental writes but does not make
  the image trusted.
- Output capture needs a byte cap separate from the process output buffer.
- Cancellation and timeout paths must terminate the container, not just the
  parent command.

## Verified Evidence

The aggregate verification passed:

```text
npm.cmd run verify
Server static checks passed
Backend: 172 discovered, 163 passed, 0 failed, 9 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build passed
```

Focused sandbox tests verify command construction, fail-closed behavior,
timeout and cancellation branches, mocked cleanup, and real container
lifecycle behavior. The real runtime suites passed 11/11 on Docker and 11/11
on rootless Podman, including named-volume cleanup and cancellation.

## Mocked Evidence

The tests mock container runtime success, failure, cancellation, and cleanup
outcomes. This is evidence for the wrapper's control flow and command shape,
not for kernel isolation or bind-mount compatibility.

## Blocked or Unverified Evidence

- The optional hosted Podman job has not been observed.
- Windows bind mounts on storage drivers other than the tested Docker Desktop
  configuration have not been observed.
- Multi-host container scheduling, runtime upgrade behavior, and every kernel
  or container-engine version combination have not been tested.
- No image vulnerability or provenance scan was performed.

## Explicit Non-Claims

- This is not proof that the container sandbox is production-secure.
- This is not proof that every agent path is sandboxed; local specialists use
  process isolation.
- This is not a hardware isolation boundary.
- This is not proof of safe execution for untrusted images or hostile code
  against a vulnerable host kernel.
