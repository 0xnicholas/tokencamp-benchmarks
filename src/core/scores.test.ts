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
  test("a benchmark with no hooks has no scores — task quality stays verification-driven", async () => {
    await expect(computeRunScores(benchmark(), rows)).resolves.toBeNull();
  });

  test("only the hooks a benchmark declares are filled", async () => {
    await expect(
      computeRunScores(benchmark({ primaryScore: () => ({ value: 0.5, weight: 1 }) }), rows),
    ).resolves.toEqual({ primary: { value: 0.5, weight: 1 }, runLevel: [] });

    await expect(
      computeRunScores(
        benchmark({ runLevelScores: () => [{ name: "x", metrics: { accuracy: { value: 1 } } }] }),
        rows,
      ),
    ).resolves.toEqual({
      primary: null,
      runLevel: [{ name: "x", metrics: { accuracy: { value: 1 } } }],
    });
  });

  test("an execution-backed benchmark scores async — the whole block from one hook", async () => {
    // HumanEval's scores need Docker at score time (ticket #29): one async hook
    // produces the whole block, and the sync pair is unused.
    const asyncBenchmark = benchmark({
      runLevelScores: () => {
        throw new Error("sync hook must not run when the async hook is declared");
      },
      primaryScore: () => {
        throw new Error("sync hook must not run when the async hook is declared");
      },
      runScoresAsync: async (scoredRows) => ({
        primary: { value: 0.5, weight: 1 },
        runLevel: [{ name: "stub", metrics: { attempts: { value: scoredRows.length } } }],
      }),
    });
    await expect(computeRunScores(asyncBenchmark, rows)).resolves.toEqual({
      primary: { value: 0.5, weight: 1 },
      runLevel: [{ name: "stub", metrics: { attempts: { value: 1 } } }],
    });
  });

  test("the async hook alone is a declaring benchmark — null stays for hook-less benchmarks", async () => {
    const asyncOnly = benchmark({
      runScoresAsync: async () => ({ primary: { value: 1, weight: 1 }, runLevel: [] }),
    });
    await expect(computeRunScores(asyncOnly, rows)).resolves.toEqual({
      primary: { value: 1, weight: 1 },
      runLevel: [],
    });
    await expect(computeRunScores(benchmark(), rows)).resolves.toBeNull();
  });

  test("stored attempt rows adapt to the scoring view (output → content)", () => {
    expect(scoredRowsFromAttempts([{ instanceId: "i-0", epoch: 2, output: "Answer: B" }])).toEqual([
      { instanceId: "i-0", epoch: 2, content: "Answer: B" },
    ]);
  });
});
