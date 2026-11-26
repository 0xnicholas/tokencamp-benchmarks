/**
 * The five-tool execution surface (ADR-0007 "Tool allowlist"): the sandbox
 * driver's half of the tool contract. The agent loop (#19) parses the model's
 * tool calls into typed args; this layer executes them inside /testbed and
 * returns the ADR-0006 metering record per call. Sandbox startup and pulls
 * are never metered — only these per-call records are the Tool Cost input.
 */

import type { ExecOptions, ExecResult } from "./docker";
import { tailBytes } from "./docker";
import type { ToolCallMetering } from "../types";

export const TOOL_NAMES = [
  "list_files",
  "read_file",
  "write_file",
  "search",
  "run_command",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** What a tool needs from the container layer — a bound view of one DockerCli.exec. */
export interface ToolSandbox {
  readonly containerName: string;
  readonly exec: (argv: readonly string[], options: ExecOptions) => Promise<ExecResult>;
}

/** Bind one container so tool calls run inside it for the epoch's lifetime. */
export function sessionFor(
  exec: (
    containerName: string,
    argv: readonly string[],
    options: ExecOptions,
  ) => Promise<ExecResult>,
  containerName: string,
): ToolSandbox {
  return {
    containerName,
    exec: (argv, options) => exec(containerName, argv, options),
  };
}

/** One tool's result: the model-facing output plus the billed metering record. */
export interface ToolResult {
  readonly metering: ToolCallMetering;
  readonly output: string;
}

export interface ListFilesArgs {}
export interface ReadFileArgs {
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
}
export interface WriteFileArgs {
  readonly path: string;
  readonly content: string;
}
export interface SearchArgs {
  readonly pattern: string;
}
export interface RunCommandArgs {
  readonly command: string;
}

export type ToolArgs =
  | { readonly name: "list_files"; readonly args: ListFilesArgs }
  | { readonly name: "read_file"; readonly args: ReadFileArgs }
  | { readonly name: "write_file"; readonly args: WriteFileArgs }
  | { readonly name: "search"; readonly args: SearchArgs }
  | { readonly name: "run_command"; readonly args: RunCommandArgs };

/** POSIX single-quote escaping — the one level of shell quoting tools apply. */
const shq = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Repo-relative paths anchor at /testbed; absolute paths pass through (the sandbox, not a path allowlist, is the confinement boundary). */
function anchoredPath(path: string): string {
  if (path.startsWith("/testbed/")) return path;
  if (path.startsWith("/")) return path;
  return `/testbed/${path}`;
}

function metering(toolName: ToolName, result: ExecResult): ToolCallMetering {
  const toTail = (s: string): string | null => {
    const tail = tailBytes(s);
    return tail === "" ? null : tail;
  };
  return {
    toolName,
    wallClockMs: result.wallClockMs,
    exitCode: result.exitCode,
    stdoutTail: toTail(result.stdout),
    stderrTail: toTail(result.stderr),
  };
}

/** Compose the model-facing output: stdout tail, stderr on failure, bounded. */
function composeOutput(toolName: ToolName, result: ExecResult, note?: string): string {
  const parts: string[] = [];
  if (note !== undefined) parts.push(note);
  if (result.stdout !== "") parts.push(tailBytes(result.stdout) ?? "");
  if (result.stderr !== "") parts.push(`[stderr]\n${tailBytes(result.stderr) ?? ""}`);
  if (result.exitCode !== 0 && !result.timedOut) {
    parts.push(`(${toolName} exited with code ${result.exitCode})`);
  }
  return tailBytes(parts.join("\n"), 8_400) ?? "";
}

/**
 * Run one tool inside /testbed. Args arrive typed from the agent loop;
 * nonsense values (bad ranges) throw — a wiring bug, never a model outcome.
 */
export async function runTool(
  sandbox: ToolSandbox,
  name: ToolName,
  args: ListFilesArgs | ReadFileArgs | WriteFileArgs | SearchArgs | RunCommandArgs,
  toolTimeoutMs = 600_000,
): Promise<ToolResult> {
  let argv: readonly string[];
  let stdin: string | null = null;

  switch (name) {
    case "list_files": {
      argv = [
        "bash",
        "-c",
        "find /testbed \\( -name .git -o -name __pycache__ \\) -prune -o -print",
      ];
      break;
    }
    case "read_file": {
      const { path, startLine, endLine } = args as ReadFileArgs;
      if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) {
        throw new Error(`read_file: invalid startLine ${startLine}`);
      }
      if (
        (endLine !== undefined && !Number.isInteger(endLine)) ||
        (startLine !== undefined && endLine !== undefined && endLine < startLine)
      ) {
        throw new Error(`read_file: invalid line range ${startLine}-${endLine}`);
      }
      const target = anchoredPath(path);
      argv = [
        "bash",
        "-c",
        startLine !== undefined && endLine !== undefined
          ? `sed -n '${startLine},${endLine}p' ${shq(target)}`
          : `cat ${shq(target)}`,
      ];
      break;
    }
    case "write_file": {
      const { path, content } = args as WriteFileArgs;
      const target = anchoredPath(path);
      const dir = target.slice(0, target.lastIndexOf("/"));
      argv = ["bash", "-c", `mkdir -p ${shq(dir)} && cat > ${shq(target)}`];
      stdin = content;
      break;
    }
    case "search": {
      const { pattern } = args as SearchArgs;
      // -e keeps a leading-dash pattern from becoming a grep flag
      argv = ["bash", "-c", `grep -rIn --exclude-dir=.git -e ${shq(pattern)} /testbed`];
      break;
    }
    case "run_command": {
      argv = ["bash", "-c", (args as RunCommandArgs).command];
      break;
    }
    default: {
      const exhaustive: never = name;
      throw new Error(`unknown tool ${String(exhaustive)}`);
    }
  }

  const result = await sandbox.exec(argv, {
    timeoutMs: toolTimeoutMs,
    stdin,
  });

  const note = result.timedOut
    ? `[${name} exceeded its ${toolTimeoutMs}ms budget and was killed]`
    : undefined;
  return {
    metering: metering(name, result),
    output: composeOutput(name, result, note),
  };
}
