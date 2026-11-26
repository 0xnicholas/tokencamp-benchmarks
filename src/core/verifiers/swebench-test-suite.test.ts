import { describe, expect, test } from "bun:test";
import { VERIFIER_PARAMS, type AgenticInstance } from "../datasets";
import { runVerifier, type SwebenchTestResults } from "./index";

const instance = (
  failToPass: readonly string[],
  passToPass: readonly string[],
): AgenticInstance => ({
  id: "swebench-test-1",
  task_type: "agentic_repo_task",
  seed: {
    name: "swebench-lite",
    version: "test",
    license: "MIT",
    source_url: "https://example.com/swebench",
  },
  initial_state: {
    image: {
      tags: { x86_64: "swebench/sweb.eval.x86_64.test", arm64: "swebench/sweb.eval.arm64.test" },
      digests: { x86_64: null, arm64: null },
      digest_status: "unpinned",
    },
    repo: "test/repo",
    base_commit: "abc123",
    problem_statement: "fix the bug",
  },
  expected_outcome: { test_patch: "patch", fail_to_pass: failToPass, pass_to_pass: passToPass },
  verifier: { name: "swebench_test_suite", params: VERIFIER_PARAMS.swebench_test_suite },
  difficulty: null,
  contamination: { disclosed: true, notes: "public dataset" },
});

const results = (
  failToPass: Readonly<Record<string, "PASSED" | "FAILED" | "ERROR" | "TIMEOUT">>,
  passToPass: Readonly<Record<string, "PASSED" | "FAILED" | "ERROR" | "TIMEOUT">> = {},
): SwebenchTestResults => ({
  failToPass,
  passToPass,
});

describe("runVerifier: swebench_test_suite", () => {
  test("FULL resolution: every F2P and P2P test passes", async () => {
    const verdict = await runVerifier(
      instance(
        ["tests/test_a.py::test_fix", "tests/test_a.py::test_other"],
        ["tests/test_b.py::test_keep"],
      ),
      null,
      {
        testResults: results(
          { "tests/test_a.py::test_fix": "PASSED", "tests/test_a.py::test_other": "PASSED" },
          { "tests/test_b.py::test_keep": "PASSED" },
        ),
      },
    );
    expect(verdict.verifier).toBe("swebench_test_suite");
    expect(verdict.gate).toBe(true);
    expect(verdict.score).toBe(1.0);
    const detail = verdict.detail as { resolution: string };
    expect(detail.resolution).toBe("FULL");
  });

  test("score = mean(f2p fraction, p2p fraction); regression blocks the gate", async () => {
    const verdict = await runVerifier(instance(["a", "b"], ["c"]), null, {
      testResults: results({ a: "PASSED", b: "FAILED" }, { c: "FAILED" }),
    });
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBe(0.25); // mean(0.5, 0)
    const detail = verdict.detail as { resolution: string };
    expect(detail.resolution).toBe("NO"); // a broken P2P test is a regression, not partial progress
  });

  test("PARTIAL: some F2P pass, no regressions", async () => {
    const verdict = await runVerifier(instance(["a", "b"], ["c", "d"]), null, {
      testResults: results({ a: "PASSED", b: "FAILED" }, { c: "PASSED", d: "PASSED" }),
    });
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBe(0.75); // mean(0.5, 1.0)
    const detail = verdict.detail as { resolution: string };
    expect(detail.resolution).toBe("PARTIAL");
  });

  test("empty PASS_TO_PASS: p2p fraction is 1.0 vacuously (operator decision)", async () => {
    const verdict = await runVerifier(instance(["a", "b", "c"], []), null, {
      testResults: results({ a: "PASSED", b: "PASSED", c: "FAILED" }),
    });
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBe(0.8333333333333333); // mean(2/3, 1.0)
    const detail = verdict.detail as { resolution: string; emptyPassToPass: boolean };
    expect(detail.resolution).toBe("PARTIAL");
    expect(detail.emptyPassToPass).toBe(true);
    const full = await runVerifier(instance(["a"], []), null, {
      testResults: results({ a: "PASSED" }),
    });
    expect(full.gate).toBe(true);
    expect(full.score).toBe(1.0);
  });

  test("missing per-test results count as failures, never as not-evaluated", async () => {
    const verdict = await runVerifier(instance(["a", "b"], ["c"]), null, {
      testResults: results({ a: "PASSED" }, { c: "PASSED" }),
    });
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBe(0.75); // mean(f2p 0.5 — b missing, p2p 1.0)
    const detail = verdict.detail as {
      failToPass: { perTest: { testId: string; status: string; passed: boolean }[] };
    };
    const missing = detail.failToPass.perTest.find((entry) => entry.testId === "b");
    expect(missing?.status).toBeNull();
    expect(missing?.passed).toBe(false);
  });

  test("only exact PASSED passes (SWE-bench semantics); TIMEOUT/ERROR fail", async () => {
    const verdict = await runVerifier(instance(["a"], []), null, {
      testResults: results({ a: "TIMEOUT" }),
    });
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBe(0.5);
  });

  test("dispatching the agentic verifier without sandbox results is a wiring bug, not a score", async () => {
    await expect(runVerifier(instance(["a"], []), null)).rejects.toThrow(
      /sandbox driver's per-test results/,
    );
  });
});
