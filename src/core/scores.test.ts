import { describe, expect, test } from "bun:test";
import { computeRunScores, scoredRowsFromAttempts } from "./scores";
import type { Benchmark, OutcomeRow } from "./types";

const benchmark = (overrides: Partial<Benchmark> = {}): Benchmark => ({
  meta: { id: "stub", layer: "model", defaultEpochs: 1, temperature: 0 },
  loadInstances: async () => [],
  runInstance: async () => ({
    status: "ok",
    content: null,
    usage: null,
    latencyMs: null,
    providerResponseId: null,
  }),
  ...overrides,
});

const rows: readonly OutcomeRow[] = [
  {
    runId: "run",
    benchmarkId: "stub",
    layer: "model",
    model: "minimax/minimax-m3",
    instanceId: "i-0",
    epoch: 1,
    status: "ok",
    content: "Answer: A",
    usage: null,
    latencyMs: null,
    providerResponseId: null,
  },
];

describe("run-level score seam", () => {
  test("a benchmark with no hooks has no scores — task quality stays verification-driven", () => {
    expect(computeRunScores(benchmark(), rows)).toBeNull();
  });

  test("only the hooks a benchmark declares are filled", () => {
    const withPrimary = computeRunScores(
      benchmark({ primaryScore: () => ({ value: 0.5, weight: 1 }) }),
      rows,
    );
    expect(withPrimary).toEqual({ primary: { value: 0.5, weight: 1 }, runLevel: [] });

    const withRunLevel = computeRunScores(
      benchmark({ runLevelScores: () => [{ name: "x", metrics: { accuracy: { value: 1 } } }] }),
      rows,
    );
    expect(withRunLevel).toEqual({
      primary: null,
      runLevel: [{ name: "x", metrics: { accuracy: { value: 1 } } }],
    });
  });

  test("stored attempt rows adapt to the scoring view (output → content)", () => {
    expect(scoredRowsFromAttempts([{ instanceId: "i-0", epoch: 2, output: "Answer: B" }])).toEqual([
      { instanceId: "i-0", epoch: 2, content: "Answer: B" },
    ]);
  });
});
