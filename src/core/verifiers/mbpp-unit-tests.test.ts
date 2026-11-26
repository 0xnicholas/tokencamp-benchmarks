import { describe, expect, test } from "bun:test";
import { VERIFIER_PARAMS, type CodegenInstance } from "../datasets";
import { runVerifier, type CodeTestRunner, type CodeTestResult, type CodeTestRun } from "./index";

const instance = (tests: readonly string[]): CodegenInstance => ({
  id: "mbpp-test-1",
  task_type: "code_generation",
  seed: {
    name: "mbpp",
    version: "test",
    license: "Apache-2.0",
    source_url: "https://example.com/mbpp",
  },
  initial_state: {
    prompt: "write a function",
    entry_point: "remove_Occ",
    function_signature: "def remove_Occ(s,ch)",
    test_setup_code: "",
  },
  expected_outcome: { tests, entry_point: "remove_Occ" },
  verifier: { name: "mbpp_unit_tests", params: VERIFIER_PARAMS.mbpp_unit_tests },
  difficulty: null,
  contamination: { disclosed: true, notes: "public dataset" },
});

const TESTS = [
  'assert remove_Occ("hello","l") == "heo"',
  'assert remove_Occ("abcda","a") == "bcd"',
  'assert remove_Occ("PHP","P") == "H"',
];

/** Fake runner scripting outcomes per test index, recording the runs it saw. */
function fakeRunner(
  scripted: CodeTestResult["outcome"][],
): CodeTestRunner & { runs: CodeTestRun[]; prepared: string[] } {
  const runs: CodeTestRun[] = [];
  const prepared: string[] = [];
  return {
    runs,
    prepared,
    prepare(image: string): Promise<void> {
      prepared.push(image);
      return Promise.resolve();
    },
    runTest(run: CodeTestRun): Promise<CodeTestResult> {
      runs.push(run);
      const outcome = scripted[runs.length - 1] ?? "error";
      return Promise.resolve({
        outcome,
        message: outcome === "passed" ? null : `${outcome} at ${runs.length}`,
      });
    },
  };
}

describe("runVerifier: mbpp_unit_tests", () => {
  test("all 3 hidden tests pass → gate pass, score 1.0", async () => {
    const runner = fakeRunner(["passed", "passed", "passed"]);
    const verdict = await runVerifier(instance(TESTS), "def remove_Occ(s,ch): return s", {
      codeTestRunner: runner,
    });
    expect(verdict.verifier).toBe("mbpp_unit_tests");
    expect(verdict.gate).toBe(true);
    expect(verdict.score).toBe(1.0);
    expect(runner.runs).toHaveLength(3);
    const detail = verdict.detail as { passed: number; total: number; codeExtraction: string };
    expect(detail.passed).toBe(3);
    expect(detail.total).toBe(3);
    expect(detail.codeExtraction).toBe("verbatim");
  });

  test("score = passed/3; errors and timeouts count as failed tests", async () => {
    const verdict = await runVerifier(instance(TESTS), "def f(): pass", {
      codeTestRunner: fakeRunner(["passed", "failed", "error"]),
    });
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBeCloseTo(1 / 3, 12);
    const detail = verdict.detail as { perTest: { outcome: string; message: string | null }[] };
    expect(detail.perTest.map((entry) => entry.outcome)).toEqual(["passed", "failed", "error"]);
    expect(detail.perTest[2]!.message).toBe("error at 3");
  });

  test("fenced output: one leading fence stripped, mode disclosed", async () => {
    const runner = fakeRunner(["passed", "passed", "passed"]);
    const verdict = await runVerifier(
      instance(TESTS),
      "```python\ndef remove_Occ(s,ch): return s\n```",
      { codeTestRunner: runner },
    );
    expect(verdict.gate).toBe(true);
    const detail = verdict.detail as { codeExtraction: string };
    expect(detail.codeExtraction).toBe("fenced");
  });

  test("per-test timeout = min(params, remaining budget)", async () => {
    const runner = fakeRunner(["passed", "passed", "passed"]);
    const verdict = await runVerifier(instance(TESTS), "def f(): pass", { codeTestRunner: runner });
    expect(runner.runs.every((run) => run.timeoutMs === 10_000)).toBe(true);
    expect(verdict.gate).toBe(true);
    expect(verdict.score).toBe(1.0);
  });

  test("exhausted submission budget marks the remaining tests timeout without running them", async () => {
    // tiny budgets keep the test fast: 50ms per test, 100ms total, 60ms per run
    const tiny = {
      ...instance(TESTS),
      verifier: {
        name: "mbpp_unit_tests" as const,
        params: {
          image: "python:3.12-slim",
          network: false,
          per_test_timeout_s: 0.05,
          total_timeout_s: 0.1,
        },
      },
    };
    const runs: CodeTestRun[] = [];
    const runner: CodeTestRunner = {
      runTest(run: CodeTestRun): Promise<CodeTestResult> {
        runs.push(run);
        return new Promise((resolve) =>
          setTimeout(() => resolve({ outcome: "passed", message: null }), 60),
        );
      },
    };
    const verdict = await runVerifier(tiny, "def f(): pass", { codeTestRunner: runner });
    expect(runs).toHaveLength(2); // the third test never runs
    expect(runs[0]!.timeoutMs).toBe(50); // per-test cap
    expect(runs[1]!.timeoutMs).toBeLessThan(50); // min(cap, remaining)
    const detail = verdict.detail as { perTest: { outcome: string; message: string | null }[] };
    expect(detail.perTest.map((entry) => entry.outcome)).toEqual(["passed", "passed", "timeout"]);
    expect(detail.perTest[2]!.message).toBe("submission time budget exhausted");
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBeCloseTo(2 / 3, 12);
  });

  test("empty, null, and non-code output fail every test without running any", async () => {
    for (const output of [null, "", "   "]) {
      const runner = fakeRunner([]);
      const verdict = await runVerifier(instance(TESTS), output, { codeTestRunner: runner });
      expect(verdict.gate).toBe(false);
      expect(verdict.score).toBe(0);
      expect(runner.runs).toHaveLength(0);
    }
  });

  test("verifier params flow into the run: pinned image, network off", async () => {
    const runner = fakeRunner(["passed", "passed", "passed"]);
    await runVerifier(instance(TESTS), "def f(): pass", { codeTestRunner: runner });
    for (const run of runner.runs) {
      expect(run.image).toBe("python:3.12-slim");
      expect(run.networkOff).toBe(true);
    }
  });

  test("the pinned image is prepared once, before any test runs", async () => {
    const order: string[] = [];
    const runner: CodeTestRunner = {
      prepare(image: string): Promise<void> {
        order.push(`prepare ${image}`);
        return Promise.resolve();
      },
      runTest(run: CodeTestRun): Promise<CodeTestResult> {
        order.push(`run ${run.timeoutMs}`);
        return Promise.resolve({ outcome: "passed", message: null });
      },
    };
    await runVerifier(instance(TESTS), "def f(): pass", { codeTestRunner: runner });
    // A cold image must not spend the 10s/30s budgets pulling (ADR-0005
    // amendment): prepare comes first, exactly once, and does not eat them.
    expect(order).toEqual(["prepare python:3.12-slim", "run 10000", "run 10000", "run 10000"]);
  });
});
