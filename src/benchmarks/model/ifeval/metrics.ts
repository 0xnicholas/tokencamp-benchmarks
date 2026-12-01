import type { RunLevelScore, ScoredRow } from "../../../core/types";
import type { ResponseCheck } from "./check";

/**
 * The four canonical IFEval metrics, ported from
 * `instruction_following_eval/evaluation_lib.py`'s `print_report`:
 *
 * - prompt-level accuracy: the fraction of prompts (instances × epochs) where
 *   every instruction was followed;
 * - instruction-level accuracy: total followed instructions ÷ total
 *   instructions, aggregated across all prompts (the canonical aggregate —
 *   equal to the mean per-prompt fraction only when every prompt carries the
 *   same instruction count).
 *
 * Strict and loose each report both levels, giving the four headline numbers
 * (`prompt_strict`, `inst_strict`, `prompt_loose`, `inst_loose`). Rows the
 * benchmark cannot score (unknown instance, null output) count as un-followed
 * — the canonical scorer never skips a prompt, and transport failures are
 * still prompts the model was asked (ADR-0005's failure policy applied to the
 * model layer).
 */

export interface ScoredCheck {
  readonly instanceId: string;
  readonly strict: ResponseCheck;
  readonly loose: ResponseCheck;
}

export interface IfEvalAggregate {
  readonly promptStrict: number;
  readonly instStrict: number;
  readonly promptLoose: number;
  readonly instLoose: number;
  readonly prompts: number;
  readonly instructions: number;
}

/** The canonical aggregation over one scored row per (instance, epoch) attempt. */
export function aggregateIfEval(checks: readonly ScoredCheck[]): IfEvalAggregate {
  let promptStrictCorrect = 0;
  let promptLooseCorrect = 0;
  let instructionCorrect = 0;
  let instructionTotal = 0;
  let instructionLooseCorrect = 0;
  for (const check of checks) {
    if (check.strict.followedAllInstructions) promptStrictCorrect += 1;
    if (check.loose.followedAllInstructions) promptLooseCorrect += 1;
    instructionTotal += check.strict.followInstructionList.length;
    instructionCorrect += check.strict.followInstructionList.filter(Boolean).length;
    instructionLooseCorrect += check.loose.followInstructionList.filter(Boolean).length;
  }
  const prompts = checks.length;
  const rate = (correct: number, total: number): number => (total === 0 ? 0 : correct / total);
  return {
    promptStrict: rate(promptStrictCorrect, prompts),
    instStrict: rate(instructionCorrect, instructionTotal),
    promptLoose: rate(promptLooseCorrect, prompts),
    instLoose: rate(instructionLooseCorrect, instructionTotal),
    prompts,
    instructions: instructionTotal,
  };
}

/** The run-level score block: one entry carrying the four metrics plus counts. */
export function ifevalRunLevelScores(checks: readonly ScoredCheck[]): readonly RunLevelScore[] {
  const aggregate = aggregateIfEval(checks);
  return [
    {
      name: "ifeval",
      metrics: {
        prompt_strict: { value: aggregate.promptStrict },
        inst_strict: { value: aggregate.instStrict },
        prompt_loose: { value: aggregate.promptLoose },
        inst_loose: { value: aggregate.instLoose },
        prompts: { value: aggregate.prompts },
        instructions: { value: aggregate.instructions },
      },
    },
  ];
}

/** Unused-parameter guard for the row shape the benchmark maps into checks. */
export type Row = ScoredRow;
