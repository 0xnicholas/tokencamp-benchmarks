import type { CorpusQaInstance, VerifierName } from "../datasets";
import type { AttemptVerification } from "../types";
import { getMetrics } from "./drop-eval";
import { invalidOutput, type InvalidOutputDetail } from "./index";

/**
 * Per-unit evidence for one `drop_em_f1` verdict (ADR-0005): the canonical
 * max-over-candidates EM/F1 and the prediction that was scored.
 */
export interface DropEmF1Detail {
  readonly outcome: "scored";
  /** Gold candidates considered: gold answers + validated answers. */
  readonly candidates: number;
  /** Canonical DROP exact match of the best candidate (0 or 1). */
  readonly em: number;
  /** Canonical DROP F1 of the best candidate (rounded to 2 decimals). */
  readonly f1: number;
  /** The attempt output as scored (whitespace-trimmed, otherwise verbatim). */
  readonly predicted: string;
}

/**
 * `drop_em_f1` (ADR-0005): the attempt's raw output is scored verbatim
 * (whitespace-trimmed) as a single-span prediction — answer formatting is the
 * Task Configuration's job, not the verifier's. EM and F1 are computed against
 * every gold candidate (each `answers` entry as one span, each
 * `validated_answers` entry as a multi-span set) and the maximum is taken —
 * the canonical `evaluate_json` rule, including its skip of candidates whose
 * first span is blank. Gate = EM; score = F1.
 *
 * Note the deliberate rounding edge: F1 ≥ 0.995 rounds to 1.0 while EM stays
 * 0, so `gate ⟺ score === 1.0` can be violated in that corner — the gate
 * tracks canonical EM exactly, and the bags genuinely differ there.
 */
export function verifyDropEmF1(
  instance: CorpusQaInstance,
  output: string | null,
): AttemptVerification {
  const verifier: VerifierName = "drop_em_f1";
  if (output === null || output.trim() === "") {
    return invalidOutput(verifier, "attempt output is empty");
  }
  const predicted = output.trim();
  const gold = instance.expected_outcome;
  const candidates: readonly (readonly string[])[] = [
    ...gold.answers.map((answer) => [answer] as const),
    ...gold.validated_answers,
  ];
  let em = 0;
  let f1 = 0;
  let considered = 0;
  for (const candidate of candidates) {
    // canonical empty-gold skip (dataset validation guarantees non-empty spans;
    // the ?? keeps length-0 candidates harmless rather than crashing)
    if ((candidate[0] ?? "").trim() === "") continue;
    considered++;
    const [candidateEm, candidateF1] = getMetrics([predicted], candidate);
    em = Math.max(em, candidateEm);
    f1 = Math.max(f1, candidateF1);
  }
  return {
    verifier,
    gate: em === 1,
    score: f1,
    detail: {
      outcome: "scored",
      candidates: considered,
      em,
      f1,
      predicted,
    } satisfies DropEmF1Detail,
  };
}

export type { InvalidOutputDetail };
