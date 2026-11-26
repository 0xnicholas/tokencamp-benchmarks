import { describe, expect, test } from "bun:test";
import type { AgenticInstance } from "../datasets";
import type { ExecResult, ExecOptions } from "./docker";
import {
  deriveTestDirective,
  runSwebenchVerification,
  statusFromExec,
  TEST_COMMANDS,
  type VerifyHost,
} from "./swebench-verify";

/** The ADR-0007 per-test/suite budgets. */
const BUDGETS = { perTestTimeoutMs: 120_000, suiteTimeoutMs: 1_800_000 };

const instance = (overrides?: Partial<AgenticInstance>): AgenticInstance => ({
  id: "swebench-lite-django__django-11039",
  task_type: "agentic_repo_task",
  seed: {
    name: "swebench-lite",
    version: "test",
    license: "MIT",
    source_url: "https://example.com/swe",
  },
  initial_state: {
    image: {
      tags: {
        x86_64: "swebench/sweb.eval.x86_64.django__django-11039",
        arm64: "swebench/sweb.eval.arm64.django__django-11039",
      },
      digests: { x86_64: null, arm64: null },
      digest_status: "unpinned",
    },
    repo: "django/django",
    base_commit: "abc123",
    problem_statement: "bug report",
  },
  expected_outcome: {
    test_patch:
      "diff --git a/tests/test_x.py b/tests/test_x.py\n--- a/tests/test_x.py\n+++ b/tests/test_x.py\n",
    fail_to_pass: ["test_new_behavior (tests.test_x.NewTests)"],
    pass_to_pass: ["test_existing (tests.test_x.OldTests)"],
  },
  verifier: { name: "swebench_test_suite", params: {} },
  difficulty: null,
  contamination: { disclosed: true, notes: "" },
  ...overrides,
});

/** Scripted host: every exec returns `ok(...)`; calls are recorded in order. */
function fakeHost(
  scripted?: (argv: readonly string[], options: ExecOptions) => ExecResult,
): VerifyHost & { calls: { argv: readonly string[]; options: ExecOptions; container: string }[] } {
  const calls: { argv: readonly string[]; options: ExecOptions; container: string }[] = [];
  return {
    calls,
    async createContainer(name: string) {
      return { name };
    },
    async destroy() {},
    async exec(container: string, argv: readonly string[], options: ExecOptions) {
      calls.push({ container, argv, options });
      return scripted ? scripted(argv, options) : ok();
    },
  };
}

const ok = (stdout = "", exitCode = 0, wallClockMs = 100): ExecResult => ({
  exitCode,
  stdout,
  stderr: "",
  timedOut: false,
  wallClockMs,
});

const commandOf = (call: { argv: readonly string[] }): string => {
  const i = call.argv.indexOf("sh");
  return i === -1 ? call.argv.join(" ") : (call.argv[i + 2] as string);
};

describe("deriveTestDirective", () => {
  test("django's unittest-verbose id becomes a runtests.py label", () => {
    expect(
      deriveTestDirective("django/django", "test_new_behavior (tests.test_x.NewTests)", []),
    ).toEqual({ kind: "django", label: "tests.test_x.NewTests.test_new_behavior" });
  });

  test("django's v1-era description ids cannot form a directive", () => {
    expect(
      deriveTestDirective(
        "django/django",
        "Field instances from abstract models are not equal.",
        [],
      ),
    ).toBeNull();
  });

  test("sympy's bare test id targets the changed test files by keyword", () => {
    const directive = deriveTestDirective("sympy/sympy", "test_ccode_Relational", [
      "sympy/printing/tests/test_ccode.py",
    ]);
    expect(directive).toEqual({
      kind: "sympy",
      fileArgs: ["sympy/printing/tests/test_ccode.py::test_ccode_Relational"],
    });
  });

  test("sympy without changed test files cannot target a bare id", () => {
    expect(deriveTestDirective("sympy/sympy", "test_ccode_Relational", [])).toBeNull();
  });

  test("pytest-family node ids pass through as-is", () => {
    const id = "xarray/tests/test_combine.py::TestAutoCombineOldAPI::test_auto_combine";
    expect(deriveTestDirective("pydata/xarray", id, [])).toEqual({ kind: "pytest", nodeId: id });
    const astropyId =
      "astropy/modeling/tests/test_separable.py::test_separable[compound_model6-result6]";
    expect(deriveTestDirective("astropy/astropy", astropyId, [])).toEqual({
      kind: "pytest",
      nodeId: astropyId,
    });
  });

  test("sphinx node ids pass through as tox posargs", () => {
    const id = "tests/test_ext_autodoc_automodule.py::test_automodule_inherited_members";
    expect(deriveTestDirective("sphinx-doc/sphinx", id, [])).toEqual({
      kind: "sphinx",
      nodeId: id,
    });
  });

  test("a repo outside the pinned table refuses", () => {
    expect(() => deriveTestDirective("unknown/repo", "test_x", [])).toThrow(/pinned/);
  });
});

describe("TEST_COMMANDS", () => {
  test("the twelve Lite repos are pinned with their official runners", () => {
    expect(Object.keys(TEST_COMMANDS).sort()).toEqual(
      [
        "astropy/astropy",
        "django/django",
        "matplotlib/matplotlib",
        "mwaskom/seaborn",
        "pallets/flask",
        "psf/requests",
        "pydata/xarray",
        "pylint-dev/pylint",
        "pytest-dev/pytest",
        "scikit-learn/scikit-learn",
        "sphinx-doc/sphinx",
        "sympy/sympy",
      ].sort(),
    );
  });

  test("django runs through runtests.py with the official flags", () => {
    expect(TEST_COMMANDS["django/django"]).toContain("./tests/runtests.py");
    expect(TEST_COMMANDS["django/django"]).toContain("--parallel 1");
    expect(TEST_COMMANDS["sympy/sympy"]).toContain("bin/test");
    expect(TEST_COMMANDS["sphinx-doc/sphinx"]).toContain("tox --current-env -epy39 -v --");
    expect(TEST_COMMANDS["psf/requests"]).toContain("pytest");
  });
});

describe("statusFromExec", () => {
  test("exit 0 passes", () => {
    expect(statusFromExec(ok("", 0), "django")).toBe("PASSED");
  });

  test("pytest exit 1 is a failed test; other exits are errors", () => {
    expect(statusFromExec(ok("1 failed", 1), "pytest")).toBe("FAILED");
    expect(statusFromExec(ok("no tests ran", 5), "pytest")).toBe("ERROR");
    expect(statusFromExec(ok("usage", 4), "pytest")).toBe("ERROR");
  });

  test("a timeout is TIMEOUT regardless of runner", () => {
    expect(statusFromExec({ ...ok("", 124), timedOut: true }, "django")).toBe("TIMEOUT");
    expect(statusFromExec({ ...ok("", 0), timedOut: true }, "pytest")).toBe("TIMEOUT");
  });

  test("django exit 1 diagnoses FAIL vs ERROR from the output tail", () => {
    expect(statusFromExec(ok("FAIL: test_x (m.C)\n1 failure", 1), "django")).toBe("FAILED");
    expect(statusFromExec(ok("ERROR: test_x (m.C)\n1 error", 1), "django")).toBe("ERROR");
  });

  test("sympy exit 1 diagnoses E vs F markers", () => {
    expect(statusFromExec(ok("test_ccode_Relational E", 1), "sympy")).toBe("ERROR");
    expect(statusFromExec(ok("test_ccode_Relational F", 1), "sympy")).toBe("FAILED");
    expect(statusFromExec(ok("something failed", 1), "sympy")).toBe("FAILED");
  });
});

describe("runSwebenchVerification", () => {
  test("runs each listed test individually and keys results by the dataset ids", async () => {
    const host = fakeHost(() => ok("", 0, 50));
    const outcome = await runSwebenchVerification(host, "img:1", instance(), "patch text", BUDGETS);
    expect(outcome.patchApplied).toBe(true);
    expect(outcome.results.failToPass).toEqual({
      "test_new_behavior (tests.test_x.NewTests)": "PASSED",
    });
    expect(outcome.results.passToPass).toEqual({
      "test_existing (tests.test_x.OldTests)": "PASSED",
    });
  });

  test("applies the model patch on stdin, resets test files, then applies the test patch", async () => {
    const host = fakeHost();
    const testPatch =
      "diff --git a/tests/test_x.py b/tests/test_x.py\n--- a/tests/test_x.py\n+++ b/tests/test_x.py\n";
    await runSwebenchVerification(host, "img:1", instance(), "patch text", BUDGETS);
    const commands = host.calls.map((call) => commandOf(call));
    const modelApplyIdx = commands.findIndex((c) => c.includes("git apply -v"));
    const resetIdx = commands.findIndex((c) => c.includes("git checkout abc123 --"));
    const testPatchIdx = host.calls.findIndex((call) => call.options.stdin === testPatch);
    expect(modelApplyIdx).toBeGreaterThanOrEqual(0);
    expect(resetIdx).toBeGreaterThan(modelApplyIdx);
    expect(testPatchIdx).toBeGreaterThan(resetIdx);
    // the model patch rode stdin, not the command line
    expect(host.calls[modelApplyIdx]!.options.stdin).toBe("patch text");
  });

  test("an empty patch skips application but still verifies (official --allow-empty semantics)", async () => {
    const host = fakeHost();
    const outcome = await runSwebenchVerification(host, "img:1", instance(), null, BUDGETS);
    expect(outcome.patchApplied).toBe(true);
    const commands = host.calls.map((call) => commandOf(call));
    expect(commands.filter((c) => c.includes("git apply"))).toHaveLength(1); // only the test patch
    expect(Object.values(outcome.results.failToPass)).toEqual(["PASSED"]);
  });

  test("a patch that fails both git apply and patch fallback errors every listed test without running any", async () => {
    const host = fakeHost((argv) => {
      const command = argv[argv.indexOf("sh") + 2] as string;
      if (command.includes("git apply") && !command.includes("test_x.py"))
        return ok("error: patch failed", 1);
      if (command.includes("patch --batch")) return ok("patch failed", 1);
      return ok();
    });
    const outcome = await runSwebenchVerification(
      host,
      "img:1",
      instance(),
      "broken patch",
      BUDGETS,
    );
    expect(outcome.patchApplied).toBe(false);
    expect(outcome.applyError).toMatch(/patch failed/);
    expect(Object.values(outcome.results.failToPass)).toEqual(["ERROR"]);
    expect(Object.values(outcome.results.passToPass)).toEqual(["ERROR"]);
    const testExecs = host.calls.filter((call) => commandOf(call).includes("runtests.py"));
    expect(testExecs).toHaveLength(0);
  });

  test("per-test commands run under the per-test budget", async () => {
    const host = fakeHost();
    await runSwebenchVerification(host, "img:1", instance(), null, BUDGETS);
    const testCall = host.calls.find((call) => commandOf(call).includes("runtests.py"))!;
    expect(testCall.options.timeoutMs).toBe(120_000);
    expect(commandOf(testCall)).toContain(
      "./tests/runtests.py --verbosity 2 --settings=test_sqlite --parallel 1",
    );
    expect(commandOf(testCall)).toContain("tests.test_x.NewTests.test_new_behavior");
  });

  test("once the suite budget is spent, remaining tests are TIMEOUT without exec", async () => {
    const host = fakeHost(() => ok("", 0, 900_000)); // each test burns 900s of suite budget
    const outcome = await runSwebenchVerification(host, "img:1", instance(), null, {
      perTestTimeoutMs: 120_000,
      suiteTimeoutMs: 900_000,
    });
    // F2P started before the cap (900s < 900s? no: 0 < 900s → runs), P2P's start
    // check sees accumulated 900s ≥ 900s cap → TIMEOUT without exec
    expect(outcome.results.failToPass).toEqual({
      "test_new_behavior (tests.test_x.NewTests)": "PASSED",
    });
    expect(outcome.results.passToPass).toEqual({
      "test_existing (tests.test_x.OldTests)": "TIMEOUT",
    });
    const testExecs = host.calls.filter((call) => commandOf(call).includes("runtests.py"));
    expect(testExecs).toHaveLength(1);
  });

  test("a test id that cannot form a directive is ERROR without exec, never silently missing", async () => {
    const defective = instance({
      expected_outcome: {
        test_patch: "diff --git a/tests/test_x.py b/tests/test_x.py\n",
        fail_to_pass: ["Field instances from abstract models are not equal."],
        pass_to_pass: [],
      },
    });
    const host = fakeHost();
    const outcome = await runSwebenchVerification(host, "img:1", defective, null, BUDGETS);
    expect(outcome.results.failToPass).toEqual({
      "Field instances from abstract models are not equal.": "ERROR",
    });
  });

  test("the verify container is destroyed even when a test exec throws", async () => {
    let destroyed = "";
    const throwingHost: VerifyHost = {
      async createContainer(name: string) {
        return { name };
      },
      async destroy(name: string) {
        destroyed = name;
      },
      async exec() {
        throw new Error("exec exploded");
      },
    };
    await expect(
      runSwebenchVerification(throwingHost, "img:1", instance(), null, BUDGETS),
    ).rejects.toThrow(/exec exploded/);
    expect(destroyed).toMatch(/tokencamp-verify-/);
  });
});
