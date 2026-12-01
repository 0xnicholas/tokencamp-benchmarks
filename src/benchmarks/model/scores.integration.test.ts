import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RunArtifactStore } from "../../core/artifacts";
import { loadPriceTable } from "../../core/prices";
import { computeRunScores, scoredRowsFromAttempts } from "../../core/scores";
import type { AttemptRecord } from "../../core/types";
import { createGpqaDiamondBenchmark } from "./gpqa";
import type { GpqaInstance } from "../../core/datasets";

const SEED = {
  name: "gpqa-diamond",
  version: "nmayorga7/gpqa_diamond@test",
  license: "CC-BY-4.0",
  source_url: "https://example.test/gpqa",
};

const instance = (id: string, answer: string): GpqaInstance => ({
  id,
  benchmark: "gpqa_diamond",
  seed: SEED,
  input: { question: `Q ${id}`, options: ["a", "b", "c", "d"], subdomain: "s", record_id: id },
  target: { answer },
  contamination: { disclosed: true, notes: "fixture" },
});

const attempt = (instanceId: string, output: string): AttemptRecord => ({
  runId: "run-1",
  benchmarkId: "gpqa_diamond",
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

describe("model-layer scores reach summary.json (resume-safe composition)", () => {
  test("scores are computed from the store's rows, not just the last run's", async () => {
    const benchmark = createGpqaDiamondBenchmark({
      instances: [instance("gpqa_diamond-0", "A"), instance("gpqa_diamond-1", "B")],
    });
    await benchmark.loadInstances();

    const { table } = await loadPriceTable();
    const dir = await mkdtemp(path.join(tmpdir(), "model-scores-"));
    const store = await RunArtifactStore.init({
      artifactDir: dir,
      runId: "run-1",
      priceTable: table,
      config: {
        configSnapshot: {
          benchmarkId: "gpqa_diamond",
          layer: "model",
          model: "minimax/minimax-m3",
          temperature: 0.5,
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

    // One correct answer, one wrong: 0.5 accuracy over two stored rows.
    store.appendAttempt(attempt("gpqa_diamond-0", "Answer: A"));
    store.appendAttempt(attempt("gpqa_diamond-1", "Answer: D"));
    const scores = await computeRunScores(benchmark, scoredRowsFromAttempts(store.rows()));
    await store.writeSummary(scores);

    const summary = JSON.parse(await readFile(path.join(dir, "run-1", "summary.json"), "utf8"));
    expect(summary.scores.primary).toEqual({ value: 0.5, weight: 1 });
    expect(summary.scores.runLevel[0].metrics.total_questions).toEqual({ value: 2 });
    // The model layer never grows a task-layer quality aggregate.
    expect(summary.quality).toBeNull();

    await rm(dir, { recursive: true, force: true });
  });
});
