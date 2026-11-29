import { describe, expect, test } from "bun:test";
import { assertRunId, buildRunId, RUN_ID_PATTERN, slugForRunId } from "./run-id";

describe("run id", () => {
  test("accepts the shapes the harness and CI produce", () => {
    for (const id of [
      crypto.randomUUID(),
      "20261129-19543728112-gpqa_diamond-deepseek-deepseek-v4-pro",
      "run_2026-11-27_agentic",
      "a",
    ]) {
      expect(assertRunId(id)).toBe(id);
    }
  });

  test("refuses anything that could escape its directory or confuse a URL", () => {
    for (const id of [
      "../escape",
      "a/b",
      "..",
      ".",
      "",
      "has space",
      "-leading",
      "x".repeat(129),
    ]) {
      expect(() => assertRunId(id)).toThrow();
    }
    expect(RUN_ID_PATTERN.test("20261129-x")).toBe(true);
  });

  test("slugging a model id keeps it legible and path-safe", () => {
    expect(slugForRunId("deepseek/deepseek-v4-pro")).toBe("deepseek-deepseek-v4-pro");
    expect(slugForRunId("gpqa_diamond")).toBe("gpqa-diamond");
    expect(slugForRunId("  weird//  id  ")).toBe("weird-id");
    expect(slugForRunId("///")).toBe("");
  });

  test("builds a readable id from a date, dispatch and the run's configuration", () => {
    const runId = buildRunId(["20261129", "19543728112", "gpqa_diamond", "qwen/qwen3.8-2.4t-a95b"]);
    expect(runId).toBe("20261129-19543728112-gpqa-diamond-qwen-qwen3.8-2.4t-a95b");
    expect(assertRunId(runId)).toBe(runId);
  });

  test("an all-illegal set of parts refuses rather than publishing runs/<empty>/", () => {
    expect(() => buildRunId(["///", "   "])).toThrow();
  });
});
