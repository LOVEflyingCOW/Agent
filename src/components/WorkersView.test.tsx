import {
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type {
  Worker,
  WorkerAttestation,
  WorkerSigningKey,
} from "../types";
import type { WorkspaceClient } from "../workspace-client";
import { WorkersView } from "./WorkersView";

const signingKey: WorkerSigningKey = {
  id: "key-1",
  workspaceId: "workspace-1",
  workerId: "worker-1",
  publicKeyPem: "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----",
  fingerprint: "SHA256:6f1c6fbc1dca3b1a84eafbcf6c0b3b5d7f1ea0db4a6ee2be8b6d",
  createdAt: "2026-12-10T08:00:00.000Z",
  revokedAt: null,
};

const attestation: WorkerAttestation = {
  id: "attestation-1",
  workspaceId: "workspace-1",
  workerId: "worker-1",
  keyId: signingKey.id,
  protocolVersion: "container-attestation-v1",
  claims: { rootless: true },
  signature: "signed-payload",
  runtime: "docker",
  serverVersion: "27.4.1",
  sandbox: "container",
  imageReference: "ghcr.io/tandem/worker-runtime:2026.12",
  imageId: "sha256:4f98c1d39a7e5bd26c8b3a3a8f2a8a12c6e9d1f5",
  issuedAt: "2026-12-10T09:00:00.000Z",
  expiresAt: "2026-12-11T09:00:00.000Z",
  verifiedAt: "2026-12-10T09:01:00.000Z",
  revokedAt: null,
};

function createWorker(overrides: Partial<Worker> = {}): Worker {
  return {
    id: "worker-1",
    workspaceId: "workspace-1",
    name: "Northstar",
    capabilities: {
      roles: ["coder", "reviewer"],
      labels: ["region:eu", "gpu"],
      maxConcurrency: 8,
      sandbox: "container",
    },
    status: "online",
    leaseSeconds: 45,
    lastHeartbeatAt: new Date().toISOString(),
    createdAt: "2026-12-10T08:00:00.000Z",
    disabledAt: null,
    ...overrides,
  };
}

function createClient(overrides: {
  listWorkers?: ReturnType<typeof vi.fn>;
  listWorkerSigningKeys?: ReturnType<typeof vi.fn>;
  getWorkerAttestation?: ReturnType<typeof vi.fn>;
  revokeWorkerSigningKey?: ReturnType<typeof vi.fn>;
  disableWorker?: ReturnType<typeof vi.fn>;
} = {}) {
  return {
    listWorkers:
      overrides.listWorkers ?? vi.fn().mockResolvedValue([createWorker()]),
    listWorkerSigningKeys:
      overrides.listWorkerSigningKeys ??
      vi.fn().mockResolvedValue([signingKey]),
    getWorkerAttestation:
      overrides.getWorkerAttestation ?? vi.fn().mockResolvedValue(attestation),
    revokeWorkerSigningKey:
      overrides.revokeWorkerSigningKey ??
      vi.fn().mockResolvedValue({ revoked: true }),
    disableWorker:
      overrides.disableWorker ??
      vi.fn().mockResolvedValue({ disabled: true }),
  } as unknown as WorkspaceClient;
}

function renderWorkers(
  workspaceClient: WorkspaceClient,
  options: { canMutate?: boolean; onNotify?: (message: string) => void } = {},
) {
  render(
    <WorkersView
      canMutate={options.canMutate ?? true}
      workspaceClient={workspaceClient}
      onMenu={() => {}}
      onCommand={() => {}}
      onNotify={options.onNotify ?? (() => {})}
    />,
  );
}

describe("WorkersView", () => {
  it("renders heartbeat health, capabilities, labels, and capacity", async () => {
    const staleWorker = createWorker({
      id: "worker-2",
      name: "Edgebox",
      capabilities: {
        roles: ["researcher"],
        labels: ["region:us"],
        maxConcurrency: 3,
        sandbox: "process-only",
      },
      lastHeartbeatAt: "2026-12-10T07:00:00.000Z",
    });
    const client = createClient({
      listWorkers: vi
        .fn()
        .mockResolvedValue([createWorker(), staleWorker]),
      listWorkerSigningKeys: vi.fn().mockResolvedValue([]),
      getWorkerAttestation: vi.fn().mockResolvedValue(null),
    });

    renderWorkers(client);

    expect(await screen.findByText("Northstar")).toBeInTheDocument();
    expect(screen.getByText("Edgebox")).toBeInTheDocument();
    expect(screen.getByText("Online")).toBeInTheDocument();
    expect(screen.getByText("Stale lease")).toBeInTheDocument();
    expect(screen.getByText("Coder")).toBeInTheDocument();
    expect(screen.getByText("Reviewer")).toBeInTheDocument();
    expect(screen.getByText("region:eu")).toBeInTheDocument();
    expect(screen.getByText("8 slots")).toBeInTheDocument();
    expect(screen.getByText("11")).toBeInTheDocument();
  });

  it("renders current container attestation evidence", async () => {
    renderWorkers(createClient());

    expect(await screen.findByText("Container verified")).toBeInTheDocument();
    expect(screen.getByText("docker · 27.4.1")).toBeInTheDocument();
    expect(screen.getByTitle(attestation.imageReference)).toHaveAttribute(
      "title",
      attestation.imageReference,
    );
    expect(screen.getByTitle(attestation.imageId)).toHaveAttribute(
      "title",
      attestation.imageId,
    );
  });

  it("warns when container-backed work has no current attestation", async () => {
    const client = createClient({
      getWorkerAttestation: vi.fn().mockResolvedValue(null),
    });

    renderWorkers(client);

    expect(
      await screen.findByText("No current attestation"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "The container claim is absent, expired, revoked, or not backed by an active key.",
      ),
    ).toBeInTheDocument();
  });

  it("disables a worker after explicit dialog confirmation", async () => {
    const user = userEvent.setup();
    const disableWorker = vi.fn().mockResolvedValue({ disabled: true });
    const onNotify = vi.fn();
    renderWorkers(createClient({ disableWorker }), { onNotify });

    await user.click(
      await screen.findByRole("button", {
        name: "Disable worker Northstar",
      }),
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Northstar")).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole("button", { name: "Disable worker" }),
    );

    await waitFor(() =>
      expect(disableWorker).toHaveBeenCalledWith("worker-1"),
    );
    await waitFor(() =>
      expect(screen.queryByText("Northstar")).not.toBeInTheDocument(),
    );
    expect(onNotify).toHaveBeenCalledWith("Northstar disabled");
  });

  it("revokes a signing key and clears an attestation backed by it", async () => {
    const user = userEvent.setup();
    const revokeWorkerSigningKey = vi
      .fn()
      .mockResolvedValue({ revoked: true });
    renderWorkers(createClient({ revokeWorkerSigningKey }));

    await user.click(
      await screen.findByRole("button", {
        name: "Revoke signing key for Northstar",
      }),
    );
    const dialog = screen.getByRole("dialog");
    await user.click(
      within(dialog).getByRole("button", { name: "Revoke key" }),
    );

    await waitFor(() =>
      expect(revokeWorkerSigningKey).toHaveBeenCalledWith(
        "worker-1",
        "key-1",
      ),
    );
    expect(await screen.findByText(/Revoked/)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "Revoke signing key for Northstar",
      }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("No current attestation")).toBeInTheDocument();
  });

  it("does not load or expose worker operations to viewers", () => {
    const listWorkers = vi.fn();
    renderWorkers(createClient({ listWorkers }), { canMutate: false });

    expect(screen.getByText("Owner access required")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Refresh" }),
    ).not.toBeInTheDocument();
    expect(listWorkers).not.toHaveBeenCalled();
  });

  it("shows an inventory failure and recovers on retry", async () => {
    const user = userEvent.setup();
    const listWorkers = vi
      .fn()
      .mockRejectedValueOnce(new Error("Worker registry unavailable"))
      .mockResolvedValueOnce([createWorker()]);
    renderWorkers(createClient({ listWorkers }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Worker registry unavailable",
    );
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Northstar")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(listWorkers).toHaveBeenCalledTimes(2);
  });

  it("preserves successful trust data when the other request fails", async () => {
    const client = createClient({
      listWorkerSigningKeys: vi
        .fn()
        .mockRejectedValue(new Error("Signing-key endpoint unavailable")),
    });

    renderWorkers(client);

    expect(await screen.findByText("Container verified")).toBeInTheDocument();
    expect(
      screen.getByText("1 worker returned incomplete trust details."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Signing-key endpoint unavailable"),
    ).toBeInTheDocument();
    expect(screen.getByText("No signing keys registered")).toBeInTheDocument();
  });
});
