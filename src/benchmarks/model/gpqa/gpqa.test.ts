import { describe, expect, test } from "bun:test";
import type { GpqaInstance } from "../../../core/datasets";
import { runBenchmark } from "../../../core/runner";
import { createGpqaDiamondBenchmark, renderGpqaPrompt } from ".";
import { makeStubResolver } from "../testing";

const SEED = {
  name: "gpqa-diamond",
  version: "nmayorga7/gpqa_diamond@test",
  license: "CC-BY-4.0",
  source_url: "https://example.test/gpqa",
};

const instances: readonly GpqaInstance[] = [
  {
    id: "gpqa_diamond-0",
    benchmark: "gpqa_diamond",
    seed: SEED,
    input: {
      question: "Which colour is the sky?",
      options: ["red", "blue", "green", "violet"],
      subdomain: "Physics (general)",
      record_id: "rec-0",
    },
    target: { answer: "B" },
    contamination: { disclosed: true, notes: "test fixture" },
  },
  {
    id: "gpqa_diamond-1",
    benchmark: "gpqa_diamond",
    seed: SEED,
    input: {
      question: "Which number is even?",
      options: ["3", "5", "4", "7"],
      subdomain: "Mathematics",
      record_id: "rec-1",
    },
    target: { answer: "C" },
    contamination: { disclosed: true, notes: "test fixture" },
  },
];

describe("GPQA-Diamond prompt (ported reference template)", () => {
  test("the rendered prompt carries the question, four lettered options and the closer", () => {
    const prompt = renderGpqaPrompt(instances[0]!);
    expect(prompt).toContain("Which colour is the sky?");
    expect(prompt).toContain("A) red");
    expect(prompt).toContain("B) blue");
    expect(prompt).toContain("C) green");
    expect(prompt).toContain("D) violet");
    expect(prompt).toContain("'Answer: $LETTER' (without quotes) where LETTER is one of ABCD.");
  });

  test("the reference meta values are pinned (10 epochs, temperature 0.5)", () => {
    const benchmark = createGpqaDiamondBenchmark({ instances });
    expect(benchmark.meta).toEqual({
      id: "gpqa_diamond",
      layer: "model",
      defaultEpochs: 10,
      temperature: 0.5,
    });
  });

  test("the prompt template participates in the task configuration (configHash input)", () => {
    const benchmark = createGpqaDiamondBenchmark({ instances, datasetPath: "somewhere.jsonl" });
    expect(benchmark.taskConfiguration.promptTemplate).toContain("Answer: $LETTER");
    expect(benchmark.taskConfiguration.optionOrder).toBe("frozen-seeded-shuffle");
    expect(benchmark.taskConfiguration.dataset).toBe("somewhere.jsonl");
  });
});

describe("GPQA-Diamond run-level scoring", () => {
  test("a run through the runner produces attempt rows and an accuracy score", async () => {
    const benchmark = createGpqaDiamondBenchmark({ instances });
    const { resolver, calls } = makeStubResolver({
      contentFor: (call) => (call.instanceId === instances[0]!.id ? "Answer: B" : "Answer: A"),
    });
    const result = await runBenchmark({
      benchmark,
      resolver,
      model: "minimax/minimax-m3",
      runId: "run-gpqa",
      epochs: 1,
    });

    expect(result.rows).toHaveLength(2);
    expect(result.rows.map((row) => row.layer)).toEqual(["model", "model"]);
    // One single-shot call per instance, at the benchmark's temperature.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.temperature).toBe(0.5);
    expect(calls[0]!.messages[0]).toEqual({
      role: "system",
      content: "You are a helpful assistant.",
    });

    expect(result.scores?.primary).toEqual({ value: 0.5, weight: 1 });
    expect(result.scores?.runLevel).toHaveLength(1);
    expect(result.scores?.runLevel[0]?.name).toBe("gpqa_diamond");
    expect(result.scores?.runLevel[0]?.metrics["accuracy"]).toEqual({ value: 0.5 });
    expect(result.scores?.runLevel[0]?.metrics["total_questions"]).toEqual({ value: 2 });
  });

  test("a transport-failed attempt scores incorrect rather than vanishing", async () => {
    const benchmark = createGpqaDiamondBenchmark({ instances: instances.slice(0, 1) });
    const { resolver } = makeStubResolver({ contentFor: () => null });
    const result = await runBenchmark({
      benchmark,
      resolver,
      model: "minimax/minimax-m3",
      runId: "run-gpqa-null",
      epochs: 2,
    });
    expect(result.rows).toHaveLength(2);
    expect(result.scores?.primary).toEqual({ value: 0, weight: 1 });
  });
});
