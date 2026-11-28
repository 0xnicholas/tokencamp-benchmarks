import type { BenchmarkLayer, RunLevelScore, RunParams } from "../types";
import { SUMMARY_FORMAT_VERSION, type RunSummary, type SummaryGroup } from "../summary";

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
 * of the same task type has quality ≥ its quality at CPET ≤ its CPET, with at
 * least one strict — so an exact duplicate point is non-dominated (both stay),
 * and a config is dropped only for a genuine improvement. Sweep
 * quality-descending (ties → cheaper first), keeping configs whose CPET
 * undercuts everything of higher quality. Configs with no CPET (nothing
 * effective) cannot sit on a cost frontier.
 */
function paretoFrontier(
  configs: readonly { model: string; qualityScore: number | null; cpetUsd: number | null }[],
): Set<string> {
  const ranked = configs
    .filter((c) => c.cpetUsd !== null && c.qualityScore !== null)
    .sort((a, b) => b.qualityScore! - a.qualityScore! || a.cpetUsd! - b.cpetUsd!);
  const frontier = new Set<string>();
  let bestCpet = Number.POSITIVE_INFINITY;
  let bestQuality = Number.NEGATIVE_INFINITY;
  for (const c of ranked) {
    const cpet = c.cpetUsd!;
    const quality = c.qualityScore!;
    // Strictly cheaper than everything of higher quality, or an exact tie with
    // the point that set the bar (equal quality at equal CPET: neither dominates).
    if (cpet < bestCpet || (cpet === bestCpet && quality === bestQuality)) {
      frontier.add(c.model);
      bestCpet = cpet;
      bestQuality = quality;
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
    // wasteShare does not count unverified spend on either side: the
    // gate-passing share must net it out too, or the three buckets would not
    // add up to the run's total (the unverified line below discloses it).
    const unverifiedShare =
      money.totalSpendUsd > 0 ? money.unverifiedSpendUsd / money.totalSpendUsd : 0;
    const gateShare = Math.max(0, 1 - money.wasteShare - unverifiedShare);
    lines.push(
      `Spend split: ${(gateShare * 100).toFixed(1)}% on gate-passing attempts · ${(money.wasteShare * 100).toFixed(1)}% on failed attempts and retries.`,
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
    worst[1].money.cpetUsd! >= 2 * Math.min(...rest.map(([, rg]) => rg.money.cpetUsd!))
  ) {
    // Excluding the tier keeps everything else — untiered rows included — so
    // the post-exclusion CPET comes from the run's aggregates minus the
    // excluded tier, not from a tier sum that can omit untiered spend/tasks.
    const remainingSpend = group.money.totalSpendUsd - worst[1].money.totalSpendUsd;
    const remainingEffective = group.money.effectiveTasks - worst[1].money.effectiveTasks;
    if (remainingEffective > 0 && remainingSpend > 0) {
      const restCpet = remainingSpend / remainingEffective;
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
      // Domination is quality ≥ and CPET ≤ with one strict: say which axis is
      // actually better — "higher quality (0.900 vs 0.900)" would be false.
      const qualityClause =
        dominator.qualityScore! === dominated.qualityScore!
          ? `equal quality (${dominator.qualityScore!.toFixed(3)})`
          : `higher quality (${dominator.qualityScore!.toFixed(3)} vs ${dominated.qualityScore!.toFixed(3)})`;
      const cpetClause =
        dominator.cpetUsd! === dominated.cpetUsd!
          ? `equal CPET (${money2(dominator.cpetUsd!)})`
          : `lower CPET (${money2(dominator.cpetUsd!)} vs ${money2(dominated.cpetUsd!)})`;
      suggestions.push(
        `${dominator.model} dominates ${dominated.model} — ${qualityClause} at ${cpetClause}; dropping the dominated config costs no quality.`,
      );
    }
  }
  return suggestions;
}

function requireMoney(value: unknown, what: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ReportError(
      `${what} is not a money aggregate — refusing to assemble from a malformed summary`,
    );
  }
  const money = value as Record<string, unknown>;
  for (const field of [
    "attempts",
    "effectiveTasks",
    "totalSpendUsd",
    "unverifiedSpendUsd",
  ] as const) {
    if (typeof money[field] !== "number") {
      throw new ReportError(`${what}.${field} is missing or not a number — refusing to assemble`);
    }
  }
  if (money.wasteShare !== null && typeof money.wasteShare !== "number") {
    throw new ReportError(`${what}.wasteShare is neither a number nor null — refusing to assemble`);
  }
  if (
    money.settleCoverage === null ||
    typeof money.settleCoverage !== "object" ||
    Array.isArray(money.settleCoverage)
  ) {
    throw new ReportError(`${what}.settleCoverage is missing — refusing to assemble`);
  }
}

function requireGroup(value: unknown, what: string): SummaryGroup {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ReportError(
      `${what} is not a summary group — refusing to assemble from a malformed summary`,
    );
  }
  const group = value as SummaryGroup;
  if (group.money === null || typeof group.money !== "object" || Array.isArray(group.money)) {
    throw new ReportError(
      `${what}.money is missing — refusing to assemble from a malformed summary`,
    );
  }
  requireMoney(group.money, `${what}.money`);
  if (
    group.quality !== null &&
    (typeof group.quality !== "object" || Array.isArray(group.quality))
  ) {
    throw new ReportError(`${what}.quality is neither an object nor null — refusing to assemble`);
  }
  return group;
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
      const group = requireGroup(groupValue, `summary.configs["${key}"]`);
      return {
        model,
        qualityScore: group.quality?.meanQualityScore ?? null,
        taskSuccessRate: group.quality?.taskSuccessRate ?? null,
        reliability: group.quality?.reliability ?? null,
        cpetUsd: group.money.cpetUsd === null ? null : round4(group.money.cpetUsd),
        totalSpendUsd: round4(group.money.totalSpendUsd),
        effectiveTasks: group.money.effectiveTasks,
        attempts: group.money.attempts,
        wasteShare: group.money.wasteShare === null ? null : round4(group.money.wasteShare),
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
  const typeGroup = requireGroup(summary.byTaskType[taskType], `summary.byTaskType["${taskType}"]`);
  const typeGroups = Object.entries(summary.byTaskType);
  const tierGroups =
    typeGroups.length === 1
      ? TIER_ORDER.filter((tier) => summary.byDifficultyTier[tier] !== undefined).map(
          (tier) =>
            [
              tier,
              requireGroup(summary.byDifficultyTier[tier], `summary.byDifficultyTier["${tier}"]`),
            ] as const,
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
  if (
    typeof scores.primary.value !== "number" ||
    typeof scores.primary.weight !== "number" ||
    !Array.isArray(scores.runLevel)
  ) {
    throw new ReportError(
      `model-layer run's scores block is not a primary score + run-level metrics — refusing to publish a malformed score`,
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
  const frontierEntries = entries.flatMap((entry) =>
    entry.configs
      .filter((config) => config.onFrontier)
      .map((config) => ({ taskType: entry.taskType, config })),
  );
  const flagship = [...frontierEntries].sort(
    (a, b) =>
      (b.config.qualityScore ?? -1) - (a.config.qualityScore ?? -1) ||
      (a.config.cpetUsd ?? Number.POSITIVE_INFINITY) -
        (b.config.cpetUsd ?? Number.POSITIVE_INFINITY),
  )[0];
  return {
    headline: {
      // The flagship's own type: reading entries[0] would name a different
      // task type whenever the run covers several and the flagship is not
      // alphabetically first.
      taskType: flagship?.taskType ?? entries[0]?.taskType ?? fallbackTaskType,
      cpetUsd: flagship?.config.cpetUsd ?? null,
      configModel: flagship?.config.model ?? null,
      qualityScore: flagship?.config.qualityScore ?? null,
      evidence,
    },
    effectiveTasks: summary.money.effectiveTasks,
    wasteShare: summary.money.wasteShare === null ? null : round4(summary.money.wasteShare),
    frontierConfigs: frontierEntries.map(({ config }) => config.model),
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
      `${what} is missing or not a string — refusing to assemble from a malformed artifact`,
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
  requireString(manifest.runId, "manifest runId");
  requireString(manifest.createdAt, "manifest createdAt");
  requireString(manifest.configHash, "manifest configHash");
  requireString(
    (snapshot as { benchmarkId?: unknown }).benchmarkId,
    "manifest configSnapshot.benchmarkId",
  );
  requireString((snapshot as { model?: unknown }).model, "manifest configSnapshot.model");
  const layer = (snapshot as { layer?: unknown }).layer;
  if (layer !== "task" && layer !== "model") {
    throw new ReportError(
      `manifest configSnapshot.layer ${String(layer)} is neither "task" nor "model" — refusing to assemble a layer-less report`,
    );
  }
  if (typeof (snapshot as { temperature?: unknown }).temperature !== "number") {
    throw new ReportError(
      "manifest configSnapshot.temperature is missing — refusing to assemble from a malformed manifest",
    );
  }
  const gitSha = (snapshot as { gitSha?: unknown }).gitSha;
  if (gitSha !== null && typeof gitSha !== "string") {
    throw new ReportError(
      "manifest configSnapshot.gitSha is neither a string nor null — refusing to assemble",
    );
  }
  return manifest;
}

/**
 * The assembler consumes summary.json as a versioned contract, not loose JSON:
 * an unsupported shape must refuse rather than publish a payload derived from
 * fields it does not understand (the manifest has been version-gated all
 * along; the summary deserves the same).
 */
function requireSummary(input: unknown): RunSummary {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ReportError("summary.json did not parse to an object");
  }
  const summary = input as RunSummary;
  if (summary.format_version !== SUMMARY_FORMAT_VERSION) {
    throw new ReportError(
      `summary format_version ${String(summary.format_version)} is not supported (expected ${SUMMARY_FORMAT_VERSION}) — refusing to assemble from a summary shape the assembler was not built for`,
    );
  }
  requireString(summary.runId, "summary.runId");
  requireString(summary.configHash, "summary.configHash");
  for (const key of ["configs", "byTaskType", "byDifficultyTier"] as const) {
    const value = summary[key] as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new ReportError(
        `summary.${key} is not an object — refusing to assemble from a malformed summary`,
      );
    }
  }
  requireMoney(summary.money, "summary.money");
  if (
    summary.quality !== null &&
    (typeof summary.quality !== "object" || Array.isArray(summary.quality))
  ) {
    throw new ReportError("summary.quality is neither an object nor null — refusing to assemble");
  }
  if (
    summary.scores !== null &&
    (typeof summary.scores !== "object" || Array.isArray(summary.scores))
  ) {
    throw new ReportError("summary.scores is neither an object nor null — refusing to assemble");
  }
  return summary;
}

/** One task-layer entry per task type, in a stable (sorted) order. */
function buildTaskLayers(summary: RunSummary, evidence: EvidenceRefs): ReportTaskLayerEntry[] {
  return Object.keys(summary.byTaskType)
    .sort()
    .map((taskType) => buildTaskLayerEntry(taskType, summary, evidence));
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
  readonly summary: unknown;
  /** Model id → Price Tier (models/matrix.json); misses are refused loudly. */
  readonly tierOf: (modelId: string) => string | undefined;
  readonly generatedAt: string;
  readonly hasVerifications: boolean;
}): ReportPayload {
  const manifest = requireManifest(input.manifest);
  const summary = requireSummary(input.summary);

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
  // One layer, built once: header and task layer read the same entries.
  const taskLayer = snapshot.layer === "task" ? buildTaskLayers(summary, evidence) : null;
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
    taskLayer,
  };
}
