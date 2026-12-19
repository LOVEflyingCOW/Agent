import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkspaceStore } from "./database.mjs";


export function createTestStore(t) {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "tandem-runtime-"));
  const store = new WorkspaceStore(path.join(temporaryRoot, "runtime.sqlite"));
  t.after(() => {
    store.close();
    rmSync(temporaryRoot, { recursive: true, force: true });
  });
  return store;
}

export function createWorkspace(store, title) {
  const user = store.createUser({
    displayName: `${title} Owner`,
    email: `${title.toLowerCase().replaceAll(" ", "-")}-${randomBytes(4).toString("hex")}@example.test`,
    passwordHash: "test-password-hash",
  });
  return store.createWorkspace({
    ownerUserId: user.id,
    name: title,
    state: workspaceState(title),
  });
}

export function createWorkflow(store, workspace, nodes, edges = []) {
  return store.createAgentWorkflow(workspace.id, {
    key: `workflow-${randomBytes(4).toString("hex")}`,
    name: "Durable runtime test",
    version: 1,
    maxConcurrency: 4,
    nodes,
    edges,
  });
}

export function taskNode(key, role, sequence) {
  return {
    key,
    role,
    title: `Task ${key}`,
    sequence,
    input: { key },
    maxAttempts: 1,
    retryDelayMs: 50,
    timeoutMs: 30_000,
  };
}

export function expireAttempt(store, attemptId) {
  store.db
    .prepare("UPDATE task_attempts SET lease_expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1_000).toISOString(), attemptId);
}

export function makeTaskAvailable(store, taskId) {
  store.db
    .prepare("UPDATE agent_tasks SET available_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1_000).toISOString(), taskId);
}

export function workspaceState(title) {
  return {
    schemaVersion: 1,
    conversations: [
      {
        id: "conversation-1",
        title,
        projectId: "project-1",
        createdAt: "09:00",
        updatedAt: "09:00",
        messages: [],
        tasks: [],
      },
    ],
    activeConversationId: "conversation-1",
    agents: [],
    workflows: [],
    projects: [],
    library: [],
    settings: {
      memory: true,
      citations: true,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}
