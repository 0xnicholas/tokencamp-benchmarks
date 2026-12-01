import { describe, expect, test } from "bun:test";
import { aggregateIfEval, ifevalRunLevelScores, type ScoredCheck } from "./metrics";

const check = (
  all: boolean,
  followed: boolean[],
): {
  instanceId: string;
  strict: { followedAllInstructions: boolean; followInstructionList: boolean[] };
  loose: { followedAllInstructions: boolean; followInstructionList: boolean[] };
} => ({
  instanceId: "ifeval-1",
  strict: { followedAllInstructions: all, followInstructionList: followed },
  loose: { followedAllInstructions: all, followInstructionList: followed },
});

describe("aggregateIfEval (canonical print_report semantics)", () => {
  test("prompt-level and instruction-level aggregate independently", () => {
    const checks: readonly ScoredCheck[] = [
      { ...check(true, [true, true]), instanceId: "a" },
      { ...check(false, [true, false]), instanceId: "b" },
      { ...check(false, [false, false, false]), instanceId: "c" },
    ];
    const aggregate = aggregateIfEval(checks);
    // prompt-level: 1 of 3 prompts followed everything.
    expect(aggregate.promptStrict).toBeCloseTo(1 / 3);
    // instruction-level: 3 of 7 instructions followed (the aggregate, not the mean of fractions).
    expect(aggregate.instStrict).toBeCloseTo(3 / 7);
    expect(aggregate.prompts).toBe(3);
    expect(aggregate.instructions).toBe(7);
  });

  test("strict and loose aggregate from their own verdicts", () => {
    const mk = (strict: boolean[], loose: boolean[]): ScoredCheck => ({
      instanceId: "a",
      strict: { followedAllInstructions: strict.every(Boolean), followInstructionList: strict },
      loose: { followedAllInstructions: loose.every(Boolean), followInstructionList: loose },
    });
    const aggregate = aggregateIfEval([mk([true, false], [true, true])]);
    expect(aggregate.promptStrict).toBe(0);
    expect(aggregate.promptLoose).toBe(1);
    expect(aggregate.instStrict).toBeCloseTo(0.5);
    expect(aggregate.instLoose).toBe(1);
  });

  test("the empty tally reports zeros, never NaN", () => {
    const aggregate = aggregateIfEval([]);
    expect(aggregate).toEqual({
      promptStrict: 0,
      instStrict: 0,
      promptLoose: 0,
      instLoose: 0,
      prompts: 0,
      instructions: 0,
    });
    const [scores] = ifevalRunLevelScores([]);
    expect(scores!.metrics.prompt_strict).toEqual({ value: 0 });
    expect(scores!.metrics.instructions).toEqual({ value: 0 });
  });

  test("the run-level block carries the four canonical metric names", () => {
    const [scores] = ifevalRunLevelScores([check(true, [true])]);
    expect(scores!.name).toBe("ifeval");
    expect(Object.keys(scores!.metrics)).toEqual([
      "prompt_strict",
      "inst_strict",
      "prompt_loose",
      "inst_loose",
      "prompts",
      "instructions",
    ]);
  });
});
