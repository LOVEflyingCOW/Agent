import { evaluate } from "../lib/browser-cdp.mjs";

export async function injectProcessRuntimePreview(client) {
  const injection = await evaluate(
    client,
    `(async () => {
      const csrfCookie = document.cookie
        .split("; ")
        .find((entry) => entry.startsWith("tandem_csrf="));
      const csrfToken = decodeURIComponent(
        csrfCookie?.split("=").slice(1).join("=") || ""
      );
      const workspaceListResponse = await fetch("/api/workspaces", {
        headers: { Accept: "application/json" }
      });
      const workspaceList = await workspaceListResponse.json();
      const workspaceId = workspaceList.workspaces?.[0]?.id;
      if (!workspaceListResponse.ok || !workspaceId) {
        return {
          ok: false,
          status: workspaceListResponse.status,
          message: "No authenticated workspace was available."
        };
      }
      const headers = {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
        "x-workspace-id": workspaceId
      };
      const recordResponse = await fetch("/api/workspace", { headers });
      const record = await recordResponse.json();
      if (!recordResponse.ok || !record?.state?.conversations?.length) {
        return {
          ok: false,
          status: recordResponse.status,
          message: record?.error?.message || "Workspace snapshot was unavailable."
        };
      }

      const state = structuredClone(record.state);
      const conversation =
        state.conversations.find(
          (item) => item.id === state.activeConversationId
        ) || state.conversations[0];
      const timestamp = new Date().toISOString();
      const runId = "qa-process-run";
      const roles = ["researcher", "coder", "reviewer", "synthesizer"];
      const roleNames = ["Researcher", "Coder", "Reviewer", "Synthesizer"];
      const roleModels = [
        "research-model",
        "coding-model",
        "review-model",
        "synthesis-model"
      ];
      const executionIds = roles.map((role) => "qa-execution-" + role);
      const pids = [41001, 41002, 41003, 41004];
      const specialistExecutions = roles.map((role, index) => ({
        id: executionIds[index],
        workspaceId,
        runId,
        role,
        sequence: index + 1,
        status: "completed",
        pid: pids[index],
        provider: "qa-provider",
        model: roleModels[index],
        input: roleNames[index] + " input",
        output: roleNames[index] + " completed its assigned stage.",
        error: null,
        toolCallCount: index === 0 ? 2 : index === 1 ? 1 : index === 2 ? 1 : 0,
        usage: null,
        startedAt: timestamp,
        completedAt: timestamp
      }));
      const handoffs = roles.slice(0, 3).map((role, index) => ({
        id: "qa-handoff-" + (index + 1),
        workspaceId,
        runId,
        producerRole: role,
        consumerRole: roles[index + 1],
        sequence: index + 1,
        payload: {
          task: roleNames[index] + " handoff",
          output: roleNames[index] + " evidence passed to " + roleNames[index + 1] + ".",
          toolCallCount: specialistExecutions[index].toolCallCount,
          usage: null
        },
        preview:
          roleNames[index] + " evidence passed to " + roleNames[index + 1] + ".",
        toolCallCount: specialistExecutions[index].toolCallCount,
        createdAt: timestamp
      }));
      const toolActivities = [
        {
          callId: "qa-tool-1",
          sequence: 1,
          name: "repository_tree",
          status: "completed",
          executionId: executionIds[0],
          arguments: { depth: 2 },
          result: { files: ["src/App.tsx", "server/app.mjs"] },
          durationMs: 42
        },
        {
          callId: "qa-tool-2",
          sequence: 2,
          name: "repository_read",
          status: "completed",
          executionId: executionIds[0],
          arguments: { path: "server/app.mjs" },
          result: { content: "Repository evidence loaded." },
          durationMs: 24
        },
        {
          callId: "qa-tool-3",
          sequence: 3,
          name: "repository_propose",
          status: "completed",
          executionId: executionIds[1],
          arguments: { files: ["src/example.ts"] },
          result: { proposalId: "qa-proposal" },
          durationMs: 31
        },
        {
          callId: "qa-tool-4",
          sequence: 4,
          name: "repository_read",
          status: "completed",
          executionId: executionIds[2],
          arguments: { path: "src/example.ts" },
          result: { content: "Review evidence loaded." },
          durationMs: 17
        }
      ];
      conversation.messages.push(
        {
          id: "qa-process-user",
          role: "user",
          content: "Show the process-isolated specialist evidence.",
          createdAt: timestamp
        },
        {
          id: "qa-process-assistant",
          role: "assistant",
          content:
            "The process-isolated run completed. Researcher, Coder, Reviewer, and Synthesizer executed in separate worker processes, with three persisted handoffs.",
          createdAt: timestamp,
          runId,
          durationMs: 1280,
          toolCallCount: 4,
          toolActivities,
          specialistExecutions,
          handoffs,
          pending: false,
          cancelled: false,
          failed: false
        }
      );
      conversation.updatedAt = timestamp;
      if (Array.isArray(state.agents)) {
        const modelByRole = Object.fromEntries(
          roles.map((role, index) => [role, roleModels[index]])
        );
        state.agents = state.agents.map((agent) =>
          modelByRole[agent.id]
            ? { ...agent, model: modelByRole[agent.id] }
            : agent
        );
      }

      const saveResponse = await fetch("/api/workspace", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          state,
          revision: record.revision
        })
      });
      const savePayload = await saveResponse.json();
      return {
        ok: saveResponse.ok,
        status: saveResponse.status,
        workspaceId,
        revision: savePayload.revision,
        message: savePayload?.error?.message || ""
      };
    })()`,
  );
  if (!injection.ok) {
    throw new Error(
      `Could not inject the process runtime QA fixture: ${JSON.stringify(
        injection,
      )}`,
    );
  }
  return injection;
}
