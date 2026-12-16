# Sandbox Threat Model

## Purpose

The sandbox is the execution boundary for remote worker tasks. It is designed
to run an untrusted or faulty executor without giving it normal host filesystem
write access, network access, root privileges, or unlimited process resources.

The design is fail-closed:

> If Docker or Podman is unavailable or misconfigured, the worker refuses to
> run the task on the host.

That behavior is preferable to silently turning a security control into a
convenience fallback.

## Assets

The sandbox protects:

- the host operating system and its user account;
- the repository checkout;
- model provider credentials held by the API server;
- the SQLite database;
- workspace and session secrets;
- worker bearer tokens;
- other processes on the worker host;
- availability of the worker host.

## Threat Actors

Assume at least these sources of risk:

- malicious task input;
- a compromised model output;
- a buggy executor script;
- a compromised or misconfigured worker;
- a package inside the image that behaves unexpectedly;
- an attacker on the network attempting to use the worker API;
- an operator accidentally mounting a sensitive directory.

The sandbox reduces impact. It does not make an untrusted image trustworthy.

## Trust Boundary

```text
API process
  trusted with provider keys and SQLite
       |
       | authenticated task payload + lease
       v
remote worker process
  trusted to invoke the configured container runtime
       |
       | argument-based Docker/Podman invocation
       v
container
  untrusted execution
```

The worker must not pass provider credentials or host secrets into the
container.

The container must not receive a writable host mount.

## Runtime Detection

Detection runs:

```text
docker info --format {{.ServerVersion}}
```

or the same check for Podman when configured.

The detection result must contain a non-empty server version. If no runtime is
usable, `SandboxUnavailableError` is raised and the worker stops rather than
falling back to host execution.

The image must already exist locally because the run uses `--pull=never`.
This prevents a task execution from silently downloading mutable image
content at run time.

## Container Controls

The constructed command includes:

```text
docker|podman run
  --rm
  --init
  --pull=never
  --name <generated-or-validated-name>
  --interactive
  --network=none
  --read-only
  --cap-drop=ALL
  --security-opt=no-new-privileges
  --pids-limit=<16..4096>
  --memory=<memory>
  --memory-swap=<same as memory>
  --cpus=<0.1..16>
  --ulimit=nofile=1024:1024
  --tmpfs=/tmp:rw,noexec,nosuid,nodev,size=<tmpfs size>
  --mount type=bind,source=<repository>,target=/workspace,readonly
  --workdir=/workspace
  --user=65534:65534
  --env=HOME=/tmp
  --env=NO_COLOR=1
  <image>
  <command arguments>
```

Why each control matters:

| Control | Risk reduced |
| --- | --- |
| `--rm` | Leaves no stopped container behind |
| `--init` | Reaps orphaned child processes |
| `--pull=never` | Prevents mutable remote image fetch |
| `--network=none` | Blocks outbound callbacks and data exfiltration |
| `--read-only` | Prevents writes to the container root filesystem |
| `--cap-drop=ALL` | Removes Linux capabilities |
| `no-new-privileges` | Blocks setuid privilege escalation |
| PID limit | Limits fork bombs and process exhaustion |
| Memory limit | Limits memory exhaustion |
| CPU limit | Limits host CPU monopolization |
| File descriptor limit | Limits descriptor exhaustion |
| Bounded tmpfs | Gives limited writable scratch space |
| `noexec,nosuid,nodev` tmpfs | Blocks executable and device abuse from `/tmp` |
| Read-only repository bind | Allows inspection without host modification |
| Non-root UID/GID | Reduces authority inside the container |
| `HOME=/tmp` | Keeps writable home state inside scratch space |

## Process Invocation

The sandbox uses `spawn()` or `execFile()` with:

```text
shell: false
windowsHide: true
```

Arguments are arrays, not a shell string. This prevents shell metacharacter
interpretation by the worker process.

Container names, image references, command tokens, and the repository path
are validated. The repository path must:

- be absolute;
- exist;
- resolve to a directory;
- contain no NUL, comma, or newline.

Backslashes are normalized to forward slashes for the Docker mount argument.

## Environment Allowlist

Only these keys may pass from the worker process environment to the container
runtime process:

```text
PATH
PATHEXT
SYSTEMROOT
WINDIR
HOME
USERPROFILE
DOCKER_HOST
DOCKER_CONFIG
XDG_RUNTIME_DIR
```

The allowlist is safer than a denylist. A newly introduced secret is excluded
by default.

The sandbox should not receive:

```text
OPENAI_API_KEY
TANDEM_MODEL_API_KEY
GITHUB_TOKEN
DATABASE_URL
AWS_SECRET_ACCESS_KEY
TANDEM_WORKER_TOKEN
```

The `DOCKER_HOST` and `DOCKER_CONFIG` exceptions are necessary on some hosts
to reach the container engine. Treat them as privileged worker-host
configuration, not task data.

## Input and Output

Task JSON is sent through stdin. The serialized input is bounded to 120,000
characters.

Stdout and stderr are each capped at 1 MiB. Capture stops appending after the
limit, so a noisy process cannot grow worker memory without bound.

On success:

- a JSON object is preserved;
- an array or primitive is wrapped as `{ "output": value }`;
- non-JSON text becomes `{ "output": "text" }`;
- empty output becomes `{}`.

Stderr is bounded in error details. It should be treated as diagnostic text,
not trusted structured output.

## Timeout and Cancellation

The sandbox timeout range is 1 second to 1 hour. The default is 180 seconds.

On timeout or abort:

1. send `SIGTERM` to the runtime child;
2. force `SIGKILL` after one second;
3. run `rm --force <containerName>`;
4. reject the task with a typed sandbox error.

Cleanup is best effort because the container may already be gone. Failure to
find the container during cleanup does not become a second application error.

The worker also stops heartbeat updates when the task is aborted and reports a
failure or cancellation through the lease API.

## Fail-Closed Behavior

The worker refuses to start if:

- no container runtime is available;
- the configured runtime is unsupported;
- the image is missing or invalid;
- the repository path is invalid;
- the executor command is invalid;
- the worker registration does not advertise `sandbox: container`.

No code path calls `spawn` on the task command directly on the host.

## Windows Mount Risks

Docker Desktop on Windows translates the bind source. The repository path is
validated and normalized, but the actual mount behavior depends on:

- Docker Desktop file sharing configuration;
- drive availability;
- path casing;
- WSL integration settings;
- container engine version;
- whether the path is a symlink or junction.

The tests do not by themselves prove every Windows drive, junction, or file
sharing configuration works. Mocked lifecycle tests cover successful
execution, non-zero exit, cancellation, cleanup, unsafe option validation, and
the fail-closed missing-runtime path. A separate test performs a real container
lifecycle when `TANDEM_SANDBOX_TEST_IMAGE` is configured. It was skipped on
2026-12-09 because Docker Desktop's Linux engine was unavailable.

On 2026-12-16 the real gate passed with Docker Engine 29.3.1 and
`node:24-slim`, including the read-only bind mount, no network, unprivileged
user, resource limits, JSON output, and automatic container removal. This is
evidence for the tested host path, not a blanket claim for every drive mapping
or for Podman. See
[30-PRODUCTION-BACKLOG-IMPLEMENTATION.md](30-PRODUCTION-BACKLOG-IMPLEMENTATION.md#3-specialist-containers)
for image IDs and commands.

## Container Escape and Residual Risk

The controls reduce risk but do not prove immunity from:

- a container runtime vulnerability;
- a malicious image with a preconfigured entrypoint;
- a kernel vulnerability;
- Docker daemon or Podman socket compromise;
- a host path that is itself a sensitive directory;
- a mount configuration bug;
- a resource limit that is too generous for the host;
- secrets accidentally baked into the image.

Use trusted images, pin image digests for production, run the engine with
least privilege, keep the engine patched, and isolate workers from the API
host when possible.

## Local Specialists Are Not Container-Sandboxed

Local graph specialists use `child_process.fork()`. That gives:

- a separate process;
- a separate V8 heap;
- IPC correlation and parent authority;
- a kill boundary.

It does not give:

- a separate filesystem namespace;
- a container network boundary;
- a dropped Linux capability set;
- a non-root UID;
- a memory or PID cgroup.

Do not describe local specialists as OS-sandboxed. They are process-isolated.

## Remote Worker Secret Boundary

Remote workers should not receive model provider keys. They receive task data
and a lease token. Model calls remain behind the API provider bridge unless a
future authenticated provider gateway is added.

If worker-side model calls become necessary, add:

- an authenticated gateway;
- per-workspace quota;
- request audit;
- output size limits;
- model allowlists;
- no credential forwarding to the container.

## Cleanup

Normal success uses `--rm`. Failure, timeout, or abort also calls:

```text
<runtime> rm --force <containerName>
```

The worker must also:

- stop its heartbeat timer;
- remove the active task controller;
- stop claiming when the stop signal is set;
- wait for in-flight cleanup during shutdown.

## Verification Checklist

Before calling the sandbox production-ready:

- [ ] Test Docker and Podman discovery.
- [ ] Run with an image that is present locally.
- [ ] Verify no network is available inside the container.
- [ ] Verify `/workspace` is readable but not writable.
- [ ] Verify only `/tmp` is writable.
- [ ] Verify a process cannot gain privileges.
- [ ] Verify PID and memory limits with controlled tests.
- [ ] Verify stdout and stderr truncation.
- [ ] Verify timeout cleanup removes the container.
- [ ] Verify cancellation reaps the container.
- [ ] Verify secret environment variables are absent.
- [ ] Verify the same path behavior on the target Windows host.
- [ ] Verify a malicious command cannot reach the host shell.

Automated lifecycle tests now cover container command construction, option
validation, stdin/stdout handling, non-zero exit diagnostics, forced cleanup,
cancellation, missing-runtime fail-closed behavior, and result normalization.
The gated real-container test is implemented but was not executed in this
workspace. The checklist above remains intentionally open until that test and
the host isolation checks run on a machine with a working container engine.

## Non-Claims

The current implementation does not claim:

- a gVisor, Firecracker, or hardware virtualization boundary;
- container execution of local specialists;
- successful real-container validation in this workspace;
- protection from a compromised container daemon;
- writable repository execution;
- network access for package installation during a task.

Those are explicit follow-up decisions, not hidden behavior.

