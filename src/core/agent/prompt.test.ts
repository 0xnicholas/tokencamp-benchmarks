import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LOOP_SYSTEM_PROMPT,
  DEFAULT_SINGLE_SHOT_SYSTEM_PROMPT,
  renderSystemPrompt,
} from "./prompt";

const PROBLEM = [
  "Modeling's `separability_matrix` does not compute separability correctly",
  "",
  "Consider the following model:\r\n",
  "```python\r\n>>> separability_matrix(cm)\r\n```\r\n",
  "张量 — unicode survives verbatim",
  "   ",
].join("\n");

const HINT_MARKERS = [
  "FAIL_TO_PASS",
  "PASS_TO_PASS",
  "fail_to_pass",
  "pass_to_pass",
  "test_patch",
  "test patch",
  "SWE-bench",
  "hidden test",
  "golden",
];

describe("renderSystemPrompt", () => {
  test("renders the problem_statement byte-identical between the template segments", () => {
    const rendered = renderSystemPrompt(DEFAULT_LOOP_SYSTEM_PROMPT, PROBLEM);
    // The statement appears exactly once, byte-identical — no trimming,
    // normalization, or re-formatting of any kind (ADR-0007 "verbatim").
    expect(rendered.split(PROBLEM).length).toBe(2);
    expect(rendered).toContain(PROBLEM);
  });

  test("loop template carries role, /testbed environment fact, and tool instructions", () => {
    const rendered = renderSystemPrompt(DEFAULT_LOOP_SYSTEM_PROMPT, PROBLEM);
    expect(rendered).toContain("/testbed");
    // Role + instruction scaffolding lives outside the statement.
    expect(rendered.startsWith(DEFAULT_LOOP_SYSTEM_PROMPT.beforeProblemStatement)).toBe(true);
    expect(rendered.endsWith(DEFAULT_LOOP_SYSTEM_PROMPT.afterProblemStatement)).toBe(true);
  });

  test("loop template leaks no SWE-bench grading hints", () => {
    const rendered = renderSystemPrompt(DEFAULT_LOOP_SYSTEM_PROMPT, PROBLEM);
    for (const marker of HINT_MARKERS) {
      expect(rendered.toLowerCase()).not.toContain(marker.toLowerCase());
    }
  });

  test("single-shot template instructs patch-as-text output, not tool use", () => {
    const rendered = renderSystemPrompt(DEFAULT_SINGLE_SHOT_SYSTEM_PROMPT, PROBLEM);
    expect(rendered).toContain("/testbed");
    expect(rendered).toContain("diff");
    for (const marker of HINT_MARKERS) {
      expect(rendered.toLowerCase()).not.toContain(marker.toLowerCase());
    }
  });

  test("both templates differ in their tool instruction segment", () => {
    expect(DEFAULT_LOOP_SYSTEM_PROMPT).not.toEqual(DEFAULT_SINGLE_SHOT_SYSTEM_PROMPT);
  });
});
