import { describe, expect, test } from "bun:test";
import type { MmluProFewShot, MmluProInstance } from "../../../core/datasets";
import { runBenchmark } from "../../../core/runner";
import {
  createMmluProBenchmark,
  formatMmluProExample,
  MMLU_PRO_COT_FALLBACK,
  renderMmluProPrompt,
} from ".";
import { makeStubResolver } from "../testing";

const SEED = {
  name: "mmlu-pro",
  version: "TIGER-Lab/MMLU-Pro@test",
  license: "Apache-2.0",
  source_url: "https://example.test/mmlu-pro",
};

const instance = (
  id: string,
  category: string,
  answer: string,
  question = `Question for ${id}?`,
  options = ["one", "two", "three"],
): MmluProInstance => ({
  id,
  benchmark: "mmlu_pro",
  seed: SEED,
  input: { question, options, category, source: `src-${category}`, question_id: 0 },
  target: { answer },
  contamination: { disclosed: true, notes: "test fixture" },
});

const instances: readonly MmluProInstance[] = [
  instance("mmlu_pro-0", "math", "A"),
  instance("mmlu_pro-1", "math", "B"),
  instance("mmlu_pro-2", "law", "C"),
];

const fewShot: MmluProFewShot = {
  math: [{ question: "What is 1+1?", options: ["2", "3"], cot_content: "A: Two." }],
  law: [],
};

describe("MMLU-Pro prompt (ported reference semantics)", () => {
  test("an example strips the 'A: ' prefix and letters its options", () => {
    expect(formatMmluProExample("What is 1+1?", ["2", "3"], "A: Two.")).toBe(
      "Question: What is 1+1?\nOptions: A. 2\nB. 3\nAnswer: Two.\n\n",
    );
  });

  test("an example without CoT falls back to the canonical phrase", () => {
    expect(formatMmluProExample("Q?", ["x", "y"], "")).toContain(
      `Answer: ${MMLU_PRO_COT_FALLBACK}\n\n`,
    );
  });

  test("the 5-shot prompt carries the category preamble, its examples, then the question", () => {
    const prompt = renderMmluProPrompt(instances[0]!, fewShot);
    expect(
      prompt.startsWith("The following are multiple choice questions (with answers) about math."),
    ).toBe(true);
    expect(prompt).toContain('output the answer in the format of "The answer is (X)" at the end.');
    expect(prompt).toContain("Question: What is 1+1?");
    expect(
      prompt.endsWith(
        `Question: Question for mmlu_pro-0?\nOptions: A. one\nB. two\nC. three\nAnswer: ${MMLU_PRO_COT_FALLBACK}\n\n`,
      ),
    ).toBe(true);
  });

  test("a category without examples still renders the same output format", () => {
    const prompt = renderMmluProPrompt(instances[2]!, fewShot);
    expect(prompt).toContain("about law.");
    expect(prompt).not.toContain("Question: What is 1+1?");
    expect(prompt).toContain("The answer is (X)");
  });

  test("the reference meta values are pinned (1 epoch, greedy)", () => {
    const benchmark = createMmluProBenchmark({ instances, fewShot });
    expect(benchmark.meta).toEqual({
      id: "mmlu_pro",
      layer: "model",
      defaultEpochs: 1,
      temperature: 0,
    });
  });
});

describe("MMLU-Pro run-level scoring", () => {
  test("overall accuracy plus one sorted score per category", async () => {
    const benchmark = createMmluProBenchmark({ instances, fewShot });
    const { resolver, calls } = makeStubResolver({
      contentFor: (call) => {
        // Correct for math-0 (A), wrong for the other two.
        if (call.instanceId === "mmlu_pro-0") return "The answer is (A)";
        if (call.instanceId === "mmlu_pro-1") return "The answer is (C)";
        return "The answer is (A)";
      },
    });
    const result = await runBenchmark({
      benchmark,
      resolver,
      model: "minimax/minimax-m3",
      runId: "run-mmlu",
      epochs: 1,
    });

    expect(result.rows).toHaveLength(3);
    expect(calls[0]!.messages).toHaveLength(1);
    expect(result.scores?.primary).toEqual({ value: 1 / 3, weight: 1 });
    expect(result.scores?.runLevel.map((score) => score.name)).toEqual([
      "mmlu_pro",
      "mmlu_pro_law",
      "mmlu_pro_math",
    ]);
    expect(result.scores?.runLevel[0]?.metrics["accuracy"]).toEqual({ value: 1 / 3 });
    expect(result.scores?.runLevel[1]?.metrics["accuracy"]).toEqual({ value: 0 });
    expect(result.scores?.runLevel[2]?.metrics["accuracy"]).toEqual({ value: 0.5 });
  });

  test("the few-shot file is loaded when no fixture examples are supplied", async () => {
    const benchmark = createMmluProBenchmark({
      instances,
      fewShotPath: "datasets/model/mmlu_pro/few-shot.json",
    });
    const loaded = await benchmark.loadInstances();
    expect(loaded).toHaveLength(3);
  });
});
