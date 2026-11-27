/**
 * End-to-end Evaluation Engine integration (ticket #16): a task benchmark with
 * `verifyOutcome` delegating to `runVerifier`, wired exactly as the CLI does —
 * recordAttempt → recorder.noteRecorded, onVerification → recorder.record —
 * producing joined verdicts in the artifacts and quality aggregates in
 * summary.json.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunArtifactStore, recordAttempt, type ArtifactStoreConfig } from "../artifacts";
import { VERIFIER_PARAMS, type ExtractionInstance, type TaskInstance } from "../datasets";
import { loadPriceTable, type PriceTable } from "../prices";
import { runBenchmark } from "../runner";
import { AttemptLedger } from "../attempts";
import type { AttemptRecord, Benchmark, GenerationResolver } from "../types";
import { runVerifier } from "./index";
import { VerificationRecorder } from "./recorder";

let cleanup: string | null = null;

afterEach(async () => {
  if (cleanup !== null) {
    await rm(cleanup, { recursive: true, force: true });
    cleanup = null;
  }
});

const instanceOne: ExtractionInstance = {
  id: "ext-perfect",
  task_type: "structured_extraction",
  seed: { name: "test-seed", version: "v0", license: "MIT", source_url: "https://example.com" },
  initial_state: { document: "doc", keys: ["invoice_number", "total_due"] },
  expected_outcome: { fields: { invoice_number: "INV-1", total_due: "13,542.65" } },
  verifier: { name: "golden_fields_exact", params: VERIFIER_PARAMS.golden_fields_exact },
  difficulty: null,
  contamination: { disclosed: true, notes: "in-house" },
};

const instanceTwo: ExtractionInstance = {
  ...instanceOne,
  id: "ext-partial",
};

const instances: readonly TaskInstance[] = [instanceOne, instanceTwo];

const outputFor = (instanceId: string): string =>
  instanceId === "ext-perfect"
    ? '{"invoice_number": "INV-1", "total_due": "13,542.65"}'
    : '{"invoice_number": "INV-1", "total_due": "wrong"}';

const benchmark: Benchmark = {
  meta: { id: "extraction-test", layer: "task", defaultEpochs: 2, temperature: 0 },
  loadInstances: async () => instances,
  runInstance: async (instance, ctx) => {
    // through the resolver, like every real benchmark: the ledger records the
    // attempt row, the verifier runs on the recorded outcome
    const result = await ctx.resolver.generate({
      runId: ctx.runId,
      benchmarkId: benchmark.meta.id,
      instanceId: instance.id,
      epoch: ctx.epoch,
      model: ctx.model,
      temperature: ctx.temperature,
      messages: [{ role: "user", content: `extract from ${instance.id}` }],
      signal: ctx.signal,
    });
    return {
      status: "ok",
      content: outputFor(instance.id),
      usage: result.usage,
      latencyMs: result.latencyMs,
      providerResponseId: result.providerResponseId,
    };
  },
  verifyOutcome: async (instance, outcome) =>
    runVerifier(instance as TaskInstance, outcome.content),
};

const config = (priceTableRef: string, catalogSha: string): ArtifactStoreConfig => ({
  configSnapshot: {
    benchmarkId: benchmark.meta.id,
    layer: "task",
    model: "zhipu/glm-5.3",
    temperature: 0,
    gitSha: null,
    params: {
      epochs: 2,
      concurrency: 1,
      start: null,
      end: null,
      limit: null,
      artifactDir: null,
      resumeId: null,
    },
    priceTableRef,
    taskConfiguration: null,
  },
  tokencampVersion: null,
  catalogSnapshotSha256: catalogSha,
});

describe("Evaluation Engine end-to-end (CLI wiring)", () => {
  test("verdicts join onto attempt rows, land in verifications.jsonl, and drive summary quality", async () => {
    cleanup = await mkdtemp(join(tmpdir(), "eval-engine-e2e-"));
    const { table, sha256 } = await loadPriceTable();
    const priceTable: PriceTable = table;
    const store = await RunArtifactStore.init({
      artifactDir: cleanup,
      runId: "run-e2e",
      config: config(`prices/prices.json@sha256:${sha256}`, sha256),
      priceTable,
    });
    const recorder = new VerificationRecorder(store);
    // exactly the CLI's chain: cost-enrich + append + note the recorded attempt
    const ledger = new AttemptLedger({
      onAttempt: (record: AttemptRecord) => {
        recorder.noteRecorded(recordAttempt({ store, priceTable }, record));
      },
    });
    // exactly the resolver's chain: every physical call is a standalone row
    const resolver: GenerationResolver = {
      providerFor: () => "stub",
      generate: async (call) => {
        ledger.recordStandalone(
          {
            runId: call.runId,
            benchmarkId: call.benchmarkId,
            model: call.model,
            instanceId: call.instanceId,
            epoch: call.epoch,
          },
          {
            traceId: ledger.nextTraceId(call.runId, call.epoch, call.instanceId),
            status: "ok",
            generationId: `stub-${call.instanceId}-${call.epoch}`,
            usage: {
              inputTokens: 10,
              outputTokens: 5,
              cacheReadInputTokens: 0,
              cacheWriteInputTokens: 0,
              reasoningTokens: 0,
            },
            latencyMs: 42,
            cfRay: null,
            xRequestId: null,
            settledGeneration: null,
            error: null,
          },
          "unused",
        );
        return {
          content: "",
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            reasoningTokens: 0,
          },
          finishReason: "stop",
          latencyMs: 42,
          providerResponseId: `stub-${call.instanceId}`,
          traceId: `${call.runId}.${call.epoch}.${call.instanceId}.1`,
          taskId: null,
          costAttribution: null,
          toolCalls: [],
        };
      },
    };

    const result = await runBenchmark({
      benchmark,
      resolver,
      model: "zhipu/glm-5.3",
      runId: "run-e2e",
      epochs: 2,
      onVerification: (row, verification) => recorder.record(row, verification),
    });
    expect(result.status).toBe("completed");
    expect(result.rows).toHaveLength(4); // 2 instances × 2 epochs

    // verdicts: perfect instance → 4× gate pass; partial → 4× score 0.5
    const perfectRows = store.rows().filter((row) => row.instanceId === "ext-perfect");
    const partialRows = store.rows().filter((row) => row.instanceId === "ext-partial");
    expect(
      perfectRows.every((row) => row.verification?.gate === true && row.verification.score === 1),
    ).toBe(true);
    expect(
      partialRows.every(
        (row) => row.verification?.gate === false && row.verification.score === 0.5,
      ),
    ).toBe(true);

    // the append-only stream holds one verdict per attempt
    const stream = await Bun.file(join(cleanup, "run-e2e", "verifications.jsonl")).text();
    expect(stream.trim().split("\n")).toHaveLength(4);

    // attempt numbers: per-scope ledger counters, 1-based, joined by scope
    expect(perfectRows.map((row) => row.attempt).sort()).toEqual([1, 1]);
    expect(perfectRows.map((row) => row.epoch).sort()).toEqual([1, 2]);

    await store.writeSummary();
    const summary = JSON.parse(await Bun.file(join(cleanup, "run-e2e", "summary.json")).text()) as {
      quality: {
        taskSuccessRate: number;
        meanQualityScore: number;
        reliability: number;
        verifiedAttempts: number;
      };
    };
    expect(summary.quality.verifiedAttempts).toBe(4);
    expect(summary.quality.taskSuccessRate).toBe(0.5); // 2 gate passes / 4 attempts
    expect(summary.quality.meanQualityScore).toBe(0.75); // (1 + 1 + 0.5 + 0.5) / 4
    expect(summary.quality.reliability).toBe(0.5); // perfect: 2/2, partial: 0/2 → mean 0.5
  });

  test("resume replays verdicts without duplicating the evidence stream", async () => {
    cleanup = await mkdtemp(join(tmpdir(), "eval-engine-e2e-"));
    const { table, sha256 } = await loadPriceTable();
    const priceTable: PriceTable = table;
    const configArgs = {
      artifactDir: cleanup,
      runId: "run-e2e",
      config: config(`prices/prices.json@sha256:${sha256}`, sha256),
      priceTable,
    };
    const first = await RunArtifactStore.init(configArgs);
    const row = first.appendAttempt({
      runId: "run-e2e",
      benchmarkId: "extraction-test",
      model: "zhipu/glm-5.3",
      instanceId: "ext-perfect",
      epoch: 1,
      attempt: 1,
      status: "ok",
      output: outputFor("ext-perfect"),
      usage: null,
      traceId: "t",
      latencyMs: 10,
      providerResponseId: null,
      rawCalls: [],
      cost: null,
      toolCalls: [],
      sandboxSpec: null,
      stopReason: null,
    });
    first.appendVerification(
      { instanceId: "ext-perfect", epoch: 1, attempt: row.attempt },
      { verifier: "golden_fields_exact", gate: true, score: 1, detail: { outcome: "scored" } },
    );

    // resume: verdicts replay as a read, never re-append (the #13 wrap-up defect)
    const reopened = await RunArtifactStore.init(configArgs);
    expect(
      reopened.rows().find((entry) => entry.instanceId === "ext-perfect")?.verification?.gate,
    ).toBe(true);
    const stream = await Bun.file(join(cleanup, "run-e2e", "verifications.jsonl")).text();
    expect(stream.trim().split("\n")).toHaveLength(1);
  });
});
