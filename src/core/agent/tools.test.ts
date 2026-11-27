import { describe, expect, test } from "bun:test";
import { TOOL_NAMES } from "../sandbox/tools";
import { AGENTIC_TOOL_DEFINITIONS, parseToolArguments } from "./tools";

describe("AGENTIC_TOOL_DEFINITIONS", () => {
  test("exposes exactly the sandbox's five-tool allowlist, in order", () => {
    expect(AGENTIC_TOOL_DEFINITIONS.map((tool) => tool.function.name)).toEqual([...TOOL_NAMES]);
  });

  test("every definition is an OpenAI function tool with an object schema", () => {
    for (const tool of AGENTIC_TOOL_DEFINITIONS) {
      expect(tool.type).toBe("function");
      expect(tool.function.parameters).toBeObject();
      expect((tool.function.parameters as Record<string, unknown>).type).toBe("object");
    }
  });

  test("required properties match each tool's typed-args contract", () => {
    const requiredOf = (name: string): readonly string[] => {
      const tool = AGENTIC_TOOL_DEFINITIONS.find((t) => t.function.name === name)!;
      return (tool.function.parameters as { required?: readonly string[] }).required ?? [];
    };
    expect(requiredOf("list_files")).toEqual([]);
    expect(requiredOf("read_file")).toEqual(["path"]);
    expect(requiredOf("write_file")).toEqual(["path", "content"]);
    expect(requiredOf("search")).toEqual(["pattern"]);
    expect(requiredOf("run_command")).toEqual(["command"]);
  });

  test("read_file line-range properties are 1-based integers", () => {
    const tool = AGENTIC_TOOL_DEFINITIONS.find((t) => t.function.name === "read_file")!;
    const properties = (tool.function.parameters as { properties: Record<string, unknown> })
      .properties;
    for (const key of ["startLine", "endLine"]) {
      const schema = properties[key] as Record<string, unknown>;
      expect(schema.type).toBe("integer");
      expect(schema.minimum).toBe(1);
    }
  });
});

describe("parseToolArguments", () => {
  test("parses a valid write_file call", () => {
    const parsed = parseToolArguments("write_file", JSON.stringify({ path: "a.py", content: "x" }));
    expect(parsed).toEqual({
      ok: true,
      call: { name: "write_file", args: { path: "a.py", content: "x" } },
    });
  });

  test("unparseable JSON is a model-surfaced error, not a throw", () => {
    const parsed = parseToolArguments("read_file", "{not json");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("read_file");
  });

  test("unknown tool name is a model-surfaced error", () => {
    const parsed = parseToolArguments("delete_everything", "{}");
    expect(parsed.ok).toBe(false);
  });

  test("missing required arguments are a model-surfaced error", () => {
    expect(parseToolArguments("write_file", JSON.stringify({ path: "a.py" })).ok).toBe(false);
    expect(parseToolArguments("run_command", "{}").ok).toBe(false);
    expect(parseToolArguments("search", "{}").ok).toBe(false);
    expect(parseToolArguments("read_file", "{}").ok).toBe(false);
  });

  test("non-string required arguments are a model-surfaced error", () => {
    expect(parseToolArguments("write_file", JSON.stringify({ path: 3, content: "x" })).ok).toBe(
      false,
    );
  });

  test("invalid line ranges are a model-surfaced error", () => {
    expect(parseToolArguments("read_file", JSON.stringify({ path: "a.py", startLine: 0 })).ok).toBe(
      false,
    );
    expect(parseToolArguments("read_file", JSON.stringify({ path: "a.py", endLine: -2 })).ok).toBe(
      false,
    );
    expect(
      parseToolArguments("read_file", JSON.stringify({ path: "a.py", startLine: 5, endLine: 2 }))
        .ok,
    ).toBe(false);
  });

  test("valid open ranges parse", () => {
    expect(
      parseToolArguments("read_file", JSON.stringify({ path: "a.py", startLine: 10 })).ok,
    ).toBe(true);
    expect(parseToolArguments("read_file", JSON.stringify({ path: "a.py", endLine: 40 })).ok).toBe(
      true,
    );
  });

  test("list_files accepts an empty argument object", () => {
    expect(parseToolArguments("list_files", "{}").ok).toBe(true);
  });
});
