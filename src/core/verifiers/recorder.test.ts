import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunArtifactStore, type ArtifactStoreConfig } from "../artifacts";
import { loadPriceTable } from "../prices";
import type { ArtifactAttemptRow, AttemptRecord, AttemptVerification, OutcomeRow } from "../types";
import { VerificationRecorder } from "./recorder";

const config = (): ArtifactStoreConfig => ({
  configSnapshot: {
    benchmarkId: "fake",
    layer: "task",
    model: "zhipu/glm-5.3",
    temperature: 0,
    gitSha: null,
    params: {
      epochs: 1,
      concurrency: 1,
      start: null,
      end: null,
      limit: null,
      artifactDir: null,
      resumeId: null,
    },
    priceTableRef: null,
    taskConfiguration: null,
  },
  tokencampVersion: null,
  catalogSnapshotSha256: "a".repeat(64),
});

const record = (instanceId: string, epoch: number, attempt: number): AttemptRecord => ({
  runId: "run-1",
  benchmarkId: "fake",
  model: "zhipu/glm-5.3",
  instanceId,
  epoch,
  attempt,
  status: "ok",
  output: "output",
  usage: null,
  traceId: `${instanceId}.${epoch}.${attempt}`,
  latencyMs: 10,
  providerResponseId: null,
  rawCalls: [],
  cost: null,
  toolCalls: [],
  sandboxSpec: null,
  stopReason: null,
});

const outcomeRow = (instanceId: string, epoch: number): OutcomeRow => ({
  runId: "run-1",
  benchmarkId: "fake",
  layer: "task",
  model: "zhipu/glm-5.3",
  instanceId,
  epoch,
  status: "ok",
  content: "output",
  usage: null,
  latencyMs: 10,
  providerResponseId: null,
});

const verdict = (score: number): AttemptVerification => ({
  verifier: "golden_fields_exact",
  gate: score === 1,
  score,
  detail: { outcome: "scored" },
});

async function withStore(run: (store: RunArtifactStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "verify-recorder-"));
  try {
    const { table } = await loadPriceTable();
    const store = await RunArtifactStore.init({
      artifactDir: dir,
      runId: "run-1",
      config: config(),
      priceTable: table,
    });
    await run(store);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("VerificationRecorder", () => {
  test("joins a verdict onto the last recorded attempt row of its scope", async () => {
    await withStore(async (store) => {
      const row1 = store.appendAttempt(record("inst-1", 1, 1));
      const row2 = store.appendAttempt(record("inst-1", 1, 2));
      const recorder = new VerificationRecorder(store);
      recorder.noteRecorded(row1);
      recorder.noteRecorded(row2);

      recorder.record(outcomeRow("inst-1", 1), verdict(1));
      const stored = store.rows().find((row: ArtifactAttemptRow) => row.attempt === row2.attempt);
      expect(stored?.attempt).toBe(row2.attempt); // the concluded attempt
      expect(stored?.verification?.gate).toBe(true);
      const first = store.rows().find((row: ArtifactAttemptRow) => row.attempt === row1.attempt);
      expect(first?.verification).toBeNull(); // earlier tries stay unverified
    });
  });

  test("writes through to the append-only verifications.jsonl stream (ADR-0002)", async () => {
    await withStore(async (store) => {
      const row = store.appendAttempt(record("inst-1", 1, 1));
      const recorder = new VerificationRecorder(store);
      recorder.noteRecorded(row);
      recorder.record(outcomeRow("inst-1", 1), verdict(1));
      const stream = await Bun.file(join(store.runDir, "verifications.jsonl")).text();
      const lines = stream.trim().split("\n");
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]!) as {
        instanceId: string;
        epoch: number;
        attempt: number;
      };
      expect(parsed.instanceId).toBe("inst-1");
      expect(parsed.epoch).toBe(1);
      expect(parsed.attempt).toBe(row.attempt);
    });
  });

  test("a verdict with no recorded row is a wiring bug and refuses", () => {
    const recorder = new VerificationRecorder(null);
    expect(() => recorder.record(outcomeRow("nope", 1), verdict(0))).toThrow(
      /no recorded attempt row/,
    );
  });

  test("without an artifact store, verdicts have nowhere to land and drop silently", () => {
    const recorder = new VerificationRecorder(null);
    recorder.noteRecorded({
      ...(record("inst-1", 1, 1) as unknown as ArtifactAttemptRow),
      cost: {
        settle: "unbilled",
        headlineUsd: 0,
        settledTokenUsd: 0,
        computedTokenUsd: 0,
        toolCostUsd: 0,
      },
      rawCalls: [],
    } satisfies ArtifactAttemptRow);
    expect(() => recorder.record(outcomeRow("inst-1", 1), verdict(1))).not.toThrow();
  });
});
