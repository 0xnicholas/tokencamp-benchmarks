import type { TaskInstance, VerifierName } from "../datasets";
import type { AttemptVerification } from "../types";
import { verifyDropEmF1, type DropEmF1Detail } from "./drop-em-f1";
import { verifyGoldenFieldsExact, type GoldenFieldsDetail } from "./golden-fields-exact";
import { verifyMbppUnitTests, type CodeTestRunner } from "./mbpp-unit-tests";
import { DockerCodeTestRunner } from "./docker-code-runner";
import {
  verifySwebenchTestSuite,
  type SwebenchDetail,
  type SwebenchTestResults,
} from "./swebench-test-suite";

export type { DropEmF1Detail } from "./drop-em-f1";
export type { GoldenFieldsDetail } from "./golden-fields-exact";
export type {
  MbppTestResult,
  CodeTestRunner,
  CodeTestResult,
  CodeTestRun,
} from "./mbpp-unit-tests";
export type { SwebenchDetail, SwebenchTestResults, SandboxTestStatus } from "./swebench-test-suite";
export { DockerCodeTestRunner, buildDriverScript } from "./docker-code-runner";
export { extractCode, type ExtractCodeOptions } from "./mbpp-unit-tests";

/**
 * The shared detail shape for a verdict on output that could not be scored at
 * all (ADR-0005 failure policy): malformed, empty, or otherwise unparseable.
 * The attempt still counts — score 0, gate fail, never excluded.
 */
export interface InvalidOutputDetail {
  readonly outcome: "invalid-output";
  readonly reason: string;
}

export type VerifierDetail =
  | GoldenFieldsDetail
  | DropEmF1Detail
  | SwebenchDetail
  | InvalidOutputDetail;

export function invalidOutput(verifier: VerifierName, reason: string): AttemptVerification {
  return {
    verifier,
    gate: false,
    score: 0,
    detail: { outcome: "invalid-output", reason } satisfies InvalidOutputDetail,
  };
}

export interface VerifierDeps {
  /**
   * `mbpp_unit_tests` only: how hidden tests execute. Default is the pinned
   * ADR-0005 sandbox (python:3.12-slim, no network) via Docker.
   */
  readonly codeTestRunner?: CodeTestRunner;
  /**
   * `swebench_test_suite` only: the sandbox driver's per-test results
   * (ADR-0007). Required for the agentic type — a missing input is a wiring
   * bug and refuses loudly rather than scoring 0.
   */
  readonly testResults?: SwebenchTestResults;
}

/**
 * The Evaluation Engine's public entry (GLOSSARY): run a Task Instance's
 * Verifier (its `verifier` pointer, ADR-0005) on one attempt outcome and
 * produce the Quality Gate verdict, Quality Score, and per-unit detail.
 *
 * Total over attempt output: malformed or empty output produces a score-0,
 * gate-fail verdict (ADR-0005 failure policy) — it never throws for bad
 * output and never drops the row.
 */
export async function runVerifier(
  instance: TaskInstance,
  output: string | null,
  deps: VerifierDeps = {},
): Promise<AttemptVerification> {
  // Dispatch by task type — the envelope's discriminator (verifier.name is
  // CI-pinned 1:1 to it via TASK_TYPE_VERIFIER, so this is the same mapping).
  switch (instance.task_type) {
    case "structured_extraction":
      return verifyGoldenFieldsExact(instance, output);
    case "corpus_qa":
      return verifyDropEmF1(instance, output);
    case "code_generation":
      return verifyMbppUnitTests(
        instance,
        output,
        deps.codeTestRunner ?? new DockerCodeTestRunner(),
      );
    case "agentic_repo_task": {
      if (deps.testResults === undefined) {
        throw new Error(
          "swebench_test_suite requires the sandbox driver's per-test results (deps.testResults, ADR-0007) — a missing input is a wiring bug, not a scorable outcome",
        );
      }
      return verifySwebenchTestSuite(instance, deps.testResults);
    }
    default: {
      const exhaustive: never = instance;
      throw new Error(`unknown task type "${JSON.stringify(exhaustive)}"`);
    }
  }
}
