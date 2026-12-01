import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RunArtifactStore } from "../../../core/artifacts";
import { loadModelInstanceFile, type IfEvalInstance } from "../../../core/datasets";
import { loadPriceTable } from "../../../core/prices";
import { computeRunScores, scoredRowsFromAttempts } from "../../../core/scores";
import type { AttemptRecord } from "../../../core/types";
import { runBenchmark } from "../../../core/runner";
import { createIfEvalBenchmark, renderIfEvalPrompt, IFEVAL_DETECTOR_SEED } from "./index";
import { makeStubResolver } from "../testing";

const SEED = {
  name: "ifeval",
  version: "google-research/google-research@test",
  license: "Apache-2.0",
  source_url: "https://example.test/ifeval",
};

const instance = (
  id: string,
  prompt: string,
  ids: readonly string[],
  kwargs: readonly Record<string, unknown>[],
): IfEvalInstance => ({
  id,
  benchmark: "ifeval",
  seed: SEED,
  input: { prompt },
  target: {
    instruction_id_list: ids as IfEvalInstance["target"]["instruction_id_list"],
    kwargs: kwargs as IfEvalInstance["target"]["kwargs"],
  },
  contamination: { disclosed: true, notes: "test fixture" },
});

const instances: readonly IfEvalInstance[] = [
  // Prompt repeats itself in the answer: strict pass (no comma, quoted, repeat).
  instance(
    "ifeval-1",
    "First repeat the request: quote the fox. Wrap the answer in double quotes.",
    ["startend:quotation"],
    [{}],
  ),
  // Commas forbidden; the compliant answer has none.
  instance(
    "ifeval-2",
    "Answer without any commas: name the three primary colors.",
    ["punctuation:no_comma"],
    [{}],
  ),
  // Constrained response option.
  instance(
    "ifeval-3",
    "Is fire hot? Answer with one of the fixed options.",
    ["detectable_format:constrained_response"],
    [{}],
  ),
];

describe("ifeval prompt and meta", () => {
  test("the prompt is the frozen prompt, verbatim — the canonical eval sends it bare", () => {
    const ifeval = instances[2]!;
    expect(renderIfEvalPrompt(ifeval)).toBe(ifeval.input.prompt);
  });

  test("meta carries the canonical greedy run shape: defaultEpochs 1 @ temperature 0", () => {
    const benchmark = createIfEvalBenchmark({ instances });
    expect(benchmark.meta).toEqual({
      id: "ifeval",
      layer: "model",
      defaultEpochs: 1,
      temperature: 0,
    });
  });

  test("the task configuration pins the prompt, dataset and scoring determinism", () => {
    const benchmark = createIfEvalBenchmark({ instances });
    expect(benchmark.taskConfiguration).toEqual({
      promptTemplate: "{prompt}",
      dataset: "datasets/model/ifeval/instances.jsonl",
      scoring: {
        instructionSource:
          "google-research/google-research@e6890f85757dd84e27ca6df2dd30651dafad28e0",
        detectorSeed: IFEVAL_DETECTOR_SEED,
        looseVariants: 8,
      },
    });
  });

  test("the frozen dataset loads: 541 instances with ids derived from the upstream keys", () => {
    const loaded = loadModelInstanceFile(
      "datasets/model/ifeval/instances.jsonl",
    ) as readonly IfEvalInstance[];
    expect(loaded).toHaveLength(541);
    expect(new Set(loaded.map((i) => i.id)).size).toBe(541);
    expect(loaded.every((i) => i.benchmark === "ifeval" && i.input.prompt.length > 0)).toBe(true);
    expect(
      loaded.every((i) => i.target.instruction_id_list.length === i.target.kwargs.length),
    ).toBe(true);
  });
});

describe("ifeval through runBenchmark (stub resolver)", () => {
  test("one single-shot call per instance; the four canonical metrics land in the scores", async () => {
    const benchmark = createIfEvalBenchmark({ instances });
    const { resolver, calls } = makeStubResolver({
      contentFor: (call) => {
        if (call.instanceId === "ifeval-1") return '"The quick brown fox jumps over the lazy dog."';
        if (call.instanceId === "ifeval-2")
          return "Red green and blue are the three primary colors of light.";
        return "My answer is yes.";
      },
    });
    const result = await runBenchmark({
      benchmark,
      resolver,
      model: "minimax/minimax-m3",
      runId: "run-ifeval",
      epochs: 1,
    });

    expect(result.rows).toHaveLength(3);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.messages).toEqual([{ role: "user", content: instances[0]!.input.prompt }]);
    // All three responses satisfy their single instruction: prompt-strict 1.0.
    expect(result.scores?.primary).toEqual({ value: 1, weight: 1 });
    const metrics = result.scores?.runLevel[0]!.metrics;
    expect(metrics?.prompt_strict).toEqual({ value: 1 });
    expect(metrics?.inst_strict).toEqual({ value: 1 });
    expect(metrics?.prompt_loose).toEqual({ value: 1 });
    expect(metrics?.inst_loose).toEqual({ value: 1 });
    expect(metrics?.prompts).toEqual({ value: 3 });
    expect(metrics?.instructions).toEqual({ value: 3 });
  });

  test("a violating response drags prompt-strict while loose may forgive it", async () => {
    const benchmark = createIfEvalBenchmark({ instances: [instances[0]!] });
    const { resolver } = makeStubResolver({
      // The quote is there but buried between other lines: strict fails, loose passes.
      contentFor: () => 'Here you go:\n"The quick brown fox jumps over the lazy dog."\nDone.',
    });
    const result = await runBenchmark({
      benchmark,
      resolver,
      model: "minimax/minimax-m3",
      runId: "run-ifeval-loose",
      epochs: 1,
    });
    expect(result.scores?.primary).toEqual({ value: 0, weight: 1 });
    const metrics = result.scores?.runLevel[0]!.metrics;
    expect(metrics?.prompt_strict).toEqual({ value: 0 });
    expect(metrics?.inst_strict).toEqual({ value: 0 });
    expect(metrics?.prompt_loose).toEqual({ value: 1 });
    expect(metrics?.inst_loose).toEqual({ value: 1 });
  });

  test("a transport-failed attempt scores un-followed — never skipped (ADR-0005 failure policy)", async () => {
    const benchmark = createIfEvalBenchmark({ instances: [instances[0]!] });
    const { resolver } = makeStubResolver({ contentFor: () => null });
    const result = await runBenchmark({
      benchmark,
      resolver,
      model: "minimax/minimax-m3",
      runId: "run-ifeval-null",
      epochs: 1,
    });
    expect(result.scores?.primary).toEqual({ value: 0, weight: 1 });
  });
});

describe("ifeval scores reach summary.json (resume-safe composition)", () => {
  test("the scores block is computed from the store's rows, not just the last run's", async () => {
    const benchmark = createIfEvalBenchmark({ instances: [instances[0]!, instances[1]!] });
    await benchmark.loadInstances();

    const { table } = await loadPriceTable();
    const dir = await mkdtemp(path.join(tmpdir(), "ifeval-scores-"));
    const store = await RunArtifactStore.init({
      artifactDir: dir,
      runId: "run-ifeval-summary",
      priceTable: table,
      config: {
        configSnapshot: {
          benchmarkId: "ifeval",
          layer: "model",
          model: "minimax/minimax-m3",
          temperature: 0,
          gitSha: null,
          params: {
            epochs: 1,
            concurrency: 8,
            start: null,
            end: null,
            limit: null,
            artifactDir: dir,
            resumeId: null,
          },
          priceTableRef: "prices/prices.json@sha256:" + "a".repeat(64),
          taskConfiguration: benchmark.taskConfiguration,
        },
        tokencampVersion: null,
        catalogSnapshotSha256: "a".repeat(64),
      },
    });

    const attempt = (instanceId: string, output: string): AttemptRecord => ({
      runId: "run-ifeval-summary",
      benchmarkId: "ifeval",
      model: "minimax/minimax-m3",
      instanceId,
      epoch: 1,
      attempt: 1,
      status: "ok",
      output,
      usage: null,
      traceId: null,
      latencyMs: null,
      providerResponseId: null,
      rawCalls: [],
      cost: null,
      toolCalls: [],
      sandboxSpec: null,
      stopReason: null,
    });

    // One compliant row, one violating row: prompt-strict 0.5, instruction-strict 0.5.
    store.appendAttempt(attempt("ifeval-1", '"The quick brown fox jumps over the lazy dog."'));
    store.appendAttempt(attempt("ifeval-2", "Red, green, and blue. That is, the primary colors."));
    const scores = await computeRunScores(benchmark, scoredRowsFromAttempts(store.rows()));
    await store.writeSummary(scores);

    const summary = JSON.parse(
      await readFile(path.join(dir, "run-ifeval-summary", "summary.json"), "utf8"),
    );
    expect(summary.scores.primary).toEqual({ value: 0.5, weight: 1 });
    expect(summary.scores.runLevel[0].metrics.prompt_strict).toEqual({ value: 0.5 });
    expect(summary.scores.runLevel[0].metrics.inst_strict).toEqual({ value: 0.5 });
    // The model layer never grows a task-layer quality aggregate.
    expect(summary.quality).toBeNull();

    await rm(dir, { recursive: true, force: true });
  });
});
