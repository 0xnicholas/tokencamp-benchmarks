/**
 * SWE-bench verification (ADR-0007 "Outcome, verification"): apply the model
 * patch to a fresh container from the same instance image, apply the golden
 * test patch, run the FAIL_TO_PASS / PASS_TO_PASS tests, and produce the
 * per-test results the `swebench_test_suite` verifier consumes
 * (SwebenchTestResults). Everything here is harness overhead — verification
 * time never becomes tool cost, and nothing here returns metering records.
 *
 * Two execution shapes, both official (SWE-bench harness 2.1.8) parity:
 *
 * - **Per-test exec** (django labels, pytest/sphinx node ids): one exec per
 *   listed test, verdict from its exit code, under the pinned per-test budget.
 * - **One runner invocation per instance** for the repos whose frozen ids are
 *   not selectable as a single test — sympy's bare test names (the runner has
 *   no per-test selector on the pinned commits) and django's docstring "ids"
 *   (django prints a test's docstring, not its id, at `--verbosity 2`, and the
 *   dataset captured those lines). Statuses come from the official log parsers
 *   (`parseLogDjango` / `parseLogSympy`); an id the log never mentions is a
 *   failure, exactly like official's `test_passed` lookup.
 */

import type { AgenticInstance } from "../datasets";
import type { ExecResult } from "./docker";
import { SWEBENCH_ENV_ACTIVATION } from "./docker";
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

/** The runners whose verdict comes from one exec's exit code. */
export type PerTestKind = "django" | "pytest" | "sphinx";

export type TestDirective =
  | { readonly kind: "django"; readonly label: string }
  | { readonly kind: "sympy"; readonly testId: string }
  | { readonly kind: "pytest"; readonly nodeId: string }
  | { readonly kind: "sphinx"; readonly nodeId: string };

export type DirectiveKind = TestDirective["kind"];

/**
 * One dataset test id → how its repo's runner reaches it.
 *
 * `null` means the id cannot select a test at all: django's docstring "ids"
 * (a test whose docstring django prints instead of the id — see `parseLogDjango`).
 * Those are resolved by the module-level run, never silently dropped.
 */
export function deriveTestDirective(repo: string, testId: string): TestDirective | null {
  if (TEST_COMMANDS[repo] === undefined) {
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
    case "sympy/sympy":
      // Bare test names: no per-test selector exists on the pinned sympy
      // commits, so the whole changed test files run and the log is parsed.
      return { kind: "sympy", testId };
    default:
      // pytest-family and sphinx (pytest under tox) both accept node ids as-is.
      return { kind: repo === "sphinx-doc/sphinx" ? "sphinx" : "pytest", nodeId: testId };
  }
}

/** Map one per-test exec to its SWE-bench status. Exit 124 = the timeout fired. */
export function statusFromExec(result: ExecResult, kind: PerTestKind): SandboxTestStatus {
  if (result.timedOut || result.exitCode === 124) return "TIMEOUT";
  if (result.exitCode === 0) return "PASSED";
  if (kind === "django") {
    // unittest prints "FAIL: name" / "ERROR: name" summaries — diagnostic only
    return /(^|\n)ERROR: /.test(result.stdout) || /(^|\n)ERROR: /.test(result.stderr)
      ? "ERROR"
      : "FAILED";
  }
  // pytest: 1 = test failure; 2/3/4/5 (interrupted, internal, usage, no tests)
  return result.exitCode === 1 ? "FAILED" : "ERROR";
}

/**
 * Every repo-relative path a patch touches. `diff --git a/x b/x` is the
 * canonical line; `+++ b/x` covers hand-written patches. Official resets
 * *every* file in the test patch (`DIFF_MODIFIED_FILE_REGEX = r"--- a/(.*)"`),
 * not just the test-looking ones — a model edit to any of them would otherwise
 * conflict with the golden test patch.
 */
export function changedFilesOf(patch: string): readonly string[] {
  const byHeader = [...patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map((m) => m[1]!);
  if (byHeader.length > 0) return [...new Set(byHeader)];
  const byTarget = [...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!);
  return [...new Set(byTarget)];
}

/** Path segments that mark a directory as holding tests (django, pylint, pytest, sympy). */
const TEST_DIRECTORIES = new Set(["test", "tests", "testing"]);

/**
 * True for a test module by naming convention *or* location — django's
 * `tests/expressions/tests.py`, pylint's `tests/checkers/unittest_misc.py` and
 * pytest's `testing/python/fixtures.py` all carry tests without a `test_` /
 * `/tests/` match on their basename.
 */
export function isTestModulePath(path: string): boolean {
  if (!path.endsWith(".py")) return false;
  const segments = path.split("/");
  const base = segments.at(-1) ?? "";
  return (
    base.startsWith("test_") ||
    base.endsWith("_test.py") ||
    base === "tests.py" ||
    base.startsWith("unittest_") ||
    segments.slice(0, -1).some((segment) => TEST_DIRECTORIES.has(segment))
  );
}

/** The test modules a patch touches — sympy's file-level run targets these. */
export function changedTestFilesOf(patch: string): readonly string[] {
  return changedFilesOf(patch).filter(isTestModulePath);
}

/**
 * Files the reset step can restore to base_commit. Official parses
 * `--- a/(.*)`, which excludes files the patch *adds* (`--- /dev/null`) —
 * those do not exist at base and would fail `git checkout` for the whole path
 * list, leaving the files that do exist un-reset. Five Lite instances mix added
 * and modified test files, so the distinction matters.
 */
export function resettableFilesOf(patch: string): readonly string[] {
  return [...new Set([...patch.matchAll(/^--- a\/(.+)$/gm)].map((m) => m[1]!))];
}

/**
 * `tests/expressions/tests.py` → `expressions.tests` — official
 * `get_test_directives` strips the `tests/` prefix and dots the slashes, so
 * django's runner gets module labels.
 */
export function djangoModuleOf(path: string): string | null {
  if (!path.endsWith(".py")) return null;
  const stem = path.slice(0, -".py".length);
  const relative = stem.startsWith("tests/") ? stem.slice("tests/".length) : stem;
  return relative.split("/").join(".");
}

/**
 * Official `parse_log_django` (harness 2.1.8): at `--verbosity 2` unittest
 * prints `id ... ok`, or — for a test with a docstring — the docstring's first
 * line in place of the id. The frozen dataset captured whichever line django
 * printed, so the log, not the id form, is the authority on a django verdict.
 */
export function parseLogDjango(log: string): Map<string, SandboxTestStatus> {
  const statuses = new Map<string, SandboxTestStatus>();
  const record = (test: string | undefined, status: SandboxTestStatus): void => {
    if (test !== undefined && test.trim() !== "") statuses.set(test, status);
  };

  let previous: string | null = null;
  for (const raw of log.split("\n")) {
    const line = raw.trim();

    // This isn't ideal but the test output spans multiple lines
    if (line.includes("--version is equivalent to version")) {
      record("--version is equivalent to version", "PASSED");
    }
    if (line.includes(" ... ")) previous = line.split(" ... ")[0] ?? null;

    const passSuffix = [" ... ok", " ... OK", " ...  OK"].find((suffix) => line.endsWith(suffix));
    if (passSuffix !== undefined) {
      // See official: django__django-7188 interleaves a migration line
      const test = line.startsWith("Applying sites.0002_alter_domain_unique...test_no_migrations")
        ? line.split("...").at(-1)!.trim()
        : line.slice(0, -passSuffix.length);
      record(test, "PASSED");
    } else if (line.includes(" ... skipped")) {
      // Official records SKIPPED, which its grading counts as not passed.
      record(line.split(" ... skipped")[0], "FAILED");
    } else if (line.endsWith(" ... FAIL")) {
      record(line.split(" ... FAIL")[0], "FAILED");
    } else if (line.startsWith("FAIL:")) {
      record(line.split(/\s+/)[1], "FAILED");
    } else if (line.endsWith(" ... ERROR")) {
      record(line.split(" ... ERROR")[0], "ERROR");
    } else if (line.startsWith("ERROR:")) {
      record(line.split(/\s+/)[1], "ERROR");
    } else if (line.startsWith("ok") && previous !== null) {
      // The test passed but extra output (incl. newlines) sat between "..." and "ok"
      record(previous, "PASSED");
    }
  }

  // Multiline prints that break the "id ... ok" line, as official's parser notes.
  const multiline = [
    /^(.*?)\s\.\.\.\sTesting against Django installed in ([\s\S]*?) silenced\)\.\nok$/gm,
    /^(.*?)\s\.\.\.\sInternal Server Error: \/([\s\S]*)\/\nok$/gm,
    /^(.*?)\s\.\.\.\sSystem check identified no issues \(0 silenced\)\nok$/gm,
  ];
  for (const pattern of multiline) {
    for (const match of log.matchAll(pattern)) record(match[1], "PASSED");
  }
  return statuses;
}

/**
 * Official `parse_log_sympy` (harness 2.1.8): the verbose reporter prints
 * `test_name ok` / ` F` / ` E`, keyed by the bare test name the dataset lists.
 */
export function parseLogSympy(log: string): Map<string, SandboxTestStatus> {
  const statuses = new Map<string, SandboxTestStatus>();

  // Traceback headers: `... tests/test_arit.py:123: ...` marks a failure
  for (const match of log.matchAll(/(_*) (.*)\.py:(.*) (_*)/g)) {
    statuses.set(`${match[2]}.py:${match[3]}`, "FAILED");
  }

  for (const raw of log.split("\n")) {
    let line = raw.trim();
    if (!line.startsWith("test_")) continue;
    if (line.endsWith("[FAIL]") || line.endsWith("[OK]")) {
      line = line.slice(0, line.lastIndexOf("[")).trim();
    }
    if (line.endsWith(" E")) {
      statuses.set(line.split(/\s+/)[0]!, "ERROR");
    } else if (line.endsWith(" F")) {
      statuses.set(line.split(/\s+/)[0]!, "FAILED");
    } else if (line.endsWith(" ok")) {
      statuses.set(line.split(/\s+/)[0]!, "PASSED");
    }
  }
  return statuses;
}

/** One listed test and where its verdict comes from. */
interface TestRun {
  readonly group: "failToPass" | "passToPass";
  readonly testId: string;
  readonly status: SandboxTestStatus;
}

export interface SwebenchVerifyBudgets {
  /** Per-test wall-clock cap (ADR-0007: 120s). */
  readonly perTestTimeoutMs: number;
  /** Suite total wall-clock cap (ADR-0007: 1800s). */
  readonly suiteTimeoutMs: number;
}

export interface SwebenchVerifyOptions {
  /**
   * Shell prefix that puts the eval image's `testbed` env on PATH (official
   * `eval.sh` parity, default `SWEBENCH_ENV_ACTIVATION`). Empty for fixtures
   * whose image has no conda (the alpine integration tests).
   */
  readonly envActivation?: string;
}

export interface SwebenchVerificationOutcome {
  readonly results: SwebenchTestResults;
  readonly patchApplied: boolean;
  readonly testPatchApplied: boolean;
  /** Set when the model patch (or test patch) could not be applied. */
  readonly applyError: string | null;
  /** Harness overhead disclosure — never tool cost (ADR-0007). */
  readonly wallClockMs: number;
  /** The shell prefix the run used, disclosed with the row. */
  readonly envActivation: string;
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

const GIT_PREFIX = "cd /testbed && git config --global --add safe.directory /testbed && ";

/** Run one command on each side of a `sh -c`, quoting the patch names. */
const joinPaths = (paths: readonly string[]): string => paths.map(shq).join(" ");

/**
 * Full verification for one instance + model patch. Fresh container, network
 * off, official patch order (model patch → reset every test-patch file →
 * test patch), then per-test exec plus the log-parsed runner invocations the
 * unfixable-selector repos need, all under the pinned budgets.
 */
export async function runSwebenchVerification(
  host: VerifyHost,
  imageRef: string,
  instance: AgenticInstance,
  modelPatch: string | null,
  budgets: SwebenchVerifyBudgets,
  options: SwebenchVerifyOptions = {},
): Promise<SwebenchVerificationOutcome> {
  const startedAt = performance.now();
  const envActivation = options.envActivation ?? SWEBENCH_ENV_ACTIVATION;
  const withEnv = (command: string): string => `${envActivation}${command}`;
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
    // in production — both ship sh; only the model's run_command needs bash).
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

    const testPatch = instance.expected_outcome.test_patch;
    const testPatchFiles = changedFilesOf(testPatch);

    let testPatchApplied = true;
    if (patchApplied) {
      // official order: reset the test files to base before the test patch, so
      // model edits can never conflict with the golden patch. Every file the
      // patch modifies (official `--- a/...`), not just the test-looking ones.
      const resettable = resettableFilesOf(testPatch);
      if (resettable.length > 0) {
        await exec(
          `${GIT_PREFIX} git checkout ${instance.initial_state.base_commit} -- ${joinPaths(resettable)}`,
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

    const repo = instance.initial_state.repo;
    const results = (outcomes: readonly TestRun[]): SwebenchTestResults => {
      const group = (name: "failToPass" | "passToPass"): Record<string, SandboxTestStatus> =>
        Object.fromEntries(
          outcomes.filter((o) => o.group === name).map((o) => [o.testId, o.status]),
        );
      return { failToPass: group("failToPass"), passToPass: group("passToPass") };
    };

    if (!patchApplied || !testPatchApplied) {
      // never-drop-row: official's instance-error mapping records every listed
      // test as an error; the gate fails, the attempt still produces a row.
      const outcomes: TestRun[] = [
        ...instance.expected_outcome.fail_to_pass.map(
          (testId) => ({ group: "failToPass", testId, status: "ERROR" }) as const,
        ),
        ...instance.expected_outcome.pass_to_pass.map(
          (testId) => ({ group: "passToPass", testId, status: "ERROR" }) as const,
        ),
      ];
      return {
        results: results(outcomes),
        patchApplied,
        testPatchApplied,
        applyError,
        wallClockMs: Math.round(performance.now() - startedAt),
        envActivation,
      };
    }

    const listed = [
      ...instance.expected_outcome.fail_to_pass.map((testId) => ({
        group: "failToPass" as const,
        testId,
      })),
      ...instance.expected_outcome.pass_to_pass.map((testId) => ({
        group: "passToPass" as const,
        testId,
      })),
    ];
    const directiveFor = new Map<string, TestDirective | null>();

    // Suite budget meters accumulated runner wall-clock: deterministic, and it
    // never charges the model for harness orchestration gaps between execs.
    // A test that starts before the cap runs to its own per-test cap; the
    // remainder is TIMEOUT without exec.
    let suiteElapsedMs = 0;
    const remainingSuiteMs = (): number => budgets.suiteTimeoutMs - suiteElapsedMs;

    const fromLog = new Map<string, SandboxTestStatus>();
    // A log-parsed id the run never mentions is a failure only if the run
    // finished; a skipped/timed-out run cannot speak to it at all, and a run
    // with no target is an evaluation error — never a silent verdict.
    type LogRunState = "not-run" | "timeout" | "complete";
    const logRunState: Record<"django" | "sympy", LogRunState> = {
      django: "not-run",
      sympy: "not-run",
    };

    const runLogGroup = async (
      kind: "django" | "sympy",
      command: string,
      parse: (log: string) => Map<string, SandboxTestStatus>,
    ): Promise<void> => {
      if (remainingSuiteMs() <= 0) {
        logRunState[kind] = "timeout";
        return;
      }
      const result = await exec(withEnv(command), { timeoutMs: Math.max(1, remainingSuiteMs()) });
      suiteElapsedMs += result.wallClockMs;
      for (const [testId, status] of parse(`${result.stdout}\n${result.stderr}`)) {
        fromLog.set(testId, status);
      }
      logRunState[kind] = result.timedOut ? "timeout" : "complete";
    };

    for (const { testId } of listed) {
      if (!directiveFor.has(testId)) directiveFor.set(testId, deriveTestDirective(repo, testId));
    }
    const directives = [...directiveFor.values()];

    if (directives.some((directive) => directive?.kind === "sympy")) {
      const files = changedTestFilesOf(testPatch);
      if (files.length === 0) {
        // No test module in the patch: a sympy id is unselectable, so the run
        // would sweep the whole suite (hours). Refuse loudly per id instead.
        for (const directive of directives) {
          if (directive?.kind === "sympy") fromLog.set(directive.testId, "ERROR");
        }
      } else {
        await runLogGroup("sympy", `${TEST_COMMANDS[repo]!} ${joinPaths(files)}`, parseLogSympy);
      }
    }

    if (repo === "django/django" && directives.some((directive) => directive === null)) {
      const modules = testPatchFiles
        .map(djangoModuleOf)
        .filter((module): module is string => module !== null);
      if (modules.length > 0) {
        await runLogGroup(
          "django",
          `${TEST_COMMANDS[repo]!} ${joinPaths(modules)}`,
          parseLogDjango,
        );
      }
    }

    const outcomes: TestRun[] = [];
    for (const { group, testId } of listed) {
      const directive = directiveFor.get(testId) ?? null;
      if (directive === null || directive.kind === "sympy") {
        const kind = directive === null ? "django" : "sympy";
        const state = logRunState[kind];
        const status =
          fromLog.get(testId) ??
          (state === "complete" ? "FAILED" : state === "timeout" ? "TIMEOUT" : "ERROR");
        outcomes.push({ group, testId, status });
        continue;
      }
      if (remainingSuiteMs() <= 0) {
        outcomes.push({ group, testId, status: "TIMEOUT" });
        continue;
      }
      const result = await exec(withEnv(perTestCommand(repo, directive)), {
        timeoutMs: budgets.perTestTimeoutMs,
      });
      suiteElapsedMs += result.wallClockMs;
      outcomes.push({ group, testId, status: statusFromExec(result, directive.kind) });
    }

    return {
      results: results(outcomes),
      patchApplied,
      testPatchApplied,
      applyError,
      wallClockMs: Math.round(performance.now() - startedAt),
      envActivation,
    };
  } finally {
    await host.destroy(container.name).catch(() => {});
  }
}

/** The per-test command for one directive — the pinned runner + the directive. */
function perTestCommand(repo: string, directive: TestDirective & { kind: PerTestKind }): string {
  const base = TEST_COMMANDS[repo]!;
  switch (directive.kind) {
    case "django":
      return `${base} ${directive.label}`;
    case "pytest":
      return `${base} ${shq(directive.nodeId)}`;
    case "sphinx":
      return `${base} ${shq(directive.nodeId)}`;
  }
}

/** POSIX single-quote escaping for node ids and patch paths. */
function shq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
