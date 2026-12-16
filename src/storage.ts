import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { WorkspaceRecord, WorkspaceSnapshot } from "./types";

const storagePrefix = "tandem.workspace.v2.";
const lastWorkspacePrefix = "tandem.workspace.last.v2.";

export type WorkspaceStorageScope = {
  userId: string;
  workspaceId: string;
};

export type WorkspaceSyncMetadata = {
  dirty: boolean;
  localUpdatedAt: string;
  serverRevision: number;
  serverUpdatedAt?: string;
};

function encode(value: string) {
  return encodeURIComponent(value);
}

function scopePrefix(scope: WorkspaceStorageScope) {
  return `${storagePrefix}${encode(scope.userId)}.${encode(scope.workspaceId)}.`;
}

function storageKey(scope: WorkspaceStorageScope, key: string) {
  return `${scopePrefix(scope)}${key}`;
}

function readStoredValue<T>(
  scope: WorkspaceStorageScope,
  key: string,
): T | undefined {
  try {
    const raw = window.localStorage.getItem(storageKey(scope, key));
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

function serialize(value: unknown) {
  return JSON.stringify(value, (key, item) => {
    if (
      key === "dataUrl" &&
      typeof item === "string" &&
      item.startsWith("data:")
    ) {
      return undefined;
    }
    return item;
  });
}

export function usePersistentState<T>(
  scope: WorkspaceStorageScope,
  key: string,
  initialValue: T | (() => T),
  options: { readOnly?: boolean } = {},
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    const stored = readStoredValue<T>(scope, key);
    if (stored !== undefined) return stored;
    return typeof initialValue === "function"
      ? (initialValue as () => T)()
      : initialValue;
  });
  const scopedStorageKey = storageKey(scope, key);

  useEffect(() => {
    if (options.readOnly) return;
    const timeout = window.setTimeout(() => {
      try {
        window.localStorage.setItem(scopedStorageKey, serialize(value));
      } catch {
        // Storage can be unavailable or full. The in-memory workspace stays usable.
      }
    }, 180);

    return () => window.clearTimeout(timeout);
  }, [options.readOnly, scopedStorageKey, value]);

  return [value, setValue];
}

export function resetWorkspaceStorage(scope: WorkspaceStorageScope) {
  try {
    const prefix = scopePrefix(scope);
    Object.keys(window.localStorage)
      .filter((key) => key.startsWith(prefix))
      .forEach((key) => window.localStorage.removeItem(key));
    window.localStorage.removeItem(lastWorkspaceKey(scope.userId));
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

export function readWorkspaceSyncMetadata(
  scope: WorkspaceStorageScope,
): WorkspaceSyncMetadata | null {
  try {
    const raw = window.localStorage.getItem(storageKey(scope, "sync-meta"));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkspaceSyncMetadata>;
    if (
      typeof parsed.dirty !== "boolean" ||
      typeof parsed.localUpdatedAt !== "string" ||
      typeof parsed.serverRevision !== "number"
    ) {
      return null;
    }
    return parsed as WorkspaceSyncMetadata;
  } catch {
    return null;
  }
}

export function markWorkspaceDirty(scope: WorkspaceStorageScope) {
  const existing = readWorkspaceSyncMetadata(scope);
  writeSyncMetadata(scope, {
    dirty: true,
    localUpdatedAt: new Date().toISOString(),
    serverRevision: existing?.serverRevision || 0,
    serverUpdatedAt: existing?.serverUpdatedAt,
  });
}

export function markWorkspaceSynced(
  scope: WorkspaceStorageScope,
  record: WorkspaceRecord,
) {
  writeSyncMetadata(scope, {
    dirty: false,
    localUpdatedAt: new Date().toISOString(),
    serverRevision: record.revision,
    serverUpdatedAt: record.updatedAt,
  });
}

export function persistWorkspaceSnapshot(
  scope: WorkspaceStorageScope,
  snapshot: WorkspaceSnapshot,
) {
  const values: Array<[string, unknown]> = [
    ["conversations", snapshot.conversations],
    ["active-conversation", snapshot.activeConversationId],
    ["agents", snapshot.agents],
    ["workflows", snapshot.workflows],
    ["projects", snapshot.projects],
    ["library", snapshot.library],
    ["settings", snapshot.settings],
  ];

  try {
    for (const [key, value] of values) {
      window.localStorage.setItem(storageKey(scope, key), serialize(value));
    }
  } catch {
    // The server save remains available when local storage is full or blocked.
  }
}

export function rememberWorkspace(userId: string, workspaceId: string) {
  try {
    window.localStorage.setItem(lastWorkspaceKey(userId), workspaceId);
  } catch {
    // Workspace selection can still live in memory for this session.
  }
}

export function readRememberedWorkspace(userId: string) {
  try {
    return window.localStorage.getItem(lastWorkspaceKey(userId));
  } catch {
    return null;
  }
}

function lastWorkspaceKey(userId: string) {
  return `${lastWorkspacePrefix}${encode(userId)}`;
}

function writeSyncMetadata(
  scope: WorkspaceStorageScope,
  metadata: WorkspaceSyncMetadata,
) {
  try {
    window.localStorage.setItem(
      storageKey(scope, "sync-meta"),
      JSON.stringify(metadata),
    );
  } catch {
    // The workspace remains usable when metadata is not available.
  }
}
