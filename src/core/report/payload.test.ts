import { describe, expect, test } from "bun:test";
import { assembleReportPayload, ReportError } from "./payload";
import type { ReportManifest } from "./payload";
import type { RunSummary, SummaryGroup } from "../summary";
import type { MoneyAggregate, VerificationAggregate } from "../types";

const GEN = "2026-11-27T09:00:00.000Z";

/* ---------------- fixtures: one agentic run, mirroring the prototype's ----------------
   agentic numbers (4210 attempts, $1392 spend, 49 effective tasks, tier spread). */

const money = (overrides: Partial<MoneyAggregate> = {}): MoneyAggregate => ({
  attempts: 4210,
  totalSpendUsd: 1392,
  effectiveTasks: 49,
  cpetUsd: 1392 / 49,
  wasteShare: 0.52,
  unverifiedSpendUsd: 0,
  tokenSpendUsd: { settled: 1360, computed: 1305.5 },
  toolSpendUsd: 32,
  settleCoverage: { settled: 4210, missing: 0, unbilled: 0 },
  ...overrides,
});

const quality = (overrides: Partial<VerificationAggregate> = {}): VerificationAggregate => ({
  verifiedAttempts: 4210,
  taskSuccessRate: 0.42,
  meanQualityScore: 0.412,
  reliability: 0.42,
  instancesWithVerification: 50,
  ...overrides,
});

const group = (
  overrides: {
    attempts?: number;
    quality?: VerificationAggregate | null;
    money?: MoneyAggregate;
  } = {},
): SummaryGroup => ({
  attempts: overrides.attempts ?? 4210,
  quality: overrides.quality !== undefined ? overrides.quality : quality(),
  money: overrides.money ?? money(),
});

const taskManifest = (overrides: Partial<ReportManifest> = {}): ReportManifest => ({
  format_version: 1,
  runId: "run_2026-11-27_agentic",
  createdAt: "2026-11-27T03:14:15.926Z",
  updatedAt: "2026-11-27T09:02:00.000Z",
  configHash: "9f3a",
  configSnapshot: {
    benchmarkId: "agentic_repo_task",
    layer: "task",
    model: "kimi/kimi-k3.1-pro",
    temperature: 0,
    gitSha: "0fee203",
    params: {
      epochs: 3,
      concurrency: 8,
      start: null,
      end: null,
      limit: null,
      artifactDir: null,
      resumeId: null,
    },
    priceTableRef: "prices/prices.json@sha256:abc",
    taskConfiguration: { budgets: { turnCap: 30 } },
  },
  tokencampVersion: "2026.11.1",
  catalogSnapshotSha256: "def",
  ...overrides,
});

const taskSummary = (overrides: Partial<RunSummary> = {}): RunSummary => ({
  format_version: 1,
  runId: "run_2026-11-27_agentic",
  configHash: "9f3a",
  generatedAt: "2026-11-27T09:01:00.000Z",
  coverage: {
    attempts: 4210,
    instances: 50,
    verifiedAttempts: 4210,
    instancesWithVerification: 50,
  },
  quality: quality(),
  money: money(),
  configs: {
    "agentic_repo_task|kimi/kimi-k3.1-pro": group(),
  },
  byTaskType: {
    agentic_repo_task: group(),
  },
  byDifficultyTier: {
    easy: group({
      attempts: 1400,
      quality: quality({ taskSuccessRate: 0.86, meanQualityScore: 0.86, reliability: 0.86 }),
      money: money({
        attempts: 1400,
        totalSpendUsd: 210,
        effectiveTasks: 30,
        cpetUsd: 7.0,
        wasteShare: 0.3,
      }),
    }),
    medium: group({
      attempts: 1400,
      quality: quality({ taskSuccessRate: 0.43, meanQualityScore: 0.42, reliability: 0.4 }),
      money: money({
        attempts: 1400,
        totalSpendUsd: 380,
        effectiveTasks: 12,
        cpetUsd: 380 / 12,
        wasteShare: 0.4,
      }),
    }),
    hard: group({
      attempts: 1410,
      quality: quality({ taskSuccessRate: 0.05, meanQualityScore: 0.04, reliability: 0 }),
      money: money({
        attempts: 1410,
        totalSpendUsd: 802,
        effectiveTasks: 7,
        cpetUsd: 802 / 7,
        wasteShare: 0.85,
      }),
    }),
  },
  ledger: {
    totalSpendUsd: 1392,
    tokenSpendUsd: { settled: 1360, computed: 1305.5 },
    toolSpendUsd: 32,
    settleCoverage: { settled: 4210, missing: 0, unbilled: 0 },
    perType: {
      agentic_repo_task: {
        totalSpendUsd: 1392,
        effectiveTasks: 49,
        cpetUsd: 1392 / 49,
        wasteShare: 0.52,
      },
    },
  },
  harnessOverhead: {
    verifierExecutionUsd: 0.2,
    sandboxStartupUsd: 0.1,
    totalUsd: 0.3,
    note: "benchmark-side execution cost",
  },
  scores: null,
  ...overrides,
});

const tierOf = (modelId: string): string | undefined =>
  ({
    "kimi/kimi-k3.1-pro": "Premium",
    "zhipu/glm-5.3-flash": "Budget",
    "minimax/minimax-m3": "Standard",
    "qwen/qwen3.8-27b": "Standard",
  })[modelId];

/* A config group with round numbers; cpet = spend / eff (null when nothing passed). */
const cfgGroup = (o: {
  attempts: number;
  spend: number;
  eff: number;
  q: number;
  gate: number;
  rel: number;
  waste: number;
}): SummaryGroup => ({
  attempts: o.attempts,
  quality: quality({
    verifiedAttempts: o.attempts,
    meanQualityScore: o.q,
    taskSuccessRate: o.gate,
    reliability: o.rel,
  }),
  money: money({
    attempts: o.attempts,
    totalSpendUsd: o.spend,
    effectiveTasks: o.eff,
    cpetUsd: o.eff > 0 ? o.spend / o.eff : null,
    wasteShare: o.waste,
  }),
});

/** configs + byTaskType overrides for a multi-config run of one benchmark. */
function multiConfigSummary(configs: Readonly<Record<string, SummaryGroup>>): RunSummary {
  return taskSummary({ configs, byTaskType: { agentic_repo_task: group() } });
}

describe("assembleReportPayload — top-level identity", () => {
  test("run facts from the manifest + relative evidence refs", () => {
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary: taskSummary(),
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    expect(payload.format_version).toBe(1);
    expect(payload.runId).toBe("run_2026-11-27_agentic");
    expect(payload.date).toBe("2026-11-27");
    expect(payload.gitSha).toBe("0fee203");
    expect(payload.configHash).toBe("9f3a");
    expect(payload.benchmarkId).toBe("agentic_repo_task");
    expect(payload.layer).toBe("task");
    expect(payload.epochs).toBe(3);
    expect(payload.temperature).toBe(0);
    expect(payload.generatedAt).toBe(GEN);
    expect(payload.evidence).toEqual({
      config: "manifest.json",
      cost: "summary.json",
      trace: "results.jsonl",
      verification: "verifications.jsonl",
    });
  });

  test("refuses a summary that does not belong to the manifest (integrity)", () => {
    expect(() =>
      assembleReportPayload({
        manifest: taskManifest(),
        summary: taskSummary({ runId: "run_other" }),
        tierOf,
        generatedAt: GEN,
        hasVerifications: true,
      }),
    ).toThrow(ReportError);
    expect(() =>
      assembleReportPayload({
        manifest: taskManifest(),
        summary: taskSummary({ configHash: "different" }),
        tierOf,
        generatedAt: GEN,
        hasVerifications: true,
      }),
    ).toThrow(ReportError);
  });
});

describe("assembleReportPayload — schema pin", () => {
  test("the whole task-run payload, pinned as a literal — a shape change is a loud failure", () => {
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary: taskSummary(),
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const evidence = {
      config: "manifest.json",
      cost: "summary.json",
      trace: "results.jsonl",
      verification: "verifications.jsonl",
    };
    expect(payload).toEqual({
      format_version: 1,
      runId: "run_2026-11-27_agentic",
      date: "2026-11-27",
      gitSha: "0fee203",
      configHash: "9f3a",
      benchmarkId: "agentic_repo_task",
      layer: "task",
      epochs: 3,
      temperature: 0,
      generatedAt: GEN,
      evidence,
      header: {
        headline: {
          taskType: "agentic_repo_task",
          cpetUsd: 28.4082,
          configModel: "kimi/kimi-k3.1-pro",
          qualityScore: 0.412,
          evidence,
        },
        effectiveTasks: 49,
        wasteShare: 0.52,
        frontierConfigs: ["kimi/kimi-k3.1-pro"],
        perTypeCpetRange: [
          {
            taskType: "agentic_repo_task",
            minCpetUsd: 28.4082,
            maxCpetUsd: 28.4082,
            configCount: 1,
          },
        ],
      },
      modelLayer: null,
      taskLayer: [
        {
          taskType: "agentic_repo_task",
          configs: [
            {
              model: "kimi/kimi-k3.1-pro",
              qualityScore: 0.412,
              taskSuccessRate: 0.42,
              reliability: 0.42,
              cpetUsd: 28.4082,
              totalSpendUsd: 1392,
              effectiveTasks: 49,
              attempts: 4210,
              wasteShare: 0.52,
              onFrontier: true,
              evidence,
            },
          ],
          frontier: ["kimi/kimi-k3.1-pro"],
          costRanking: ["kimi/kimi-k3.1-pro"],
          diagnosis: [
            "Spend split: 48.0% on gate-passing attempts · 52.0% on failed attempts and retries.",
            "85.9 attempts per effective task on average.",
            "CPET by difficulty tier — easy $7.00 · medium $31.67 · hard $114.57.",
          ],
          suggestions: [
            "Excluding the hard tier drops CPET from $28.41 to $14.05 (−50.6%): the remaining tiers (easy, medium) carry the effective tasks.",
          ],
        },
      ],
    });
  });
});

describe("assembleReportPayload — diagnosis and suggestions", () => {
  const cleanTier = (): RunSummary =>
    taskSummary({
      configs: {
        "agentic_repo_task|kimi/kimi-k3.1-pro": cfgGroup({
          attempts: 3000,
          spend: 300,
          eff: 60,
          q: 0.5,
          gate: 0.5,
          rel: 0.5,
          waste: 0.5,
        }),
      },
      byTaskType: {
        agentic_repo_task: cfgGroup({
          attempts: 3000,
          spend: 300,
          eff: 60,
          q: 0.5,
          gate: 0.5,
          rel: 0.5,
          waste: 0.5,
        }),
      },
      byDifficultyTier: {
        easy: cfgGroup({
          attempts: 1000,
          spend: 100,
          eff: 50,
          q: 0.9,
          gate: 0.9,
          rel: 0.9,
          waste: 0.3,
        }),
        hard: cfgGroup({
          attempts: 2000,
          spend: 200,
          eff: 10,
          q: 0.1,
          gate: 0.1,
          rel: 0.1,
          waste: 0.8,
        }),
      },
      money: money({
        attempts: 3000,
        totalSpendUsd: 300,
        effectiveTasks: 60,
        cpetUsd: 5,
        wasteShare: 0.5,
      }),
    });

  test("base run: waste split, attempts per effective, per-tier CPET spread", () => {
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary: taskSummary(),
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    expect(entry.diagnosis).toEqual([
      "Spend split: 48.0% on gate-passing attempts · 52.0% on failed attempts and retries.",
      "85.9 attempts per effective task on average.",
      "CPET by difficulty tier — easy $7.00 · medium $31.67 · hard $114.57.",
    ]);
    expect(entry.suggestions).toHaveLength(1);
  });

  test("unverified spend and settle gaps are disclosed, never hidden", () => {
    const patched = money({
      unverifiedSpendUsd: 25.5,
      settleCoverage: { settled: 4200, missing: 8, unbilled: 2 },
    });
    const summary = taskSummary({
      money: patched,
      byTaskType: { agentic_repo_task: group({ money: patched }) },
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    const diagnosis = entry.diagnosis as string[];
    expect(diagnosis).toContain(
      "$25.50 of spend has no verification verdict — disclosed, excluded from waste share and the CPET denominator.",
    );
    expect(diagnosis).toContain(
      "10 of 4210 attempts lack a settled cost (8 missing, 2 unbilled) — computed-cost fallback applies to those rows.",
    );
  });

  test("tier-exclusion suggestion: exact economics, grounded in the payload's own numbers", () => {
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary: cleanTier(),
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    expect(entry.suggestions).toEqual([
      "Excluding the hard tier drops CPET from $5.00 to $2.00 (−60.0%): the remaining tiers (easy) carry the effective tasks.",
    ]);
  });

  test("no suggestion when the tier spread is small — nothing invented", () => {
    const summary = taskSummary({
      byDifficultyTier: {
        easy: cfgGroup({
          attempts: 1500,
          spend: 150,
          eff: 500,
          q: 0.9,
          gate: 0.9,
          rel: 0.9,
          waste: 0.1,
        }),
        medium: cfgGroup({
          attempts: 1500,
          spend: 150,
          eff: 400,
          q: 0.85,
          gate: 0.85,
          rel: 0.85,
          waste: 0.15,
        }),
      },
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    expect(entry.suggestions).toEqual([]);
  });

  test("domination suggestion (multi-config run): grounded in the frontier facts", () => {
    const summary = taskSummary({
      configs: {
        "agentic_repo_task|kimi/kimi-k3.1-pro": cfgGroup({
          attempts: 1000,
          spend: 900,
          eff: 450,
          q: 0.9,
          gate: 0.9,
          rel: 0.9,
          waste: 0.3,
        }),
        "agentic_repo_task|zhipu/glm-5.3-flash": cfgGroup({
          attempts: 1000,
          spend: 200,
          eff: 200,
          q: 0.8,
          gate: 0.8,
          rel: 0.8,
          waste: 0.2,
        }),
        "agentic_repo_task|minimax/minimax-m3": cfgGroup({
          attempts: 1000,
          spend: 850,
          eff: 340,
          q: 0.85,
          gate: 0.85,
          rel: 0.85,
          waste: 0.4,
        }),
      },
      byTaskType: {
        agentic_repo_task: cfgGroup({
          attempts: 3000,
          spend: 1950,
          eff: 990,
          q: 0.85,
          gate: 0.85,
          rel: 0.85,
          waste: 0.3,
        }),
      },
      byDifficultyTier: {},
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    expect(entry.suggestions).toEqual([
      "kimi/kimi-k3.1-pro dominates minimax/minimax-m3 — higher quality (0.900 vs 0.850) at lower CPET ($2.00 vs $2.50); dropping the dominated config costs no quality.",
    ]);
  });

  test("run with no tiers: no tier lines", () => {
    const summary = taskSummary({ byDifficultyTier: {} });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    const diagnosis = entry.diagnosis as string[];
    expect(diagnosis.some((line) => line.startsWith("CPET by difficulty tier"))).toBe(false);
    expect(entry.suggestions).toEqual([]);
  });
});

describe("assembleReportPayload — model layer", () => {
  const modelManifest = (): ReportManifest =>
    taskManifest({
      runId: "run_2026-11-27_gpqa",
      createdAt: "2026-11-27T05:00:00.000Z",
      configHash: "aa11",
      configSnapshot: {
        benchmarkId: "gpqa_diamond",
        layer: "model",
        model: "kimi/kimi-k3.1-pro",
        temperature: 0.5,
        gitSha: "0fee203",
        params: {
          epochs: 10,
          concurrency: 8,
          start: null,
          end: null,
          limit: null,
          artifactDir: null,
          resumeId: null,
        },
        priceTableRef: "prices/prices.json@sha256:abc",
        taskConfiguration: { promptTemplate: "gpqa" },
      },
    });

  const modelSummary = (overrides: Partial<RunSummary> = {}): RunSummary =>
    taskSummary({
      runId: "run_2026-11-27_gpqa",
      configHash: "aa11",
      coverage: {
        attempts: 198,
        instances: 198,
        verifiedAttempts: 0,
        instancesWithVerification: 0,
      },
      quality: null,
      money: money({
        attempts: 198,
        totalSpendUsd: 21.4,
        effectiveTasks: 0,
        cpetUsd: null,
        wasteShare: null,
      }),
      configs: { "gpqa_diamond|kimi/kimi-k3.1-pro": group() },
      byTaskType: {},
      byDifficultyTier: {},
      ledger: {
        totalSpendUsd: 21.4,
        tokenSpendUsd: { settled: 21.4, computed: 20.1 },
        toolSpendUsd: 0,
        settleCoverage: { settled: 198, missing: 0, unbilled: 0 },
        perType: {},
      },
      scores: {
        primary: { value: 0.912, weight: 1 },
        runLevel: [
          {
            name: "gpqa_diamond",
            metrics: { accuracy: { value: 0.912 }, correct: { value: 180.7 } },
          },
        ],
      },
      ...overrides,
    });

  test("model entry: tier badge, quality, value, speed null, run cost, metrics, evidence", () => {
    const payload = assembleReportPayload({
      manifest: modelManifest(),
      summary: modelSummary(),
      tierOf,
      generatedAt: GEN,
      hasVerifications: false,
    });
    const modelLayer = payload.modelLayer as Array<Record<string, unknown>>;
    expect(modelLayer).toHaveLength(1);
    const entry = modelLayer[0]!;
    expect(entry.modelId).toBe("kimi/kimi-k3.1-pro");
    expect(entry.tier).toBe("Premium");
    expect(entry.quality).toEqual({ value: 0.912, weight: 1 });
    // value = quality per USD, from the run's actual settled spend
    expect(entry.value).toEqual({ qualityPerUsd: 0.0426 });
    expect(entry.speed).toBeNull();
    expect(entry.runCostUsd).toBe(21.4);
    expect(entry.metrics).toEqual([
      { name: "gpqa_diamond", metrics: { accuracy: { value: 0.912 }, correct: { value: 180.7 } } },
    ]);
    expect(entry.evidence).toEqual({
      config: "manifest.json",
      cost: "summary.json",
      trace: "results.jsonl",
      verification: null,
    });
  });

  test("model-layer run with no scores block: refuse loudly, never publish an empty model layer", () => {
    expect(() =>
      assembleReportPayload({
        manifest: modelManifest(),
        summary: modelSummary({ scores: null }),
        tierOf,
        generatedAt: GEN,
        hasVerifications: false,
      }),
    ).toThrow(ReportError);
  });

  test("model outside the pinned matrix: refuse — nothing outside the matrix publishes (ADR-0004)", () => {
    expect(() =>
      assembleReportPayload({
        manifest: modelManifest(),
        summary: modelSummary(),
        tierOf: () => undefined,
        generatedAt: GEN,
        hasVerifications: false,
      }),
    ).toThrow(ReportError);
  });

  test("zero-spend model run: value null, not Infinity", () => {
    const payload = assembleReportPayload({
      manifest: modelManifest(),
      summary: modelSummary({
        money: money({
          attempts: 0,
          totalSpendUsd: 0,
          effectiveTasks: 0,
          cpetUsd: null,
          wasteShare: null,
        }),
      }),
      tierOf,
      generatedAt: GEN,
      hasVerifications: false,
    });
    expect(
      ((payload.modelLayer as Array<Record<string, unknown>>)[0]!.value as Record<string, unknown>)
        .qualityPerUsd,
    ).toBeNull();
  });

  test("task-layer run: no model layer", () => {
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary: taskSummary(),
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    expect(payload.modelLayer).toBeNull();
  });
});

describe("assembleReportPayload — header KPI facts", () => {
  test("single-config run: headline = the run's flagship config; range strip spans the configs' CPETs", () => {
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary: taskSummary(),
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const header = payload.header as Record<string, unknown>;
    expect(header.effectiveTasks).toBe(49);
    expect(header.wasteShare).toBeCloseTo(0.52, 10);
    expect(header.frontierConfigs).toEqual(["kimi/kimi-k3.1-pro"]);
    const headline = header.headline as Record<string, unknown>;
    expect(headline.taskType).toBe("agentic_repo_task");
    expect(headline.configModel).toBe("kimi/kimi-k3.1-pro");
    expect(headline.cpetUsd).toBe(28.4082);
    expect(headline.qualityScore).toBeCloseTo(0.412, 10);
    expect(headline.evidence).toEqual({
      config: "manifest.json",
      cost: "summary.json",
      trace: "results.jsonl",
      verification: "verifications.jsonl",
    });
    expect(header.perTypeCpetRange).toEqual([
      { taskType: "agentic_repo_task", minCpetUsd: 28.4082, maxCpetUsd: 28.4082, configCount: 1 },
    ]);
  });

  test("multi-config run: headline = highest-quality frontier config; range spans all CPETs", () => {
    const summary = multiConfigSummary({
      "agentic_repo_task|kimi/kimi-k3.1-pro": cfgGroup({
        attempts: 1000,
        spend: 900,
        eff: 450,
        q: 0.9,
        gate: 0.9,
        rel: 0.9,
        waste: 0.3,
      }),
      "agentic_repo_task|zhipu/glm-5.3-flash": cfgGroup({
        attempts: 1000,
        spend: 200,
        eff: 200,
        q: 0.8,
        gate: 0.8,
        rel: 0.8,
        waste: 0.2,
      }),
      "agentic_repo_task|minimax/minimax-m3": cfgGroup({
        attempts: 1000,
        spend: 850,
        eff: 340,
        q: 0.85,
        gate: 0.85,
        rel: 0.85,
        waste: 0.4,
      }),
      "agentic_repo_task|qwen/qwen3.8-27b": cfgGroup({
        attempts: 1000,
        spend: 500,
        eff: 0,
        q: 0.95,
        gate: 0,
        rel: 0,
        waste: 1.0,
      }),
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const header = payload.header as Record<string, unknown>;
    // kimi (q 0.9, $2.00) and flash (q 0.8, $1.00) are on the frontier; the
    // headline is the highest-quality frontier config — kimi, not the cheapest.
    expect(header.frontierConfigs).toEqual(["kimi/kimi-k3.1-pro", "zhipu/glm-5.3-flash"]);
    expect((header.headline as Record<string, unknown>).configModel).toBe("kimi/kimi-k3.1-pro");
    expect(header.perTypeCpetRange).toEqual([
      { taskType: "agentic_repo_task", minCpetUsd: 1.0, maxCpetUsd: 2.5, configCount: 4 },
    ]);
  });

  test("run with no effective tasks anywhere: headline CPET null, never invented", () => {
    const summary = taskSummary({
      configs: {
        "agentic_repo_task|kimi/kimi-k3.1-pro": cfgGroup({
          attempts: 100,
          spend: 50,
          eff: 0,
          q: 0.1,
          gate: 0,
          rel: 0,
          waste: 1,
        }),
      },
      byTaskType: {
        agentic_repo_task: cfgGroup({
          attempts: 100,
          spend: 50,
          eff: 0,
          q: 0.1,
          gate: 0,
          rel: 0,
          waste: 1,
        }),
      },
      money: money({
        attempts: 100,
        totalSpendUsd: 50,
        effectiveTasks: 0,
        cpetUsd: null,
        wasteShare: null,
      }),
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const header = payload.header as Record<string, unknown>;
    expect((header.headline as Record<string, unknown>).cpetUsd).toBeNull();
    expect(header.frontierConfigs).toEqual([]);
    expect(header.effectiveTasks).toBe(0);
    expect(header.wasteShare).toBeNull();
    expect(header.perTypeCpetRange).toEqual([
      { taskType: "agentic_repo_task", minCpetUsd: null, maxCpetUsd: null, configCount: 1 },
    ]);
  });

  test("model-layer run: no header, no task layer", () => {
    const manifest = taskManifest({
      configSnapshot: {
        ...taskManifest().configSnapshot,
        benchmarkId: "gpqa_diamond",
        layer: "model",
      },
    });
    const summary = taskSummary({
      configs: {},
      byTaskType: {},
      quality: null,
      scores: {
        primary: { value: 0.912, weight: 1 },
        runLevel: [{ name: "gpqa_diamond", metrics: { accuracy: { value: 0.912 } } }],
      },
    });
    const payload = assembleReportPayload({
      manifest,
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: false,
    });
    expect(payload.header).toBeNull();
    expect(payload.taskLayer).toBeNull();
    expect(payload.evidence.verification).toBeNull();
  });
});

describe("assembleReportPayload — task layer", () => {
  test("single config: quality, money, frontier, ranking, evidence", () => {
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary: taskSummary(),
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const taskLayer = payload.taskLayer as Array<Record<string, unknown>>;
    expect(taskLayer).toHaveLength(1);
    const entry = taskLayer[0]!;
    expect(entry.taskType).toBe("agentic_repo_task");
    const configs = entry.configs as Array<Record<string, unknown>>;
    expect(configs).toHaveLength(1);
    const config = configs[0]!;
    expect(config.model).toBe("kimi/kimi-k3.1-pro");
    expect(config.qualityScore).toBeCloseTo(0.412, 10);
    expect(config.taskSuccessRate).toBeCloseTo(0.42, 10);
    expect(config.reliability).toBeCloseTo(0.42, 10);
    expect(config.cpetUsd).toBe(28.4082); // 1392/49 rounded to the payload's 4dp display precision
    expect(config.totalSpendUsd).toBe(1392);
    expect(config.effectiveTasks).toBe(49);
    expect(config.attempts).toBe(4210);
    expect(config.wasteShare).toBeCloseTo(0.52, 10);
    expect(config.onFrontier).toBe(true);
    expect(config.evidence).toEqual({
      config: "manifest.json",
      cost: "summary.json",
      trace: "results.jsonl",
      verification: "verifications.jsonl",
    });
    expect(entry.frontier).toEqual(["kimi/kimi-k3.1-pro"]);
    expect(entry.costRanking).toEqual(["kimi/kimi-k3.1-pro"]);
  });

  test("Pareto frontier: dominated configs excluded; null-CPET configs unranked and off-frontier", () => {
    // A: high quality, high CPET → frontier. B: cheap, lower quality → frontier.
    // C: dominated (A is higher quality at lower CPET). D: nothing effective → CPET null.
    const summary = multiConfigSummary({
      "agentic_repo_task|kimi/kimi-k3.1-pro": cfgGroup({
        attempts: 1000,
        spend: 900,
        eff: 450,
        q: 0.9,
        gate: 0.9,
        rel: 0.9,
        waste: 0.3,
      }),
      "agentic_repo_task|zhipu/glm-5.3-flash": cfgGroup({
        attempts: 1000,
        spend: 200,
        eff: 200,
        q: 0.8,
        gate: 0.8,
        rel: 0.8,
        waste: 0.2,
      }),
      "agentic_repo_task|minimax/minimax-m3": cfgGroup({
        attempts: 1000,
        spend: 850,
        eff: 340,
        q: 0.85,
        gate: 0.85,
        rel: 0.85,
        waste: 0.4,
      }),
      "agentic_repo_task|qwen/qwen3.8-27b": cfgGroup({
        attempts: 1000,
        spend: 500,
        eff: 0,
        q: 0.95,
        gate: 0,
        rel: 0,
        waste: 1.0,
      }),
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    expect(entry.frontier).toEqual(["kimi/kimi-k3.1-pro", "zhipu/glm-5.3-flash"]);
    expect(entry.costRanking).toEqual([
      "zhipu/glm-5.3-flash",
      "kimi/kimi-k3.1-pro",
      "minimax/minimax-m3",
      "qwen/qwen3.8-27b",
    ]);
    const byModel = Object.fromEntries(
      (entry.configs as Array<Record<string, unknown>>).map((c) => [c.model, c]),
    );
    expect(byModel["kimi/kimi-k3.1-pro"]!.onFrontier).toBe(true);
    expect(byModel["zhipu/glm-5.3-flash"]!.onFrontier).toBe(true);
    expect(byModel["minimax/minimax-m3"]!.onFrontier).toBe(false);
    expect(byModel["qwen/qwen3.8-27b"]!.onFrontier).toBe(false);
    expect(byModel["qwen/qwen3.8-27b"]!.cpetUsd).toBeNull();
    expect(byModel["qwen/qwen3.8-27b"]!.qualityScore).toBeCloseTo(0.95, 10);
  });

  test("config with no verified rows: quality fields null, not invented", () => {
    const summary = multiConfigSummary({
      "agentic_repo_task|kimi/kimi-k3.1-pro": {
        attempts: 500,
        quality: null,
        money: money({
          attempts: 500,
          totalSpendUsd: 100,
          effectiveTasks: 0,
          cpetUsd: null,
          wasteShare: null,
        }),
      },
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const config = (
      (payload.taskLayer as Array<Record<string, unknown>>)[0]!.configs as Array<
        Record<string, unknown>
      >
    )[0]!;
    expect(config.qualityScore).toBeNull();
    expect(config.taskSuccessRate).toBeNull();
    expect(config.reliability).toBeNull();
    expect(config.cpetUsd).toBeNull();
    expect(config.wasteShare).toBeNull();
    expect(config.totalSpendUsd).toBe(100);
  });
});

describe("assembleReportPayload — wrap-up refusals (malformed input never publishes)", () => {
  test("an unsupported summary format_version refuses — the payload is built for one summary shape", () => {
    expect(() =>
      assembleReportPayload({
        manifest: taskManifest(),
        summary: taskSummary({ format_version: 2 }),
        tierOf,
        generatedAt: GEN,
        hasVerifications: true,
      }),
    ).toThrow(/summary format_version 2 is not supported/);
  });

  test("a summary missing its containers refuses cleanly, never a TypeError", () => {
    const missingConfigs = taskSummary({ configs: undefined });
    expect(() =>
      assembleReportPayload({
        manifest: taskManifest(),
        summary: missingConfigs,
        tierOf,
        generatedAt: GEN,
        hasVerifications: true,
      }),
    ).toThrow(ReportError);
    const missingTypes = taskSummary({ byTaskType: undefined });
    expect(() =>
      assembleReportPayload({
        manifest: taskManifest(),
        summary: missingTypes,
        tierOf,
        generatedAt: GEN,
        hasVerifications: true,
      }),
    ).toThrow(ReportError);
  });

  test("a config group without its money aggregate refuses cleanly, never a TypeError", () => {
    const summary = taskSummary({
      configs: {
        "agentic_repo_task|kimi/kimi-k3.1-pro": { attempts: 10 } as unknown as SummaryGroup,
      },
    });
    expect(() =>
      assembleReportPayload({
        manifest: taskManifest(),
        summary,
        tierOf,
        generatedAt: GEN,
        hasVerifications: true,
      }),
    ).toThrow(/summary\.configs\["agentic_repo_task\|kimi\/kimi-k3\.1-pro"\]\.money/);
  });

  test("a manifest layer outside task|model refuses — never a layer-less empty payload", () => {
    const manifest = taskManifest({
      configSnapshot: {
        ...taskManifest().configSnapshot,
        layer: "benchmark" as never,
      },
    });
    expect(() =>
      assembleReportPayload({
        manifest,
        summary: taskSummary(),
        tierOf,
        generatedAt: GEN,
        hasVerifications: true,
      }),
    ).toThrow(/configSnapshot\.layer benchmark is neither "task" nor "model"/);
  });

  test("a malformed model-layer scores block refuses rather than dropping fields", () => {
    const manifest = taskManifest({
      configSnapshot: {
        ...taskManifest().configSnapshot,
        benchmarkId: "gpqa_diamond",
        layer: "model",
      },
    });
    const summary = taskSummary({
      scores: { primary: { value: 0.9 }, runLevel: [] } as never,
    });
    expect(() =>
      assembleReportPayload({
        manifest,
        summary,
        tierOf,
        generatedAt: GEN,
        hasVerifications: false,
      }),
    ).toThrow(/scores block is not a primary score/);
  });
});

describe("assembleReportPayload — wrap-up payload truth", () => {
  test("unverified spend is netted out of the gate-passing share, not counted as passing", () => {
    const patched = money({ unverifiedSpendUsd: 139.2 }); // 10% of the run's $1392
    const summary = taskSummary({
      money: patched,
      byTaskType: { agentic_repo_task: group({ money: patched }) },
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const diagnosis = (payload.taskLayer as Array<Record<string, unknown>>)[0]!
      .diagnosis as string[];
    // 100% − 52% failed − 10% unverified = 38% gate-passing.
    expect(diagnosis[0]).toBe(
      "Spend split: 38.0% on gate-passing attempts · 52.0% on failed attempts and retries.",
    );
  });

  test("domination message names the axis that is actually better (equal quality)", () => {
    const summary = taskSummary({
      configs: {
        "agentic_repo_task|kimi/kimi-k3.1-pro": cfgGroup({
          attempts: 1000,
          spend: 900,
          eff: 450,
          q: 0.9,
          gate: 0.9,
          rel: 0.9,
          waste: 0.3,
        }),
        "agentic_repo_task|minimax/minimax-m3": cfgGroup({
          attempts: 1000,
          spend: 1000,
          eff: 400,
          q: 0.9,
          gate: 0.9,
          rel: 0.9,
          waste: 0.3,
        }),
      },
      byDifficultyTier: {},
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    // Equal quality, lower CPET: "higher quality (0.900 vs 0.900)" would be a lie.
    expect(entry.suggestions).toEqual([
      "kimi/kimi-k3.1-pro dominates minimax/minimax-m3 — equal quality (0.900) at lower CPET ($2.00 vs $2.50); dropping the dominated config costs no quality.",
    ]);
  });

  test("an exact tie stays on the frontier — neither config dominates the other", () => {
    const summary = taskSummary({
      configs: {
        "agentic_repo_task|kimi/kimi-k3.1-pro": cfgGroup({
          attempts: 1000,
          spend: 400,
          eff: 200,
          q: 0.8,
          gate: 0.8,
          rel: 0.8,
          waste: 0.2,
        }),
        "agentic_repo_task|minimax/minimax-m3": cfgGroup({
          attempts: 1000,
          spend: 800,
          eff: 400,
          q: 0.8,
          gate: 0.8,
          rel: 0.8,
          waste: 0.2,
        }),
      },
      byDifficultyTier: {},
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    expect(entry.frontier).toEqual(["kimi/kimi-k3.1-pro", "minimax/minimax-m3"]);
    expect(entry.suggestions).toEqual([]);
  });

  test("tier-exclusion CPET keeps the untiered rows it does not exclude", () => {
    // Tiers sum to $400/45 effective; the run is $500/50 — the untiered
    // $100/5 stays in the run after excluding hard, so the post-exclusion CPET
    // is 200/45, not the remaining tiers' own 100/40.
    const summary = taskSummary({
      byTaskType: {
        agentic_repo_task: cfgGroup({
          attempts: 100,
          spend: 500,
          eff: 50,
          q: 0.4,
          gate: 0.4,
          rel: 0.4,
          waste: 0.4,
        }),
      },
      byDifficultyTier: {
        easy: cfgGroup({
          attempts: 20,
          spend: 100,
          eff: 40,
          q: 0.9,
          gate: 0.9,
          rel: 0.9,
          waste: 0.1,
        }),
        hard: cfgGroup({
          attempts: 60,
          spend: 300,
          eff: 5,
          q: 0.2,
          gate: 0.2,
          rel: 0.2,
          waste: 0.7,
        }),
      },
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const entry = (payload.taskLayer as Array<Record<string, unknown>>)[0]!;
    expect(entry.suggestions).toEqual([
      "Excluding the hard tier drops CPET from $10.00 to $4.44 (−55.6%): the remaining tiers (easy) carry the effective tasks.",
    ]);
  });

  test("multi-type run: the headline names the flagship's own task type", () => {
    const summary = taskSummary({
      configs: {
        "agentic_repo_task|kimi/kimi-k3.1-pro": cfgGroup({
          attempts: 100,
          spend: 400,
          eff: 200,
          q: 0.7,
          gate: 0.7,
          rel: 0.7,
          waste: 0.3,
        }),
        "code_generation|kimi/kimi-k3.1-pro": cfgGroup({
          attempts: 100,
          spend: 900,
          eff: 450,
          q: 0.9,
          gate: 0.9,
          rel: 0.9,
          waste: 0.3,
        }),
      },
      byTaskType: {
        agentic_repo_task: group(),
        code_generation: group(),
      },
      byDifficultyTier: {},
    });
    const payload = assembleReportPayload({
      manifest: taskManifest(),
      summary,
      tierOf,
      generatedAt: GEN,
      hasVerifications: true,
    });
    const header = payload.header as Record<string, unknown>;
    // entries are sorted agentic_repo_task → code_generation; the flagship is
    // the code_generation config, so entries[0] would have named the wrong type.
    expect((header.headline as Record<string, unknown>).taskType).toBe("code_generation");
  });
});
