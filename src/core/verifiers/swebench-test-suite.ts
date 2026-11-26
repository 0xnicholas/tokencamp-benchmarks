import type { AgenticInstance, VerifierName } from "../datasets";
import type { AttemptVerification } from "../types";

/**
 * The sandbox driver's per-test results (ADR-0007 "Verification"): per-test
 * execution of the FAIL_TO_PASS and PASS_TO_PASS suites in a fresh container,
 * in SWE-bench report semantics. A test passes iff its status is exactly
 * "PASSED" (SWE-bench's `test_passed` rule) — FAILED, ERROR, TIMEOUT, and any
 * unknown status count as failures. A listed test missing from the results
 * counts as failed too: never "not evaluated" (ADR-0005).
 */
export type SandboxTestStatus = "PASSED" | "FAILED" | "ERROR" | "TIMEOUT";

export interface SwebenchTestResults {
  readonly failToPass: Readonly<Record<string, SandboxTestStatus>>;
  readonly passToPass: Readonly<Record<string, SandboxTestStatus>>;
}

export interface SwebenchPerTest {
  readonly testId: string;
  /** The sandbox's reported status; null when the result is missing entirely. */
  readonly status: string | null;
  readonly passed: boolean;
}

export interface SwebenchTestGroup {
  readonly total: number;
  readonly passed: number;
  readonly perTest: readonly SwebenchPerTest[];
}

export interface SwebenchDetail {
  readonly outcome: "scored";
  readonly failToPass: SwebenchTestGroup;
  readonly passToPass: SwebenchTestGroup;
  /** ADR-0005's resolution status, carried as evidence (gate is FULL). */
  readonly resolution: "FULL" | "PARTIAL" | "NO";
  /** True for the 6 Lite instances with no P2P list (p2p fraction = 1.0 vacuously). */
  readonly emptyPassToPass: boolean;
}

/**
 * `swebench_test_suite` (ADR-0005): SWE-bench grading semantics over the
 * sandbox driver's per-test results — execution mechanics are the agentic
 * sandbox ticket's (ADR-0007); this verifier consumes exactly that shape.
 *
 * Gate = FULL (all FAIL_TO_PASS and all PASS_TO_PASS tests pass; an empty P2P
 * list is vacuously all-pass). Score = mean(f2p fraction, p2p fraction), with
 * the empty-P2P fraction defined as 1.0 (no regression tests exist to fail) —
 * keeping the ADR-0005 formula well-defined on those instances.
 */
export function verifySwebenchTestSuite(
  instance: AgenticInstance,
  results: SwebenchTestResults,
): AttemptVerification {
  const verifier: VerifierName = "swebench_test_suite";
  const expected = instance.expected_outcome;

  const group = (
    testIds: readonly string[],
    statuses: Readonly<Record<string, SandboxTestStatus>>,
  ): SwebenchTestGroup => {
    const perTest = testIds.map((testId) => {
      const status = statuses[testId] ?? null;
      return { testId, status, passed: status === "PASSED" };
    });
    return {
      total: perTest.length,
      passed: perTest.filter((entry) => entry.passed).length,
      perTest,
    };
  };

  const failToPass = group(expected.fail_to_pass, results.failToPass);
  const passToPass = group(expected.pass_to_pass, results.passToPass);
  const emptyPassToPass = passToPass.total === 0;
  const p2pFraction = emptyPassToPass ? 1.0 : passToPass.passed / passToPass.total;
  const f2pFraction = failToPass.passed / failToPass.total;
  const score = (f2pFraction + p2pFraction) / 2;
  const gate =
    failToPass.passed === failToPass.total &&
    (emptyPassToPass || passToPass.passed === passToPass.total);
  const resolution = gate
    ? "FULL"
    : passToPass.passed === passToPass.total && failToPass.passed > 0
      ? "PARTIAL"
      : "NO";

  return {
    verifier,
    gate,
    score,
    detail: {
      outcome: "scored",
      failToPass,
      passToPass,
      resolution,
      emptyPassToPass,
    } satisfies SwebenchDetail,
  };
}
