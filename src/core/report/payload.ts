import type { BenchmarkLayer, RunLevelScore, RunParams } from "../types";
import type { RunSummary, SummaryGroup } from "../summary";

/** Payload-shape or input problems that must refuse the assembly loudly. */
export class ReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportError";
  }
}

/** The Report Payload's format version (Benchmarks API, ADR-0008). */
export const REPORT_FORMAT_VERSION = 1;

/**
 * The report assembler's input contract for a run's manifest.json — the stored
 * manifest shape (core/artifacts.ts). Structural: the parsed JSON satisfies it;
 * the assembler refuses anything missing the fields it consumes.
 */
export interface ReportManifest {
  readonly format_version: number;
  readonly runId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resumedAt?: readonly string[];
  readonly configHash: string;
  readonly configSnapshot: {
    readonly benchmarkId: string;
    readonly layer: BenchmarkLayer;
    readonly model: string;
    readonly temperature: number;
    readonly gitSha: string | null;
    readonly params: RunParams;
    readonly priceTableRef: string | null;
    readonly taskConfiguration: unknown;
  };
  readonly tokencampVersion: string | null;
  readonly catalogSnapshotSha256: string;
}

/**
 * Evidence refs, relative to the report's own URL (`runs/<runId>/report.json`):
 * the ⚙/$/⧉ glyph targets. Relative URLs survive the future origin swap
 * (ADR-0008) and keep consumers off harness paths.
 */
export interface EvidenceRefs {
  /** ⚙ — the Task Configuration snapshot (manifest.json). */
  readonly config: string;
  /** $ — the money aggregates (summary.json). */
  readonly cost: string;
  /** ⧉ — attempt-level rows incl. raw calls and traces (results.jsonl). */
  readonly trace: string;
  /** The verdict stream (verifications.jsonl); null when the run has none. */
  readonly verification: string | null;
}

export interface ReportPayload {
  readonly format_version: number;
  readonly runId: string;
  /** The run's date (manifest createdAt, UTC day). */
  readonly date: string;
  readonly gitSha: string | null;
  readonly configHash: string;
  readonly benchmarkId: string;
  readonly layer: BenchmarkLayer;
  readonly epochs: number;
  readonly temperature: number;
  readonly generatedAt: string;
  readonly evidence: EvidenceRefs;
  /** Header KPI facts — task-layer runs only; null for model-layer runs. */
  readonly header: unknown;
  /** Model layer leaderboard entries — model-layer runs only; null otherwise. */
  readonly modelLayer: unknown;
  /** Task layer entries — task-layer runs only; null otherwise. */
  readonly taskLayer: unknown;
}

export interface ReportTaskConfig {
  readonly model: string;
  readonly qualityScore: number | null;
  readonly taskSuccessRate: number | null;
  readonly reliability: number | null;
  readonly cpetUsd: number | null;
  readonly totalSpendUsd: number;
  readonly effectiveTasks: number;
  readonly attempts: number;
  readonly wasteShare: number | null;
  readonly onFrontier: boolean;
  readonly evidence: EvidenceRefs;
}

export interface ReportTaskLayerEntry {
  readonly taskType: string;
  readonly configs: readonly ReportTaskConfig[];
  /** Models on the quality–CPET Pareto frontier, highest quality first. */
  readonly frontier: readonly string[];
  /** Models by CPET ascending; configs with no effective tasks trail unranked. */
  readonly costRanking: readonly string[];
  readonly diagnosis: readonly string[];
  readonly suggestions: readonly string[];
}

/** Money and rates are rounded to 4dp in the payload — display contract precision; full precision lives in the published evidence files. */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function evidenceRefs(hasVerifications: boolean): EvidenceRefs {
  return {
    config: "manifest.json",
    cost: "summary.json",
    trace: "results.jsonl",
    verification: hasVerifications ? "verifications.jsonl" : null,
  };
}

/** summary.configs keys are `${benchmarkId}|${model}` — split at the first separator. */
function splitConfigKey(key: string): { benchmarkId: string; model: string } {
  const sep = key.indexOf("|");
  if (sep < 0) {
    throw new ReportError(
      `summary.configs key "${key}" is not benchmarkId|model — refusing to assemble`,
    );
  }
  return { benchmarkId: key.slice(0, sep), model: key.slice(sep + 1) };
}

/**
 * The quality–CPET Pareto frontier: a config is dominated when another config
 * of the same task type has quality ≥ its quality at CPET ≤ its CPET (one
 * strict). Sweep quality-descending (ties → cheaper first), keeping configs
 * whose CPET undercuts everything of higher quality. Configs with no CPET
 * (nothing effective) cannot sit on a cost frontier.
 */
function paretoFrontier(
  configs: readonly { model: string; qualityScore: number | null; cpetUsd: number | null }[],
): Set<string> {
  const ranked = configs
    .filter((c) => c.cpetUsd !== null && c.qualityScore !== null)
    .sort((a, b) => b.qualityScore! - a.qualityScore! || a.cpetUsd! - b.cpetUsd!);
  const frontier = new Set<string>();
  let bestCpet = Number.POSITIVE_INFINITY;
  for (const c of ranked) {
    if (c.cpetUsd! < bestCpet) {
      frontier.add(c.model);
      bestCpet = c.cpetUsd!;
    }
  }
  return frontier;
}

export interface ReportHeader {
  /** "How much does a customer pay to complete an effective task?" — the highest-quality frontier config of the run's flagship type. */
  readonly headline: {
    readonly taskType: string;
    readonly cpetUsd: number | null;
    readonly configModel: string | null;
    readonly qualityScore: number | null;
    readonly evidence: EvidenceRefs;
  };
  readonly effectiveTasks: number;
  readonly wasteShare: number | null;
  readonly frontierConfigs: readonly string[];
  /** The per-type CPET range strip: min–max CPET across each type's configs. */
  readonly perTypeCpetRange: readonly {
    readonly taskType: string;
    readonly minCpetUsd: number | null;
    readonly maxCpetUsd: number | null;
    readonly configCount: number;
  }[];
}

const TIER_ORDER = ["easy", "medium", "hard"] as const;

const money2 = (usd: number): string => `$${usd.toFixed(2)}`;

/**
 * Mechanical efficiency diagnosis (ADR-0006 aggregates, deterministic rules):
 * every line's numbers are computable from the published payload/evidence, so
 * the lines are regenerable at any time and never editorial. Ordered:
 * waste split, attempts per effective task, per-tier CPET spread, unverified
 * spend, settle gaps.
 */
function generateDiagnosis(
  group: SummaryGroup,
  tierGroups: readonly (readonly [string, SummaryGroup])[],
): string[] {
  const lines: string[] = [];
  const { money } = group;
  if (money.attempts > 0 && money.wasteShare !== null) {
    lines.push(
      `Spend split: ${((1 - money.wasteShare) * 100).toFixed(1)}% on gate-passing attempts · ${(money.wasteShare * 100).toFixed(1)}% on failed attempts and retries.`,
    );
  }
  if (money.effectiveTasks > 0) {
    lines.push(
      `${(money.attempts / money.effectiveTasks).toFixed(1)} attempts per effective task on average.`,
    );
  }
  const tierCpets = tierGroups
    .filter(
      ([tier, tierGroup]) =>
        tierGroup.money.cpetUsd !== null &&
        TIER_ORDER.includes(tier as (typeof TIER_ORDER)[number]),
    )
    .sort(
      ([a], [b]) =>
        TIER_ORDER.indexOf(a as (typeof TIER_ORDER)[number]) -
        TIER_ORDER.indexOf(b as (typeof TIER_ORDER)[number]),
    );
  if (tierCpets.length > 0) {
    lines.push(
      `CPET by difficulty tier — ${tierCpets.map(([tier, tierGroup]) => `${tier} ${money2(tierGroup.money.cpetUsd!)}`).join(" · ")}.`,
    );
  }
  if (money.unverifiedSpendUsd > 0) {
    lines.push(
      `${money2(money.unverifiedSpendUsd)} of spend has no verification verdict — disclosed, excluded from waste share and the CPET denominator.`,
    );
  }
  const missing = money.settleCoverage.missing ?? 0;
  const unbilled = money.settleCoverage.unbilled ?? 0;
  if (missing + unbilled > 0) {
    lines.push(
      `${missing + unbilled} of ${money.attempts} attempts lack a settled cost (${missing} missing, ${unbilled} unbilled) — computed-cost fallback applies to those rows.`,
    );
  }
  return lines;
}

/**
 * Mechanical optimization suggestions: only advice derivable from the run's
 * own published numbers, in fixed order (tier-exclusion economics, frontier
 * domination). Empty when nothing clears the bar — never invented.
 */
function generateSuggestions(
  group: SummaryGroup,
  tierGroups: readonly (readonly [string, SummaryGroup])[],
  configs: readonly ReportTaskConfig[],
): string[] {
  const suggestions: string[] = [];

  // Tier-exclusion economics: when one difficulty tier costs ≥2× per effective
  // task, excluding it quantifies the CPET drop from the run's own aggregates.
  const tierCpets = tierGroups
    .filter(
      ([tier, tierGroup]) =>
        tierGroup.money.cpetUsd !== null &&
        TIER_ORDER.includes(tier as (typeof TIER_ORDER)[number]),
    )
    .sort(
      ([a, aGroup], [b, bGroup]) =>
        bGroup.money.cpetUsd! - aGroup.money.cpetUsd! ||
        TIER_ORDER.indexOf(b as (typeof TIER_ORDER)[number]) -
          TIER_ORDER.indexOf(a as (typeof TIER_ORDER)[number]),
    );
  const worst = tierCpets[0];
  const rest = tierCpets.slice(1);
  if (
    worst !== undefined &&
    rest.length > 0 &&
    group.money.cpetUsd !== null &&
    worst[1].money.cpetUsd! >= 2 * Math.min(...rest.map(([, rg]) => rg.money.cpetUsd!)) &&
    rest.some(([, rg]) => rg.money.effectiveTasks > 0)
  ) {
    const restSpend = rest.reduce((sum, [, rg]) => sum + rg.money.totalSpendUsd, 0);
    const restEff = rest.reduce((sum, [, rg]) => sum + rg.money.effectiveTasks, 0);
    const restCpet = restSpend / restEff;
    const drop = 1 - restCpet / group.money.cpetUsd;
    suggestions.push(
      `Excluding the ${worst[0]} tier drops CPET from ${money2(group.money.cpetUsd)} to ${money2(restCpet)} (−${(drop * 100).toFixed(1)}%): the remaining tiers (${rest
        .map(([tier]) => tier)
        .sort(
          (a, b) =>
            TIER_ORDER.indexOf(a as (typeof TIER_ORDER)[number]) -
            TIER_ORDER.indexOf(b as (typeof TIER_ORDER)[number]),
        )
        .join(", ")}) carry the effective tasks.`,
    );
  }

  // Frontier domination: for each dominated config, name the frontier config
  // that beats it (highest quality wins ties) — dropping the dominated config
  // costs no quality and lowers spend.
  const frontierConfigs = configs.filter((c) => c.onFrontier);
  for (const dominated of configs) {
    if (dominated.onFrontier || dominated.cpetUsd === null || dominated.qualityScore === null) {
      continue;
    }
    const dominator = frontierConfigs
      .filter(
        (f) =>
          f.qualityScore !== null &&
          f.cpetUsd !== null &&
          f.qualityScore >= dominated.qualityScore! &&
          f.cpetUsd <= dominated.cpetUsd! &&
          (f.qualityScore > dominated.qualityScore! || f.cpetUsd < dominated.cpetUsd!),
      )
      .sort((a, b) => b.qualityScore! - a.qualityScore! || a.cpetUsd! - b.cpetUsd!)[0];
    if (dominator !== undefined) {
      suggestions.push(
        `${dominator.model} dominates ${dominated.model} — higher quality (${dominator.qualityScore!.toFixed(3)} vs ${dominated.qualityScore!.toFixed(3)}) at lower CPET (${money2(dominator.cpetUsd!)} vs ${money2(dominated.cpetUsd!)}); dropping the dominated config costs no quality.`,
      );
    }
  }
  return suggestions;
}

function buildTaskLayerEntry(
  taskType: string,
  summary: RunSummary,
  evidence: EvidenceRefs,
): ReportTaskLayerEntry {
  const configs = Object.entries(summary.configs)
    .filter(([key]) => splitConfigKey(key).benchmarkId === taskType)
    .map(([key, groupValue]) => {
      const { model } = splitConfigKey(key);
      return {
        model,
        qualityScore: groupValue.quality?.meanQualityScore ?? null,
        taskSuccessRate: groupValue.quality?.taskSuccessRate ?? null,
        reliability: groupValue.quality?.reliability ?? null,
        cpetUsd: groupValue.money.cpetUsd === null ? null : round4(groupValue.money.cpetUsd),
        totalSpendUsd: round4(groupValue.money.totalSpendUsd),
        effectiveTasks: groupValue.money.effectiveTasks,
        attempts: groupValue.money.attempts,
        wasteShare:
          groupValue.money.wasteShare === null ? null : round4(groupValue.money.wasteShare),
        onFrontier: false,
        evidence,
      } satisfies ReportTaskConfig;
    });
  const frontier = paretoFrontier(configs);
  const withFlags = configs.map((c) => ({ ...c, onFrontier: frontier.has(c.model) }));
  const costRanking = [
    ...withFlags
      .filter((c) => c.cpetUsd !== null)
      .sort((a, b) => a.cpetUsd! - b.cpetUsd!)
      .map((c) => c.model),
    ...withFlags.filter((c) => c.cpetUsd === null).map((c) => c.model),
  ];
  // byDifficultyTier is run-wide, not per type — tier facts are exact only when
  // the run covers exactly one task type; skipped otherwise, never misattributed.
  const typeGroup = summary.byTaskType[taskType];
  if (typeGroup === undefined) {
    throw new ReportError(
      `summary.byTaskType has no group for "${taskType}" — refusing to assemble`,
    );
  }
  const typeGroups = Object.entries(summary.byTaskType);
  const tierGroups =
    typeGroups.length === 1 && typeGroup !== undefined
      ? TIER_ORDER.filter((tier) => summary.byDifficultyTier[tier] !== undefined).map(
          (tier) => [tier, summary.byDifficultyTier[tier]!] as const,
        )
      : [];
  return {
    taskType,
    configs: withFlags,
    frontier: [...frontier],
    costRanking,
    diagnosis: generateDiagnosis(typeGroup, tierGroups),
    suggestions: generateSuggestions(typeGroup, tierGroups, withFlags),
  };
}

export interface ReportModelEntry {
  readonly modelId: string;
  /** Price Tier from the pinned matrix (models/matrix.json) — the badge. */
  readonly tier: string;
  /** The benchmark's primary run-level score (accuracy for the MCQ layer). */
  readonly quality: { readonly value: number; readonly weight: number };
  /** Token Economics: quality per USD of the run's actual settled spend. */
  readonly value: { readonly qualityPerUsd: number | null };
  /** Output tokens/sec — summary.json carries no throughput data in v1; the field is schema-ready. */
  readonly speed: null;
  readonly runCostUsd: number;
  readonly metrics: readonly RunLevelScore[];
  readonly evidence: EvidenceRefs;
}

function buildModelLayer(
  summary: RunSummary,
  modelId: string,
  tierOf: (modelId: string) => string | undefined,
  evidence: EvidenceRefs,
): ReportModelEntry[] {
  const scores = summary.scores;
  if (scores === null || scores.primary === null) {
    throw new ReportError(
      `model-layer run has no scores block — a model-layer report without its scores would publish an empty model layer, refusing`,
    );
  }
  const models = new Set(Object.keys(summary.configs).map((key) => splitConfigKey(key).model));
  models.add(modelId);
  if (models.size > 1) {
    throw new ReportError(
      `model-layer run covers several models (${[...models].join(", ")}) — summary.json scores are run-level and cannot be attributed per model; refusing rather than mispublishing`,
    );
  }
  const tier = tierOf(modelId);
  if (tier === undefined) {
    throw new ReportError(
      `model "${modelId}" is not in the pinned matrix — nothing outside the matrix publishes (ADR-0004)`,
    );
  }
  const spend = summary.money.totalSpendUsd;
  return [
    {
      modelId,
      tier,
      quality: { value: scores.primary.value, weight: scores.primary.weight },
      value: { qualityPerUsd: spend > 0 ? round4(scores.primary.value / spend) : null },
      speed: null,
      runCostUsd: round4(spend),
      metrics: scores.runLevel,
      evidence,
    },
  ];
}

function buildHeader(
  summary: RunSummary,
  entries: readonly ReportTaskLayerEntry[],
  evidence: EvidenceRefs,
  fallbackTaskType: string,
): ReportHeader {
  // Headline: the highest-quality frontier config across the run's task types
  // (ties → cheapest). A frontier config, so the headline cost is one a
  // customer can actually achieve without losing quality to a dominated config.
  const frontierConfigs = entries.flatMap((entry) => entry.configs.filter((c) => c.onFrontier));
  const flagship = [...frontierConfigs].sort(
    (a, b) =>
      (b.qualityScore ?? -1) - (a.qualityScore ?? -1) ||
      (a.cpetUsd ?? Number.POSITIVE_INFINITY) - (b.cpetUsd ?? Number.POSITIVE_INFINITY),
  )[0];
  return {
    headline: {
      taskType: entries[0]?.taskType ?? fallbackTaskType,
      cpetUsd: flagship?.cpetUsd ?? null,
      configModel: flagship?.model ?? null,
      qualityScore: flagship?.qualityScore ?? null,
      evidence,
    },
    effectiveTasks: summary.money.effectiveTasks,
    wasteShare: summary.money.wasteShare === null ? null : round4(summary.money.wasteShare),
    frontierConfigs: frontierConfigs.map((c) => c.model),
    perTypeCpetRange: entries.map((entry) => {
      const cpets = entry.configs.map((c) => c.cpetUsd).filter((c): c is number => c !== null);
      return {
        taskType: entry.taskType,
        minCpetUsd: cpets.length > 0 ? round4(Math.min(...cpets)) : null,
        maxCpetUsd: cpets.length > 0 ? round4(Math.max(...cpets)) : null,
        configCount: entry.configs.length,
      };
    }),
  };
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new ReportError(
      `manifest field ${what} is missing or not a string — refusing to assemble a report from a malformed manifest`,
    );
  }
  return value;
}

function requireManifest(input: unknown): ReportManifest {
  if (input === null || typeof input !== "object") {
    throw new ReportError("manifest.json did not parse to an object");
  }
  const manifest = input as ReportManifest;
  if (manifest.format_version !== 1) {
    throw new ReportError(
      `manifest format_version ${String(manifest.format_version)} is not supported (expected 1)`,
    );
  }
  const snapshot = (manifest as { configSnapshot?: unknown }).configSnapshot;
  if (snapshot === null || typeof snapshot !== "object") {
    throw new ReportError("manifest field configSnapshot is missing — refusing to assemble");
  }
  const params = (snapshot as { params?: unknown }).params;
  if (
    params === null ||
    typeof params !== "object" ||
    typeof (params as { epochs?: unknown }).epochs !== "number"
  ) {
    throw new ReportError(
      "manifest configSnapshot.params.epochs is missing — refusing to assemble",
    );
  }
  requireString(manifest.runId, "runId");
  requireString(manifest.createdAt, "createdAt");
  requireString(manifest.configHash, "configHash");
  requireString((snapshot as { benchmarkId?: unknown }).benchmarkId, "configSnapshot.benchmarkId");
  return manifest;
}

/**
 * The report assembler (ADR-0008): consumes a run's manifest.json + summary.json
 * and emits the Report Payload — the single contract published-report consumers
 * depend on. No harness internals leak into the payload: only settled aggregates
 * and evidence URLs, all relative to the run directory.
 *
 * The payload covers exactly what the run covers: a task-layer run renders the
 * header KPI facts and its task layer; a model-layer run renders the model layer.
 * Sections are plural-shaped, so a run covering several configurations fills them
 * out without a schema change.
 */
export function assembleReportPayload(input: {
  readonly manifest: unknown;
  readonly summary: RunSummary;
  /** Model id → Price Tier (models/matrix.json); misses are refused loudly. */
  readonly tierOf: (modelId: string) => string | undefined;
  readonly generatedAt: string;
  readonly hasVerifications: boolean;
}): ReportPayload {
  const manifest = requireManifest(input.manifest);
  const { summary } = input;

  if (summary.runId !== manifest.runId) {
    throw new ReportError(
      `summary.runId ${summary.runId} does not match manifest.runId ${manifest.runId} — refusing to assemble a report across runs`,
    );
  }
  if (summary.configHash !== manifest.configHash) {
    throw new ReportError(
      `summary.configHash does not match manifest.configHash for run ${manifest.runId} — the summary and manifest disagree, refusing to assemble`,
    );
  }

  const snapshot = manifest.configSnapshot;
  const evidence = evidenceRefs(input.hasVerifications);
  const taskLayer =
    snapshot.layer === "task"
      ? Object.keys(summary.byTaskType)
          .sort()
          .map((taskType) => buildTaskLayerEntry(taskType, summary, evidence))
      : null;
  const modelLayer =
    snapshot.layer === "model"
      ? buildModelLayer(summary, snapshot.model, input.tierOf, evidence)
      : null;

  return {
    format_version: REPORT_FORMAT_VERSION,
    runId: manifest.runId,
    date: manifest.createdAt.slice(0, 10),
    gitSha: snapshot.gitSha,
    configHash: manifest.configHash,
    benchmarkId: snapshot.benchmarkId,
    layer: snapshot.layer,
    epochs: snapshot.params.epochs,
    temperature: snapshot.temperature,
    generatedAt: input.generatedAt,
    evidence,
    header:
      taskLayer === null ? null : buildHeader(summary, taskLayer, evidence, snapshot.benchmarkId),
    modelLayer,
    taskLayer:
      snapshot.layer === "task"
        ? Object.keys(summary.byTaskType)
            .sort()
            .map((taskType) => buildTaskLayerEntry(taskType, summary, evidence))
        : null,
  };
}
