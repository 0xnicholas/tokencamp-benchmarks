import type { CodegenInstance, VerifierName } from "../datasets";
import type { AttemptVerification } from "../types";
import { buildDriverScript } from "./docker-code-runner";
import { invalidOutput, type InvalidOutputDetail } from "./index";

/**
 * One hidden test's verdict from the code-test runner. Timeouts are failures
 * that never ran to completion (ADR-0005: errors and timeouts count as failed
 * tests, never as "not evaluated").
 */
export interface CodeTestResult {
  readonly outcome: "passed" | "failed" | "error" | "timeout";
  /** null on pass; the assertion message or error repr otherwise. */
  readonly message: string | null;
}

/** One execution request composed by the MBPP orchestrator. */
export interface CodeTestRun {
  /** The full driver script (submission, then the tests' setup, then one test), fed on stdin. */
  readonly script: string;
  /** Verifier param `image` (pinned: python:3.12-slim, ADR-0005). */
  readonly image: string;
  /** True when verifier param `network` is false → run with no network. */
  readonly networkOff: boolean;
  /** Per-test cap: min(verifier param, remaining submission budget). */
  readonly timeoutMs: number;
}

/** How hidden tests execute — the seam between the verifier and Docker. */
export interface CodeTestRunner {
  /**
   * Make the pinned image local before any timed test runs (MBPP only). The
   * per-test and per-submission budgets must not pay for infrastructure: a
   * cold `docker run` spends its whole 10s timeout pulling `python:3.12-slim`
   * and scores correct code as three timeouts. Optional — in-memory runners
   * need nothing.
   */
  readonly prepare?: (image: string) => Promise<void>;
  readonly runTest: (run: CodeTestRun) => Promise<CodeTestResult>;
}

export interface MbppTestResult {
  readonly index: number;
  readonly test: string;
  readonly outcome: CodeTestResult["outcome"];
  readonly message: string | null;
}

export interface MbppDetail {
  readonly outcome: "scored";
  readonly total: number;
  readonly passed: number;
  /** Whether the submission was fenced (one leading markdown fence stripped). */
  readonly codeExtraction: "verbatim" | "fenced";
  readonly perTest: readonly MbppTestResult[];
}

const FENCE_OPEN = /^```[^\n]*\n/;

export interface ExtractCodeOptions {
  /**
   * Keep the output's leading whitespace instead of trimming it (default:
   * trim). MBPP completions are whole functions, but HumanEval's canonical
   * completion is a body-only fragment indented under the prompt's open def
   * (the upstream dataset's own `canonical_solution` and example solutions are
   * exactly that) — a leading trim turns valid Python into an
   * IndentationError, so the model layer asks for this (#29 wrap-up).
   */
  readonly preserveIndent?: boolean;
}

/**
 * Submission extraction (MBPP's verifier and HumanEval's model benchmark):
 * strip ONE leading markdown fence (with optional language tag) when the output
 * opens with one — everything through the last closing fence is the code,
 * trailing prose is dropped. Otherwise the output runs verbatim. One uniform
 * rule keeps scores comparable: formatting variance stays out of the scoring.
 */
export function extractCode(
  output: string,
  options: ExtractCodeOptions = {},
): {
  readonly code: string;
  readonly mode: "verbatim" | "fenced";
} {
  const code = options.preserveIndent === true ? output.trimEnd() : output.trim();
  // Fence detection ignores leading whitespace either way: a fence opener is
  // never indented code that must be preserved.
  const probe = code.trimStart();
  if (!FENCE_OPEN.test(probe)) {
    return { code, mode: "verbatim" };
  }
  const rest = probe.replace(FENCE_OPEN, "");
  const closeIndex = rest.lastIndexOf("```");
  return { code: (closeIndex >= 0 ? rest.slice(0, closeIndex) : rest).trimEnd(), mode: "fenced" };
}

interface MbppVerifierParams {
  readonly image: string;
  readonly network: boolean;
  readonly per_test_timeout_s: number;
  readonly total_timeout_s: number;
}

/**
 * `mbpp_unit_tests` (ADR-0005): each of the 3 hidden tests runs in its own
 * subprocess in the pinned `python:3.12-slim` image, no network; per-test
 * timeout 10s, per-submission budget 30s. Score = passed tests / 3; gate =
 * 3/3. Errors and timeouts count as failed tests — never "not evaluated".
 */
export async function verifyMbppUnitTests(
  instance: CodegenInstance,
  output: string | null,
  runner: CodeTestRunner,
): Promise<AttemptVerification> {
  const verifier: VerifierName = "mbpp_unit_tests";
  if (output === null || output.trim() === "") {
    return invalidOutput(verifier, "attempt output is empty");
  }
  const { code, mode } = extractCode(output);
  // The dataset freeze pins verifier params to ADR-0005's exact values (CI
  // asserts equality), so the pointer carries exactly these fields.
  const params = instance.verifier.params as unknown as MbppVerifierParams;
  const tests = instance.expected_outcome.tests;
  const setup = instance.initial_state.test_setup_code;

  // Image preflight, outside the submission budget: pulling the pinned image
  // is infrastructure, not part of any test's 10s (ADR-0005 amendment).
  await runner.prepare?.(params.image);

  const deadline = Date.now() + params.total_timeout_s * 1000;
  const perTest: MbppTestResult[] = [];
  for (const [index, test] of tests.entries()) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      perTest.push({
        index,
        test,
        outcome: "timeout",
        message: "submission time budget exhausted",
      });
      continue;
    }
    const result = await runner.runTest({
      script: buildDriverScript(setup, code, test),
      image: params.image,
      networkOff: params.network === false,
      timeoutMs: Math.min(params.per_test_timeout_s * 1000, remainingMs),
    });
    perTest.push({ index, test, outcome: result.outcome, message: result.message });
  }

  const passed = perTest.filter((entry) => entry.outcome === "passed").length;
  return {
    verifier,
    gate: passed === perTest.length,
    score: passed / perTest.length,
    detail: {
      outcome: "scored",
      total: perTest.length,
      passed,
      codeExtraction: mode,
      perTest,
    } satisfies MbppDetail,
  };
}

export type { InvalidOutputDetail };
