import { MAX_REPOSITORY_READ_CHARS, MAX_TOOL_RESULT_CHARS } from "./shared.mjs";
import { send } from "./planner.mjs";

/** @type {TandemToolDefinition[]} */
export const repositoryToolDefinitions = [
  {
    type: "function",
    function: {
      name: "repository_tree",
      description:
        "List readable text files and directories in the current project. Use this before guessing project structure.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "repository_search",
      description:
        "Search project text files literally for a string. Results include path, line, column, and a short preview.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Literal text to search for.",
            minLength: 2,
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            description: "Maximum number of matching lines to return.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "repository_read",
      description:
        "Read one text file from the project. Large files are truncated and marked in the result.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository-relative file path.",
            minLength: 1,
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "repository_propose",
      description:
        "Create a reviewable file-change proposal. This never writes the file directly; explicit approval is required before apply.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository-relative file path to create or replace.",
            minLength: 1,
          },
          content: {
            type: "string",
            description: "Complete proposed UTF-8 text content for the file.",
          },
          title: {
            type: "string",
            description: "Short UI title for the review artifact.",
            minLength: 1,
          },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
];

export async function executeRepositoryTool({
  call,
  parsedArguments,
  sequence,
  workspaceStore,
  workspaceId,
  runId,
  executionId = null,
  repository,
  res,
}) {
  const name = call.function.name;
  const startedAt = Date.now();
  workspaceStore.recordToolStart(workspaceId, runId, {
    callId: call.id,
    sequence,
    name,
    arguments: traceArguments(name, parsedArguments),
    executionId,
  });
  send(res, "tool_start", {
    callId: call.id,
    sequence,
    name,
    executionId,
    arguments: traceArguments(name, parsedArguments),
  });

  try {
    let result;
    let artifact = null;
    if (name === "repository_tree") {
      result = await repository.listTree();
    } else if (name === "repository_search") {
      assertArgumentString(parsedArguments.query, "query", 2, 200);
      result = await repository.search(
        parsedArguments.query,
        clampNumber(parsedArguments.limit, 1, 50, 30),
      );
    } else if (name === "repository_read") {
      assertArgumentString(parsedArguments.path, "path", 1, 1_000);
      const file = await repository.readFile(parsedArguments.path);
      result = {
        ...file,
        content: truncateText(file.content, MAX_REPOSITORY_READ_CHARS),
        truncated: file.content.length > MAX_REPOSITORY_READ_CHARS,
      };
    } else if (name === "repository_propose") {
      assertArgumentString(parsedArguments.path, "path", 1, 1_000);
      if (typeof parsedArguments.content !== "string") {
        throw new Error("repository_propose requires string content.");
      }
      if (
        parsedArguments.title !== undefined &&
        typeof parsedArguments.title !== "string"
      ) {
        throw new Error("repository_propose title must be a string.");
      }
      const proposal = await repository.proposeFiles(workspaceId, [
        {
          path: parsedArguments.path,
          content: parsedArguments.content,
        },
      ]);
      const first = proposal.files[0];
      result = {
        proposalId: proposal.id,
        path: first.path,
        additions: first.additions,
        deletions: first.deletions,
        message:
          "The proposal is durable and awaiting explicit human approval. No repository file was changed.",
      };
      artifact = {
        proposalId: proposal.id,
        title:
          parsedArguments.title?.trim() ||
          `Proposed change to ${first.path}`,
        path: first.path,
        additions: first.additions,
        deletions: first.deletions,
      };
    } else {
      throw new Error(`Unsupported repository tool: ${name}`);
    }

    const traceResult = traceResultForTool(name, result);
    workspaceStore.recordToolEnd(workspaceId, runId, {
      callId: call.id,
      status: "completed",
      result: traceResult,
    });
    // Emit review artifacts only after the completed trace is durable.
    if (artifact) send(res, "artifact", artifact);
    send(res, "tool_end", {
      callId: call.id,
      sequence,
      name,
      executionId,
      status: "completed",
      durationMs: Date.now() - startedAt,
      result: traceResult,
    });
    return result;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "The repository tool failed.";
    try {
      workspaceStore.recordToolEnd(workspaceId, runId, {
        callId: call.id,
        status: "failed",
        error: message,
      });
    } catch {
      // Preserve the original tool error when the trace itself cannot be updated.
    }
    send(res, "tool_end", {
      callId: call.id,
      sequence,
      name,
      executionId,
      status: "failed",
      durationMs: Date.now() - startedAt,
      error: message,
    });
    throw error;
  }
}

export function traceArguments(name, parsedArguments) {
  if (name === "repository_propose" && typeof parsedArguments.content === "string") {
    return {
      ...parsedArguments,
      content: truncateText(parsedArguments.content, 2_000),
      contentTruncated: parsedArguments.content.length > 2_000,
    };
  }
  return parsedArguments;
}

export function traceResultForTool(name, result) {
  if (name === "repository_read") {
    return {
      path: result.path,
      size: result.size,
      truncated: result.truncated,
      contentPreview: truncateText(result.content, 4_000),
    };
  }
  if (name === "repository_tree") {
    return {
      fileCount: result.files?.length || 0,
      directoryCount: result.directories?.length || 0,
      truncated: Boolean(result.truncated),
    };
  }
  if (name === "repository_search") {
    return {
      query: result.query,
      resultCount: result.results?.length || 0,
      truncated: Boolean(result.truncated),
      results: result.results?.slice(0, 20) || [],
    };
  }
  return result;
}

export function serializeToolResult(result) {
  const serialized =
    typeof result === "string" ? result : JSON.stringify(result);
  return truncateText(serialized, MAX_TOOL_RESULT_CHARS);
}

export function assertArgumentString(value, field, minimum, maximum) {
  if (
    typeof value !== "string" ||
    value.trim().length < minimum ||
    value.length > maximum
  ) {
    throw new Error(
      `Tool argument ${field} must be a string between ${minimum} and ${maximum} characters.`,
    );
  }
}

export function clampNumber(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

export function truncateText(value, maximum) {
  const text = String(value ?? "");
  if (text.length <= maximum) return text;
  return `${text.slice(0, maximum)}\n\n[truncated ${text.length - maximum} characters]`;
}
