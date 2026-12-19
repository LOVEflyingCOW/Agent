import { chatHeaders } from "./runtime.mjs";
import { delay } from "./utils.mjs";

export async function verifyPersistence(
  target,
  fixture,
  results,
  configuration,
) {
  const failures = [];
  let verified = 0;
  let specialistExecutions = 0;
  let completedTasks = 0;
  for (const result of results) {
    if (!result.ok) continue;
    if (!result.runId || !result.workflowId) {
      failures.push({
        dagId: result.dagId,
        error: "Stream did not emit both runId and workflowId.",
      });
      continue;
    }
    try {
      const run = await fetchJsonEventually(
        `${target.baseUrl}/api/agent-runs/${result.runId}`,
        chatHeaders(fixture),
        (body) => body?.status === "completed",
        configuration.cleanupTimeoutMs,
        (body) => isTerminalStatus(body?.status),
      );
      const workflow = await fetchJsonEventually(
        `${target.baseUrl}/api/agent-workflows/${result.workflowId}`,
        chatHeaders(fixture),
        (body) => body?.status === "completed",
        configuration.cleanupTimeoutMs,
        (body) => isTerminalStatus(body?.status),
      );
      if (run.status !== "completed" || workflow.status !== "completed") {
        failures.push({
          dagId: result.dagId,
          error: "Persisted run or workflow reached a terminal failure state.",
          runStatus: run.status,
          workflowStatus: workflow.status,
        });
        continue;
      }
      const workflowEvents = await fetchJsonEventually(
        `${target.baseUrl}/api/agent-workflows/${result.workflowId}/events`,
        chatHeaders(fixture),
        (body) =>
          Array.isArray(body?.events) &&
          body.events.filter((event) => event.type === "task.completed").length >=
            4,
        configuration.cleanupTimeoutMs,
      );
      const runSpecialists = Array.isArray(run.specialistExecutions)
        ? run.specialistExecutions
        : [];
      const tasks = Array.isArray(workflow.tasks) ? workflow.tasks : [];
      const taskCompleted = tasks.filter((task) => task.status === "completed");
      const completedEvents = workflowEvents.events.filter(
        (event) => event.type === "task.completed",
      );
      const roles = new Set(runSpecialists.map((execution) => execution.role));
      const persistedPids = new Set(
        runSpecialists
          .map((execution) => Number(execution.pid))
          .filter((pid) => Number.isInteger(pid) && pid > 0),
      );
      const valid =
        run.status === "completed" &&
        workflow.status === "completed" &&
        runSpecialists.length === 4 &&
        persistedPids.size === 4 &&
        ["researcher", "coder", "reviewer", "synthesizer"].every((role) =>
          roles.has(role),
        ) &&
        taskCompleted.length === 4 &&
        completedEvents.length >= 4;
      if (!valid) {
        failures.push({
          dagId: result.dagId,
          error: "Persisted workflow contract did not match.",
          runStatus: run.status,
          workflowStatus: workflow.status,
          specialistCount: runSpecialists.length,
          specialistRoles: [...roles],
          distinctPids: persistedPids.size,
          completedTasks: taskCompleted.length,
          completedEvents: completedEvents.length,
        });
        continue;
      }
      verified += 1;
      specialistExecutions += runSpecialists.length;
      completedTasks += taskCompleted.length;
    } catch (error) {
      failures.push({
        dagId: result.dagId,
        error: String(error?.message || error),
        runId: result.runId,
        workflowId: result.workflowId,
      });
    }
  }
  return { verified, specialistExecutions, completedTasks, failures };
}

async function fetchJsonEventually(
  url,
  headers,
  predicate,
  timeoutMs,
  terminalPredicate = () => false,
) {
  const deadline = Date.now() + timeoutMs;
  let lastBody = null;
  while (Date.now() < deadline) {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      lastBody = await response.json();
      if (predicate(lastBody)) return lastBody;
      if (terminalPredicate(lastBody)) return lastBody;
    }
    await delay(50);
  }
  throw new Error(
    `Timed out waiting for persisted state at ${url}: ${JSON.stringify(lastBody).slice(0, 1_000)}`,
  );
}

function isTerminalStatus(status) {
  return ["completed", "failed", "cancelled", "error"].includes(status);
}
