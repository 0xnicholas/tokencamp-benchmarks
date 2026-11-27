import { extractMcqAnswer } from "./extract";
import type { ScoredRow } from "../../../core/types";

/** How one benchmark pulls the chosen letter out of a completion. */
export type McqExtractor = (text: string) => string | null;

/** One attempt's MCQ verdict: the letter the model named, and whether it is the target. */
export interface McqScore {
  readonly correct: boolean;
  readonly extracted: string | null;
  readonly answer: string;
}

/**
 * Deterministic MCQ scoring: extract the letter the completion names, compare
 * it with the instance's frozen target letter. A completion that names no
 * letter, or names a different one, scores incorrect — never "not evaluated"
 * (the ADR-0005 failure policy applied to the model layer).
 *
 * The extractor is a parameter because the two ported benchmarks use their
 * reference's own extractor (GPQA's pattern table, MMLU-Pro's CoT-tolerant one).
 */
export function scoreMcq(
  output: string | null,
  answer: string,
  extract: McqExtractor = extractMcqAnswer,
): McqScore {
  const target = answer.trim().toUpperCase();
  const extracted = output === null ? null : extract(output);
  return { correct: extracted !== null && extracted === target, extracted, answer: target };
}

/**
 * A run-level MCQ tally. The model layer's quality is a rate over the rows a
 * run produced (every epoch of every instance), not a per-attempt Quality Gate:
 * there is no "effective task" concept on Token Economics (GLOSSARY).
 */
export interface McqTally {
  readonly correct: number;
  readonly total: number;
  readonly instances: number;
}

export function tallyMcq(
  rows: readonly ScoredRow[],
  targetOf: (instanceId: string) => string | undefined,
  extract: McqExtractor = extractMcqAnswer,
): McqTally {
  let correct = 0;
  let total = 0;
  const instances = new Set<string>();
  for (const row of rows) {
    const target = targetOf(row.instanceId);
    if (target === undefined) {
      continue;
    }
    total++;
    instances.add(row.instanceId);
    if (scoreMcq(row.content, target, extract).correct) {
      correct++;
    }
  }
  return { correct, total, instances: instances.size };
}

/** `accuracy` is 0 for an empty tally — never NaN, never an invented rate. */
export function tallyMetrics(
  tally: McqTally,
): Readonly<Record<string, { readonly value: number }>> {
  return {
    accuracy: { value: tally.total === 0 ? 0 : tally.correct / tally.total },
    correct_answers: { value: tally.correct },
    total_questions: { value: tally.total },
    instances: { value: tally.instances },
  };
}
