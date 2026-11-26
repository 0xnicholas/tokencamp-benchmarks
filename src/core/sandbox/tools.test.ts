import { describe, expect, test } from "bun:test";
import type { ExecResult, ExecOptions } from "./docker";
import { TOOL_NAMES, runTool, type ToolSandbox } from "./tools";

/** A scripted sandbox: argv → canned ExecResult, with the calls recorded. */
function fakeSandbox(
  scripted: (argv: readonly string[], options: ExecOptions) => ExecResult | Promise<ExecResult>,
): ToolSandbox & { calls: { argv: readonly string[]; options: ExecOptions }[] } {
  const calls: { argv: readonly string[]; options: ExecOptions }[] = [];
  return {
    containerName: "ctr-fake",
    calls,
    async exec(argv, options) {
      calls.push({ argv, options });
      return await scripted(argv, options);
    },
  };
}

const ok = (stdout = "", stderr = "", exitCode = 0): ExecResult => ({
  exitCode,
  stdout,
  stderr,
  timedOut: false,
  wallClockMs: 42,
});

describe("tool surface", () => {
  test("exposes exactly the five allowed tools (ADR-0007)", () => {
    expect([...TOOL_NAMES].sort()).toEqual([
      "list_files",
      "read_file",
      "run_command",
      "search",
      "write_file",
    ]);
  });
});

describe("runTool", () => {
  test("list_files walks /testbed without .git or __pycache__ noise", async () => {
    const sandbox = fakeSandbox(() => ok("setup.py\ndjango/\n"));
    const result = await runTool(sandbox, "list_files", {});
    expect(result.metering.toolName).toBe("list_files");
    expect(result.metering.wallClockMs).toBe(42);
    expect(result.metering.exitCode).toBe(0);
    expect(result.output).toBe("setup.py\ndjango/\n");

    const argv = sandbox.calls[0]!.argv;
    const command = argv[argv.indexOf("bash") + 2]!;
    expect(command).toContain("find /testbed");
    expect(command).toContain(".git");
    expect(command).toContain("__pycache__");
  });

  test("read_file cats a repo-relative path anchored at /testbed", async () => {
    const sandbox = fakeSandbox(() => ok("contents"));
    const result = await runTool(sandbox, "read_file", { path: "django/db/models/sql/query.py" });
    expect(result.output).toBe("contents");
    const argv = sandbox.calls[0]!.argv;
    expect(argv[argv.indexOf("bash") + 2]).toContain(
      "cat '/testbed/django/db/models/sql/query.py'",
    );
    expect(result.metering.toolName).toBe("read_file");
  });

  test("read_file with a line range uses sed on the anchored path", async () => {
    const sandbox = fakeSandbox(() => ok("range"));
    await runTool(sandbox, "read_file", { path: "a/b.py", startLine: 10, endLine: 20 });
    const argv = sandbox.calls[0]!.argv;
    expect(argv[argv.indexOf("bash") + 2]).toContain("sed -n '10,20p' '/testbed/a/b.py'");
  });

  test("read_file refuses a nonsense range before any sandbox call", async () => {
    const sandbox = fakeSandbox(() => ok());
    await expect(
      runTool(sandbox, "read_file", { path: "a.py", startLine: 5, endLine: 2 }),
    ).rejects.toThrow(/range/);
    expect(sandbox.calls).toHaveLength(0);
  });

  test("write_file pipes content on stdin — content never rides the command line", async () => {
    const sandbox = fakeSandbox(() => ok(""));
    const result = await runTool(sandbox, "write_file", {
      path: "new/dir/file.py",
      content: "x = 'value'\n",
    });
    expect(result.metering.exitCode).toBe(0);
    const argv = sandbox.calls[0]!.argv;
    const command = argv[argv.indexOf("bash") + 2]!;
    expect(command).toContain("mkdir -p");
    expect(command).toContain("/testbed/new/dir/file.py");
    expect(command).not.toContain("value"); // content is on stdin, not argv
    expect(sandbox.calls[0]!.options.stdin).toBe("x = 'value'\n");
  });

  test("search greps the tree with -e so a leading-dash pattern can't become a flag", async () => {
    const sandbox = fakeSandbox(() => ok("a.py:1:hit"));
    const result = await runTool(sandbox, "search", { pattern: "--version-ish" });
    expect(result.output).toBe("a.py:1:hit");
    const argv = sandbox.calls[0]!.argv;
    const command = argv[argv.indexOf("bash") + 2]!;
    expect(command).toContain("grep -rIn");
    expect(command).toContain("-e");
    expect(command).toContain("'--version-ish'");
    expect(command).toContain("--exclude-dir=.git");
  });

  test("run_command executes the model's bash verbatim", async () => {
    const sandbox = fakeSandbox(() => ok("pytest output\n", "", 1));
    const result = await runTool(sandbox, "run_command", { command: "pytest tests/ -x" });
    const argv = sandbox.calls[0]!.argv;
    expect(argv[argv.indexOf("bash") + 2]).toBe("pytest tests/ -x");
    // nonzero exit is surfaced to the model, not swallowed
    expect(result.output).toContain("pytest output");
    expect(result.output).toContain("exited with code 1");
    expect(result.metering.exitCode).toBe(1);
  });

  test("a timeout is reported to the model with whatever output drained", async () => {
    const sandbox = fakeSandbox(() => ({
      ...ok("partial"),
      timedOut: true,
      exitCode: 124,
    }));
    const result = await runTool(sandbox, "run_command", { command: "hang" }, 600_000);
    expect(result.metering.exitCode).toBe(124);
    expect(result.output).toContain("exceeded its 600000ms budget");
    expect(result.output).toContain("partial");
  });

  test("metering records carry 8KB tails — the ADR-0006 Tool Cost input", async () => {
    const big = "x".repeat(20_000);
    const sandbox = fakeSandbox(() => ok(big, "y".repeat(20_000)));
    const result = await runTool(sandbox, "run_command", { command: "spam" });
    expect(result.metering.stdoutTail).not.toBeNull();
    expect(Buffer.byteLength(result.metering.stdoutTail!, "utf8")).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(result.metering.stderrTail!, "utf8")).toBeLessThanOrEqual(8192);
    // the model's view is bounded too
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(8_400);
  });

  test("empty output tails land as null, keeping the artifact row clean", async () => {
    const sandbox = fakeSandbox(() => ok("", "", 0));
    const result = await runTool(sandbox, "list_files", {});
    expect(result.metering.stdoutTail).toBeNull();
    expect(result.metering.stderrTail).toBeNull();
    expect(result.output).toBe("");
  });

  test("each tool returns its metering in the ToolCallMetering shape", async () => {
    const sandbox = fakeSandbox(() => ok("out", "err", 7));
    const result = await runTool(sandbox, "run_command", { command: "boom" });
    expect(result.metering).toEqual({
      toolName: "run_command",
      wallClockMs: 42,
      exitCode: 7,
      stdoutTail: "out",
      stderrTail: "err",
    });
  });
});
