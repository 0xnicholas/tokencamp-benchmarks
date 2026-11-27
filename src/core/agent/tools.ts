/**
 * The agent loop's prompt-side half of the tool contract (ADR-0007 "Tool
 * allowlist"): the five tools as OpenAI `tools` definitions, plus the argument
 * parsing that turns the model's raw `tool_calls` into typed args. Parsing
 * failures and nonsense values are **model outcomes** — they surface as error
 * text in the tool result, never as exceptions (a wiring bug throws; a bad
 * model emission feeds back into the conversation and costs the model its turn).
 *
 * Execution lives in the sandbox driver (`../sandbox/tools.ts`); the schemas
 * here mirror its typed args exactly.
 */

import type { ToolDefinition } from "../types";
import type { ToolArgs, ToolName } from "../sandbox/tools";

const integerSchema = { type: "integer", minimum: 1 } as const;

export const AGENTIC_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "List every file path in the repository (excluding .git and __pycache__ directories). Takes no arguments.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a text file and return its contents. Paths are relative to /testbed (absolute paths also work). Optional 1-based inclusive startLine/endLine restrict the output to a line range; omitted bounds mean the start or end of the file. Output is truncated to its last 8KB.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path, relative to /testbed." },
          startLine: { ...integerSchema, description: "First line to return (1-based)." },
          endLine: { ...integerSchema, description: "Last line to return (1-based, inclusive)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create or overwrite a file with the given content. Parent directories are created automatically. Paths are relative to /testbed (absolute paths also work).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path, relative to /testbed." },
          content: { type: "string", description: "The complete new file content." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search",
      description:
        "Search file contents across the repository (skipping .git) for a fixed-string, case-sensitive pattern and return the matching lines. Output is truncated to its last 8KB.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Fixed string to search for." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run a bash command inside the repository working directory (/testbed) with the project's Python environment active, and return its output (last 8KB). Use this to run tests, builds, git commands, or anything else. A command that exceeds its time budget is killed.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The bash command to run." },
        },
        required: ["command"],
      },
    },
  },
];

/** A parse-and-validate failure: the reason surfaces to the model verbatim. */
export interface ParseFailure {
  readonly ok: false;
  readonly error: string;
}
export interface ParseSuccess {
  readonly ok: true;
  readonly call: ToolArgs;
}
export type ParsedToolCall = ParseSuccess | ParseFailure;

const TOOL_NAMES_SET: ReadonlySet<string> = new Set(
  AGENTIC_TOOL_DEFINITIONS.map((tool) => tool.function.name),
);

function fail(toolName: string, reason: string): ParseFailure {
  return { ok: false, error: `Error: ${toolName}: ${reason}` };
}

function requireString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (typeof value !== "string") {
    return null;
  }
  return value;
}

function optionalLine(
  args: Record<string, unknown>,
  key: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const value = args[key];
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return { ok: false, error: `${key} must be an integer >= 1` };
  }
  return { ok: true, value };
}

/**
 * Parse one model-requested tool call into typed args. Everything the model
 * can get wrong — bad JSON, unknown name, missing/mistyped arguments, invalid
 * line ranges — returns a failure whose message is fed back as the tool
 * result (ADR-0007: "invalid tool calls surface as errors to the model").
 */
export function parseToolArguments(toolName: string, argumentsJson: string): ParsedToolCall {
  if (!TOOL_NAMES_SET.has(toolName)) {
    return fail(
      toolName,
      `unknown tool "${toolName}" — available tools: list_files, read_file, write_file, search, run_command`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(argumentsJson);
  } catch (error) {
    return fail(toolName, `arguments are not valid JSON: ${(error as Error).message}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return fail(toolName, "arguments must be a JSON object");
  }
  const args = raw as Record<string, unknown>;

  const name = toolName as ToolName;
  switch (name) {
    case "list_files": {
      return { ok: true, call: { name: "list_files", args: {} } };
    }
    case "read_file": {
      const path = requireString(args, "path");
      if (path === null) {
        return fail("read_file", `"path" is required and must be a string`);
      }
      const start = optionalLine(args, "startLine");
      if (!start.ok) return fail("read_file", start.error);
      const end = optionalLine(args, "endLine");
      if (!end.ok) return fail("read_file", end.error);
      if (start.value !== undefined && end.value !== undefined && end.value < start.value) {
        return fail("read_file", `endLine (${end.value}) must be >= startLine (${start.value})`);
      }
      return {
        ok: true,
        call: {
          name: "read_file",
          args: {
            path,
            ...(start.value !== undefined ? { startLine: start.value } : {}),
            ...(end.value !== undefined ? { endLine: end.value } : {}),
          },
        },
      };
    }
    case "write_file": {
      const path = requireString(args, "path");
      const content = requireString(args, "content");
      if (path === null || content === null) {
        return fail("write_file", `"path" and "content" are required and must be strings`);
      }
      return { ok: true, call: { name: "write_file", args: { path, content } } };
    }
    case "search": {
      const pattern = requireString(args, "pattern");
      if (pattern === null) {
        return fail("search", `"pattern" is required and must be a string`);
      }
      return { ok: true, call: { name: "search", args: { pattern } } };
    }
    case "run_command": {
      const command = requireString(args, "command");
      if (command === null) {
        return fail("run_command", `"command" is required and must be a string`);
      }
      return { ok: true, call: { name: "run_command", args: { command } } };
    }
    default: {
      const exhaustive: never = name;
      return fail(String(exhaustive), "unknown tool");
    }
  }
}
