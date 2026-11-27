import { describe, expect, test } from "bun:test";
import { extractMcqAnswer } from "./extract";
import { extractMmluProAnswer } from "./extract-mmlu-pro";
import { scoreMcq, tallyMcq, tallyMetrics } from "./score";

const targets: Readonly<Record<string, string>> = {
  "gpqa_diamond-0": "B",
  "gpqa_diamond-1": "D",
};
const targetOf = (id: string): string | undefined => targets[id];

describe("MCQ scoring", () => {
  test("a letter matching the target is correct, any other letter is not", () => {
    expect(scoreMcq("Answer: B", "B")).toEqual({ correct: true, extracted: "B", answer: "B" });
    expect(scoreMcq("Answer: C", "B")).toEqual({ correct: false, extracted: "C", answer: "B" });
  });

  test("the target letter is case- and whitespace-normalised", () => {
    expect(scoreMcq("Answer: b", " B ").correct).toBe(true);
  });

  test("no output and no letter both score incorrect — never 'not evaluated'", () => {
    expect(scoreMcq(null, "B")).toEqual({ correct: false, extracted: null, answer: "B" });
    expect(scoreMcq("I am not sure.", "B").correct).toBe(false);
  });

  test("MMLU-Pro's extractor reads CoT closers the shared table ignores", () => {
    const output = "Let's think step by step. 2x = 10, so x = 5. The answer is (D).";
    expect(extractMcqAnswer(output)).toBe("D");
    expect(extractMmluProAnswer(output)).toBe("D");
    expect(extractMcqAnswer("reasoning ... (H)")).toBe("H");
  });
});

describe("run-level MCQ tally", () => {
  test("counts every epoch row and the distinct instances behind them", () => {
    const tally = tallyMcq(
      [
        { instanceId: "gpqa_diamond-0", epoch: 1, content: "Answer: B" },
        { instanceId: "gpqa_diamond-0", epoch: 2, content: "Answer: B" },
        { instanceId: "gpqa_diamond-1", epoch: 1, content: "Answer: A" },
      ],
      targetOf,
    );
    expect(tally).toEqual({ correct: 2, total: 3, instances: 2 });
  });

  test("rows whose instance has no target are skipped, not scored wrong", () => {
    expect(tallyMcq([{ instanceId: "unknown", epoch: 1, content: "Answer: A" }], targetOf)).toEqual(
      { correct: 0, total: 0, instances: 0 },
    );
  });

  test("an empty tally reports accuracy 0, never NaN", () => {
    expect(tallyMetrics({ correct: 0, total: 0, instances: 0 }).accuracy).toEqual({ value: 0 });
  });
});
