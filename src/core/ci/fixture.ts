import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertRunId } from "../run-id";
import type { RunSummary } from "../summary";
import type { ArtifactAttemptRow, AttemptVerification } from "../types";

/**
 * Synthetic run artifacts for a dry-run publish (ADR-0008 CI amendment).
 *
 * The pipeline (fixture → evidence copy → report assembly → runs index → Pages
 * tree) has to be provable before the first real run spends money. These
 * fixtures are shaped exactly like a finished run's artifacts — typed against
 * `RunSummary` / `ArtifactAttemptRow`, and validated by the real assembler at
 * publish time — so a dry run exercises the same code path a published run
 * does. Their run ids start with `fixture-` and they are only ever published
 * to the scratch branch: the public API never carries invented numbers.
 */

export type FixtureLayer = "task" | "model";

export interface FixtureRunOptions {
  readonly artifactDir: string;
  readonly runId: string;
  readonly layer: FixtureLayer;
  readonly model: string;
  /** Fixture clock (tests pin it); defaults to now. */
  readonly now?: Date;
}

const PRICE_TABLE_REF = "prices/prices.json@sha256:fixture";
const SANDBOX_SPEC = "docker:4cpu:16gb";

function usage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    reasoningTokens: 0,
  };
}

/** One row as the resolver + cost module write it (ADR-0002/#13). */
function attemptRow(
  base: Pick<ArtifactAttemptRow, "runId" | "benchmarkId" | "model"> & {
    readonly instanceId: string;
    readonly epoch: number;
    readonly attempt: number;
    readonly status: ArtifactAttemptRow["status"];
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly latencyMs: number;
    readonly verification: AttemptVerification | null;
    readonly toolWallClockMs: number;
    readonly stopReason: ArtifactAttemptRow["stopReason"];
  },
): ArtifactAttemptRow {
  const settledTokenUsd = 0.5;
  const toolCostUsd = (base.toolWallClockMs / 3_600_000) * 0.2;
  const call = {
    traceId: `${base.runId}.${base.instanceId}.${base.epoch}.${base.attempt}`,
    status: base.status,
    generationId: `fixture-${base.instanceId}-${base.epoch}`,
    usage: usage(base.inputTokens, base.outputTokens),
    latencyMs: base.latencyMs,
    cfRay: null,
    xRequestId: `fixture-${base.instanceId}-${base.epoch}`,
    settledGeneration: null,
    error: null,
    settledCostUsd: settledTokenUsd,
    computedCostUsd: settledTokenUsd,
  };
  return {
    runId: base.runId,
    benchmarkId: base.benchmarkId,
    model: base.model,
    instanceId: base.instanceId,
    epoch: base.epoch,
    attempt: base.attempt,
    status: base.status,
    output: base.status === "ok" ? "fixture output (dry run — not a real model response)" : null,
    usage: usage(base.inputTokens, base.outputTokens),
    traceId: call.traceId,
    latencyMs: base.latencyMs,
    providerResponseId: call.generationId,
    rawCalls: [call],
    cost: {
      settle: "settled",
      headlineUsd: settledTokenUsd + toolCostUsd,
      settledTokenUsd,
      computedTokenUsd: settledTokenUsd,
      toolCostUsd,
    },
    toolCalls:
      base.toolWallClockMs === 0
        ? []
        : [
            {
              toolName: "run_command",
              wallClockMs: base.toolWallClockMs,
              exitCode: 0,
              stdoutTail: "fixture tool output",
              stderrTail: null,
            },
          ],
    sandboxSpec: base.toolWallClockMs === 0 ? null : SANDBOX_SPEC,
    stopReason: base.stopReason,
    difficultyTier: null,
    stratum: null,
    verification: base.verification,
  };
}

function taskFixture(
  options: FixtureRunOptions,
  createdAt: string,
  configHash: string,
): {
  summary: RunSummary;
  rows: ArtifactAttemptRow[];
  verifications: Array<{
    instanceId: string;
    epoch: number;
    attempt: number;
    verification: AttemptVerification;
  }>;
} {
  const base = { runId: options.runId, benchmarkId: "agentic_repo_task", model: options.model };
  const specs = [
    { instanceId: "fixture__instance__0", gate: true, score: 1, wallClockMs: 180_000 },
    { instanceId: "fixture__instance__1", gate: false, score: 0.4, wallClockMs: 90_000 },
    { instanceId: "fixture__instance__2", gate: false, score: 0, wallClockMs: 0 },
  ] as const;
  const rows = specs.map((spec, index) =>
    attemptRow({
      ...base,
      instanceId: spec.instanceId,
      epoch: 1,
      attempt: 1,
      status: "ok",
      inputTokens: 12_000 + index * 1_000,
      outputTokens: 600 + index * 100,
      latencyMs: 40_000 + index * 5_000,
      verification: {
        verifier: "fixture_verifier",
        gate: spec.gate,
        score: spec.score,
        detail: { note: "dry-run fixture — invented verification, never published" },
      },
      toolWallClockMs: spec.wallClockMs,
      stopReason: "model-stopped",
    }),
  );
  const totalSpendUsd = rows.reduce((sum, row) => sum + row.cost.headlineUsd, 0);
  const failedSpendUsd = rows
    .filter((row) => row.verification?.gate !== true)
    .reduce((sum, row) => sum + row.cost.headlineUsd, 0);
  const tokenSpendUsd = rows.reduce((sum, row) => sum + row.cost.settledTokenUsd, 0);
  const toolSpendUsd = rows.reduce((sum, row) => sum + row.cost.toolCostUsd, 0);
  const effectiveTasks = rows.filter((row) => row.verification?.gate === true).length;
  const quality = {
    verifiedAttempts: rows.length,
    taskSuccessRate: effectiveTasks / rows.length,
    meanQualityScore: specs.reduce((sum, spec) => sum + spec.score, 0) / specs.length,
    reliability: effectiveTasks / specs.length,
    instancesWithVerification: rows.length,
  };
  const money = {
    attempts: rows.length,
    totalSpendUsd,
    effectiveTasks,
    cpetUsd: totalSpendUsd / effectiveTasks,
    wasteShare: failedSpendUsd / totalSpendUsd,
    unverifiedSpendUsd: 0,
    tokenSpendUsd: { settled: tokenSpendUsd, computed: tokenSpendUsd },
    toolSpendUsd,
    settleCoverage: { settled: rows.length, missing: 0, unbilled: 0 },
  };
  const group = { attempts: rows.length, quality, money };
  return {
    summary: {
      format_version: 1,
      runId: options.runId,
      configHash,
      generatedAt: createdAt,
      coverage: {
        attempts: rows.length,
        instances: specs.length,
        verifiedAttempts: rows.length,
        instancesWithVerification: rows.length,
      },
      quality,
      money,
      configs: { [`agentic_repo_task|${options.model}`]: group },
      byTaskType: { agentic_repo_task: group },
      byDifficultyTier: {},
      ledger: {
        totalSpendUsd,
        tokenSpendUsd: { settled: tokenSpendUsd, computed: tokenSpendUsd },
        toolSpendUsd,
        settleCoverage: { settled: rows.length, missing: 0, unbilled: 0 },
        perType: {
          agentic_repo_task: {
            totalSpendUsd,
            effectiveTasks,
            cpetUsd: totalSpendUsd / effectiveTasks,
            wasteShare: failedSpendUsd / totalSpendUsd,
          },
        },
      },
      harnessOverhead: {
        verifierExecutionUsd: 0,
        sandboxStartupUsd: 0,
        totalUsd: 0,
        note: "dry-run fixture",
      },
      scores: null,
    },
    rows,
    verifications: rows.map((row) => ({
      instanceId: row.instanceId,
      epoch: row.epoch,
      attempt: row.attempt,
      verification: row.verification!,
    })),
  };
}

function modelFixture(
  options: FixtureRunOptions,
  createdAt: string,
  configHash: string,
): {
  summary: RunSummary;
  rows: ArtifactAttemptRow[];
  verifications: [];
} {
  const base = { runId: options.runId, benchmarkId: "gpqa_diamond", model: options.model };
  const correctness = [true, false, true, false] as const;
  const rows = correctness.map((_correct, index) =>
    attemptRow({
      ...base,
      instanceId: `fixture__gpqa__${index}`,
      epoch: 1,
      attempt: 1,
      status: "ok",
      inputTokens: 320 + index * 10,
      outputTokens: 18,
      latencyMs: 2_000 + index * 100,
      verification: null,
      toolWallClockMs: 0,
      stopReason: null,
    }),
  );
  const tokenSpendUsd = rows.reduce((sum, row) => sum + row.cost.settledTokenUsd, 0);
  const correctCount = correctness.filter(Boolean).length;
  const money = {
    attempts: rows.length,
    totalSpendUsd: tokenSpendUsd,
    effectiveTasks: 0,
    cpetUsd: null,
    wasteShare: null,
    unverifiedSpendUsd: 0,
    tokenSpendUsd: { settled: tokenSpendUsd, computed: tokenSpendUsd },
    toolSpendUsd: 0,
    settleCoverage: { settled: rows.length, missing: 0, unbilled: 0 },
  };
  return {
    summary: {
      format_version: 1,
      runId: options.runId,
      configHash,
      generatedAt: createdAt,
      coverage: {
        attempts: rows.length,
        instances: rows.length,
        verifiedAttempts: 0,
        instancesWithVerification: 0,
      },
      quality: null,
      money,
      configs: {
        [`gpqa_diamond|${options.model}`]: { attempts: rows.length, quality: null, money },
      },
      byTaskType: {},
      byDifficultyTier: {},
      ledger: {
        totalSpendUsd: tokenSpendUsd,
        tokenSpendUsd: { settled: tokenSpendUsd, computed: tokenSpendUsd },
        toolSpendUsd: 0,
        settleCoverage: { settled: rows.length, missing: 0, unbilled: 0 },
        perType: {},
      },
      harnessOverhead: {
        verifierExecutionUsd: 0,
        sandboxStartupUsd: 0,
        totalUsd: 0,
        note: "dry-run fixture",
      },
      scores: {
        primary: { value: correctCount / rows.length, weight: 1 },
        runLevel: [
          {
            name: "gpqa_diamond",
            metrics: {
              accuracy: { value: correctCount / rows.length },
              correct: { value: correctCount },
            },
          },
        ],
      },
    },
    rows,
    verifications: [],
  };
}

/**
 * Writes one fixture run directory (`<artifactDir>/<runId>/`) with the same
 * four evidence files a real run leaves behind. Returns the directory.
 */
export function writeFixtureRun(options: FixtureRunOptions): { runDir: string } {
  const runId = assertRunId(options.runId, "fixture run id");
  const now = options.now ?? new Date();
  const createdAt = now.toISOString();
  const configHash = `fixture-${options.layer}-${runId}`;

  const built =
    options.layer === "task"
      ? taskFixture(options, createdAt, configHash)
      : modelFixture(options, createdAt, configHash);
  const manifest = {
    format_version: 1,
    runId,
    createdAt,
    updatedAt: createdAt,
    configHash,
    configSnapshot: {
      benchmarkId: options.layer === "task" ? "agentic_repo_task" : "gpqa_diamond",
      layer: options.layer,
      model: options.model,
      temperature: 0,
      gitSha: null,
      params: {
        epochs: options.layer === "task" ? 3 : 10,
        concurrency: 8,
        start: null,
        end: null,
        limit: null,
        artifactDir: null,
        resumeId: null,
      },
      priceTableRef: PRICE_TABLE_REF,
      taskConfiguration: { fixture: true, note: "dry-run fixture — not a real run configuration" },
    },
    tokencampVersion: "fixture",
    catalogSnapshotSha256: "fixture",
  };

  const runDir = path.join(options.artifactDir, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(runDir, "summary.json"), `${JSON.stringify(built.summary, null, 2)}\n`);
  writeFileSync(
    path.join(runDir, "results.jsonl"),
    built.rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );
  if (built.verifications.length > 0) {
    writeFileSync(
      path.join(runDir, "verifications.jsonl"),
      built.verifications.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
    );
  }
  return { runDir };
}
