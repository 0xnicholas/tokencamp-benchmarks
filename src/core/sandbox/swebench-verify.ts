/**
 * SWE-bench verification (ADR-0007 "Outcome, verification"): apply the model
 * patch to a fresh container from the same instance image, apply the golden
 * test patch, run each FAIL_TO_PASS / PASS_TO_PASS test individually, and
 * produce the per-test results the `swebench_test_suite` verifier consumes
 * (SwebenchTestResults). Everything here is harness overhead — verification
 * time never becomes tool cost, and nothing here returns metering records.
 */

import type { AgenticInstance } from "../datasets";
import type { ExecResult } from "./docker";
import type { SandboxTestStatus, SwebenchTestResults } from "../verifiers/swebench-test-suite";

/** The official per-repo runners (SWE-bench harness 2.1.8, Apache-2.0 — the same specs that built the pinned eval images). */
export const TEST_COMMANDS: Readonly<Record<string, string>> = {
  "django/django": "./tests/runtests.py --verbosity 2 --settings=test_sqlite --parallel 1",
  "sympy/sympy": "PYTHONWARNINGS='ignore::UserWarning,ignore::SyntaxWarning' bin/test -C --verbose",
  "sphinx-doc/sphinx": "tox --current-env -epy39 -v --",
  // The pytest-family repos share one per-test command. Per-test isolation
  // consumes exit codes, not parsed logs, so the log-shaping flags are only
  // here to bound output volume.
  "astropy/astropy": "pytest --no-header -rA --tb=no -p no:cacheprovider",
  "matplotlib/matplotlib": "pytest --no-header -rA --tb=no -p no:cacheprovider",
  "mwaskom/seaborn": "pytest --no-header -rA --tb=no -p no:cacheprovider",
  "pallets/flask": "pytest --no-header -rA --tb=no -p no:cacheprovider",
  "psf/requests": "pytest --no-header -rA --tb=no -p no:cacheprovider",
  "pydata/xarray": "pytest --no-header -rA --tb=no -p no:cacheprovider",
  "pylint-dev/pylint": "pytest --no-header -rA --tb=no -p no:cacheprovider",
  "pytest-dev/pytest": "pytest --no-header -rA --tb=no -p no:cacheprovider",
  "scikit-learn/scikit-learn": "pytest --no-header -rA --tb=no -p no:cacheprovider",
};

export type DirectiveKind = "django" | "sympy" | "pytest" | "sphinx";

export type TestDirective =
  | { readonly kind: "django"; readonly label: string }
  | { readonly kind: "sympy"; readonly fileArgs: readonly string[] }
  | { readonly kind: "pytest"; readonly nodeId: string }
  | { readonly kind: "sphinx"; readonly nodeId: string };

/**
 * One dataset test id → the per-test directive its repo's runner accepts.
 * Returns null for ids that cannot form a directive (the v1-era django
 * description strings) — the caller records them as ERROR, never silently
 * missing.
 */
export function deriveTestDirective(
  repo: string,
  testId: string,
  changedTestFiles: readonly string[],
): TestDirective | null {
  const baseCommand = TEST_COMMANDS[repo];
  if (baseCommand === undefined) {
    throw new Error(
      `repo "${repo}" is not in the pinned SWE-bench Lite runner table — refusing to guess a test command`,
    );
  }
  switch (repo) {
    case "django/django": {
      const match = /^(\S+) \(([^)]+)\)$/.exec(testId);
      if (match === null) return null;
      return { kind: "django", label: `${match[2]}.${match[1]}` };
    }
    case "sympy/sympy": {
      // sympy ids are bare function names; bin/test targets them as a keyword
      // filter over the test files the test patch touches.
      if (changedTestFiles.length === 0) return null;
      return {
        kind: "sympy",
        fileArgs: changedTestFiles.map((file) => `${file}::${testId}`),
      };
    }
    default: {
      // pytest-family and sphinx (pytest under tox) both accept node ids as-is.
      return { kind: repo === "sphinx-doc/sphinx" ? "sphinx" : "pytest", nodeId: testId };
    }
  }
}

/** Map one per-test exec to its SWE-bench status. Exit 124 = the timeout fired. */
export function statusFromExec(result: ExecResult, kind: DirectiveKind): SandboxTestStatus {
  if (result.timedOut || result.exitCode === 124) return "TIMEOUT";
  if (result.exitCode === 0) return "PASSED";
  if (kind === "django") {
    // unittest prints "FAIL: name" / "ERROR: name" summaries — diagnostic only
    return /(^|\n)ERROR: /.test(result.stdout) || /(^|\n)ERROR: /.test(result.stderr)
      ? "ERROR"
      : "FAILED";
  }
  if (kind === "sympy") {
    // sympy's verbose reporter marks errors 'E' and failures 'F'
    return /(^|\s)E(\s|$)/.test(result.stdout) ? "ERROR" : "FAILED";
  }
  // pytest: 1 = test failure; 2/3/4/5 (interrupted, internal, usage, no tests)
  return result.exitCode === 1 ? "FAILED" : "ERROR";
}

/** One test execution request the verification loop runs. */
interface TestRun {
  readonly group: "failToPass" | "passToPass";
  readonly testId: string;
  readonly status: SandboxTestStatus;
  readonly ran: boolean;
}

export interface SwebenchVerifyBudgets {
  /** Per-test wall-clock cap (ADR-0007: 120s). */
  readonly perTestTimeoutMs: number;
  /** Suite total wall-clock cap (ADR-0007: 1800s). */
  readonly suiteTimeoutMs: number;
}

export interface SwebenchVerificationOutcome {
  readonly results: SwebenchTestResults;
  readonly patchApplied: boolean;
  readonly testPatchApplied: boolean;
  /** Set when the model patch (or test patch) could not be applied. */
  readonly applyError: string | null;
  /** Harness overhead disclosure — never tool cost (ADR-0007). */
  readonly wallClockMs: number;
}

/** What verification needs from the container layer (structural — fakes welcome). */
export interface VerifyHost {
  readonly createContainer: (name: string, ref: string) => Promise<{ name: string }>;
  readonly destroy: (name: string) => Promise<void>;
  readonly exec: (
    containerName: string,
    argv: readonly string[],
    options: { timeoutMs: number; stdin?: string | null },
  ) => Promise<ExecResult>;
}

/** Changed test files from the golden test patch (sympy's keyword targets). */
function changedTestFilesOf(testPatch: string): string[] {
  const files = [...testPatch.matchAll(/^diff --git a\/(.+) b\/(.+)$/gm)].map((m) => m[2]!);
  const isTestModule = (path: string): boolean => {
    const base = path.split("/").at(-1) ?? "";
    return base.startsWith("test_") || path.includes("/tests/");
  };
  return files.filter(isTestModule);
}

const GIT_PREFIX = "cd /testbed && git config --global --add safe.directory /testbed && ";

/**
 * Full verification for one instance + model patch. Fresh container, network
 * off, official patch order (model patch → reset test files → test patch),
 * per-test execution under the pinned budgets.
 */
export async function runSwebenchVerification(
  host: VerifyHost,
  imageRef: string,
  instance: AgenticInstance,
  modelPatch: string | null,
  budgets: SwebenchVerifyBudgets,
): Promise<SwebenchVerificationOutcome> {
  const startedAt = performance.now();
  const container = await host.createContainer(
    `tokencamp-verify-${crypto.randomUUID().slice(0, 8)}`,
    imageRef,
  );
  const exec = async (
    command: string,
    options: { timeoutMs: number; stdin?: string | null },
  ): Promise<ExecResult> => {
    // POSIX sh: the harness-authored commands are POSIX-only, so the verify
    // phase runs on any image (alpine fixtures in tests, debian eval images
    // in production — both ship sh; only model run_command needs bash).
    return host.exec(container.name, ["sh", "-c", command], options);
  };

  try {
    await exec(`${GIT_PREFIX} true`, { timeoutMs: 30_000 });

    let patchApplied = true;
    let applyError: string | null = null;
    if (modelPatch !== null && modelPatch.trim() !== "") {
      const apply = await exec(`${GIT_PREFIX} git apply -v --whitespace=nowarn`, {
        timeoutMs: 300_000,
        stdin: modelPatch,
      });
      if (apply.exitCode !== 0) {
        // official fallback: POSIX patch with fuzz
        const fallback = await exec(`${GIT_PREFIX} patch --batch --fuzz=5 -p1`, {
          timeoutMs: 300_000,
          stdin: modelPatch,
        });
        if (fallback.exitCode !== 0) {
          patchApplied = false;
          applyError = `model patch failed to apply: ${(fallback.stderr || fallback.stdout || apply.stderr || apply.stdout).slice(0, 2000)}`;
        }
      }
    }

    let testPatchApplied = true;
    if (patchApplied) {
      const testPatch = instance.expected_outcome.test_patch;
      // official order: reset the test files to base before the test patch, so
      // model edits to test files can never conflict with the golden patch
      const testFiles = changedTestFilesOf(testPatch);
      if (testFiles.length > 0) {
        await exec(
          `${GIT_PREFIX} git checkout ${instance.initial_state.base_commit} -- ${testFiles.join(" ")}`,
          { timeoutMs: 120_000 },
        );
      }
      const apply = await exec(`${GIT_PREFIX} git apply -v --whitespace=nowarn`, {
        timeoutMs: 300_000,
        stdin: testPatch,
      });
      if (apply.exitCode !== 0) {
        testPatchApplied = false;
        applyError = `test patch failed to apply: ${(apply.stderr || apply.stdout).slice(0, 2000)}`;
      }
    }

    const outcomes: TestRun[] = [];
    if (patchApplied && testPatchApplied) {
      const testFiles = changedTestFilesOf(instance.expected_outcome.test_patch);
      // Suite budget meters accumulated test-exec wall-clock: deterministic,
      // and it never charges the model for harness orchestration gaps between
      // execs. A test that starts before the cap runs to its own per-test cap.
      let suiteElapsedMs = 0;
      for (const [group, testIds] of [
        ["failToPass", instance.expected_outcome.fail_to_pass],
        ["passToPass", instance.expected_outcome.pass_to_pass],
      ] as const) {
        for (const testId of testIds) {
          if (suiteElapsedMs >= budgets.suiteTimeoutMs) {
            // suite budget exhausted — never silently missing (ADR-0005: a
            // listed test that did not run counts as failed; TIMEOUT is the
            // honest status for "did not complete within budget")
            outcomes.push({ group, testId, status: "TIMEOUT", ran: false });
            continue;
          }
          const directive = deriveTestDirective(instance.initial_state.repo, testId, testFiles);
          if (directive === null) {
            outcomes.push({ group, testId, status: "ERROR", ran: false });
            continue;
          }
          const command = perTestCommand(instance.initial_state.repo, directive);
          const result = await exec(command, {
            timeoutMs: budgets.perTestTimeoutMs,
          });
          suiteElapsedMs += result.wallClockMs;
          outcomes.push({
            group,
            testId,
            status: statusFromExec(result, directive.kind),
            ran: true,
          });
        }
      }
    } else {
      for (const [group, testIds] of [
        ["failToPass", instance.expected_outcome.fail_to_pass],
        ["passToPass", instance.expected_outcome.pass_to_pass],
      ] as const) {
        for (const testId of testIds) {
          outcomes.push({ group, testId, status: "ERROR", ran: false });
        }
      }
    }

    const group = (name: "failToPass" | "passToPass"): Record<string, SandboxTestStatus> =>
      Object.fromEntries(outcomes.filter((o) => o.group === name).map((o) => [o.testId, o.status]));

    return {
      results: {
        failToPass: group("failToPass"),
        passToPass: group("passToPass"),
      },
      patchApplied,
      testPatchApplied,
      applyError,
      wallClockMs: Math.round(performance.now() - startedAt),
    };
  } finally {
    await host.destroy(container.name).catch(() => {});
  }
}

/** The per-test command for one directive — the pinned runner + the directive. */
function perTestCommand(repo: string, directive: TestDirective): string {
  const base = TEST_COMMANDS[repo]!;
  switch (directive.kind) {
    case "django":
      return `${base} ${directive.label}`;
    case "sympy":
      return `${base} ${directive.fileArgs.map(shq).join(" ")}`;
    case "pytest":
      return `${base} ${shq(directive.nodeId)}`;
    case "sphinx":
      return `${base} ${shq(directive.nodeId)}`;
  }
}

/** POSIX single-quote escaping for node ids and keyword args. */
function shq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
