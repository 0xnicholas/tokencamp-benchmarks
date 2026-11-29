import { assertRunId, buildRunId } from "../run-id";

/**
 * The CI run plan (`ci/plan.json`, ADR-0008 CI amendment): which benchmark
 * runs a dispatch performs, and with which pinned arguments.
 *
 * The harness CLI runs one configuration per process, so a plan is a list of
 * entries each crossed with a set of models; expansion turns that into the
 * matrix of independent jobs the workflow runs. Keeping the plan out of the
 * workflow YAML means the run set is reviewed like code (a diff), and the
 * expander — not YAML — is what validates it against the registry and the
 * pinned model matrix.
 *
 * This module is pure: the caller supplies the registry facts (benchmark ids,
 * default epochs, matrix model ids), so plan validation is testable without
 * registering benchmarks or touching datasets.
 */

export const RUN_PLAN_FORMAT_VERSION = 1;

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanError";
  }
}

/** The plan's own vocabulary; unknown keys are refused so a typo cannot be ignored. */
const PLAN_KEYS = new Set(["format_version", "note", "runs"]);
const ENTRY_KEYS = new Set([
  "id",
  "note",
  "benchmark",
  "models",
  "excludeModels",
  "epochs",
  "limit",
  "concurrency",
  "maxSpendUsd",
  "requiresDocker",
  "fetchModelDatasets",
]);

const ENTRY_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** One benchmark run configuration, expanded across `models`. */
export interface RunPlanEntry {
  /** Stable, human-facing name for the entry (refusals and logs use it). */
  readonly id: string;
  readonly benchmark: string;
  readonly models: readonly string[];
  readonly epochs: number;
  readonly limit: number | null;
  readonly concurrency: number;
  readonly maxSpendUsd: number | null;
  /** The run's instances execute in Docker sandboxes (ADR-0007). */
  readonly requiresDocker: boolean;
  /** The benchmark's dataset is fetched, not vendored (#28) — the job fetches it first. */
  readonly fetchModelDatasets: boolean;
}

export interface RunPlan {
  readonly formatVersion: number;
  readonly entries: readonly RunPlanEntry[];
}

export interface PlanDeps {
  readonly benchmarkIds: readonly string[];
  readonly matrixModels: readonly string[];
  readonly defaultEpochsOf: (benchmarkId: string) => number;
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PlanError(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireKeys(record: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new PlanError(
        `${where} has unknown key "${key}" (allowed: ${[...allowed].join(", ")})`,
      );
    }
  }
}

function requirePositiveInt(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new PlanError(`${where} expects a positive integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

function requirePositiveNumber(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new PlanError(`${where} expects a positive number, got ${JSON.stringify(value)}`);
  }
  return value;
}

function requireBoolean(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") {
    throw new PlanError(`${where} expects true or false, got ${JSON.stringify(value)}`);
  }
  return value;
}

function requireModelList(
  value: unknown,
  where: string,
  matrixModels: readonly string[],
): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PlanError(`${where} expects a non-empty array of matrix model ids`);
  }
  for (const model of value) {
    if (typeof model !== "string" || !matrixModels.includes(model)) {
      throw new PlanError(
        `${where}: ${JSON.stringify(model)} is not in the pinned matrix — nothing outside it runs (ADR-0004)`,
      );
    }
  }
  return [...(value as string[])];
}

function parseEntry(input: unknown, where: string, deps: PlanDeps): RunPlanEntry {
  const record = asRecord(input, where);
  requireKeys(record, ENTRY_KEYS, where);

  const id = record["id"];
  if (typeof id !== "string" || !ENTRY_ID_PATTERN.test(id)) {
    throw new PlanError(`${where}.id expects [a-z0-9][a-z0-9-]*, got ${JSON.stringify(id)}`);
  }

  const note = record["note"];
  if (note !== undefined && typeof note !== "string") {
    throw new PlanError(`${where}.note must be a string when present`);
  }

  const benchmark = record["benchmark"];
  if (typeof benchmark !== "string" || !deps.benchmarkIds.includes(benchmark)) {
    throw new PlanError(
      `${where}.benchmark ${JSON.stringify(benchmark)} is not a registered benchmark (registered: ${deps.benchmarkIds.join(", ") || "none"})`,
    );
  }

  const modelsField = record["models"];
  let models: string[];
  if (modelsField === "matrix") {
    models = [...deps.matrixModels];
  } else if (Array.isArray(modelsField)) {
    models = requireModelList(modelsField, `${where}.models`, deps.matrixModels);
  } else {
    throw new PlanError(
      `${where}.models expects "matrix" or an array of matrix model ids, got ${JSON.stringify(modelsField)}`,
    );
  }

  const excludeModels = record["excludeModels"];
  if (excludeModels !== undefined) {
    if (modelsField !== "matrix") {
      throw new PlanError(
        `${where}.excludeModels only applies to "models": "matrix" — an explicit model list is already the exclusion`,
      );
    }
    const excluded = requireModelList(excludeModels, `${where}.excludeModels`, deps.matrixModels);
    models = models.filter((model) => !excluded.includes(model));
    if (models.length === 0) {
      throw new PlanError(`${where}: every matrix model is excluded — the entry would run nothing`);
    }
  }

  const epochsField = record["epochs"];
  const epochs =
    epochsField === undefined
      ? deps.defaultEpochsOf(benchmark)
      : requirePositiveInt(epochsField, `${where}.epochs`);

  const limitField = record["limit"];
  const limit =
    limitField === undefined || limitField === null
      ? null
      : requirePositiveInt(limitField, `${where}.limit`);

  const concurrencyField = record["concurrency"];
  const concurrency =
    concurrencyField === undefined
      ? 8
      : requirePositiveInt(concurrencyField, `${where}.concurrency`);

  const maxSpendField = record["maxSpendUsd"];
  const maxSpendUsd =
    maxSpendField === undefined || maxSpendField === null
      ? null
      : requirePositiveNumber(maxSpendField, `${where}.maxSpendUsd`);

  const requiresDockerField = record["requiresDocker"];
  const requiresDocker =
    requiresDockerField === undefined
      ? false
      : requireBoolean(requiresDockerField, `${where}.requiresDocker`);

  const fetchField = record["fetchModelDatasets"];
  const fetchModelDatasets =
    fetchField === undefined ? false : requireBoolean(fetchField, `${where}.fetchModelDatasets`);

  return {
    id,
    benchmark,
    models,
    epochs,
    limit,
    concurrency,
    maxSpendUsd,
    requiresDocker,
    fetchModelDatasets,
  };
}

/** Parses and validates a run plan against the registry and the pinned matrix. */
export function parseRunPlan(input: unknown, deps: PlanDeps): RunPlan {
  const record = asRecord(input, "run plan");
  requireKeys(record, PLAN_KEYS, "run plan");

  if (record["format_version"] !== RUN_PLAN_FORMAT_VERSION) {
    throw new PlanError(
      `run plan format_version ${JSON.stringify(record["format_version"])} is not supported (expected ${RUN_PLAN_FORMAT_VERSION})`,
    );
  }
  const note = record["note"];
  if (note !== undefined && typeof note !== "string") {
    throw new PlanError("run plan note must be a string when present");
  }
  const runs = record["runs"];
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new PlanError(
      "run plan needs a non-empty runs array — a dispatch with nothing to run is a mistake",
    );
  }

  const entries = runs.map((entry, index) => parseEntry(entry, `runs[${index}]`, deps));
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      throw new PlanError(
        `runs: duplicate entry id "${entry.id}" — entry ids name plan entries in logs`,
      );
    }
    seen.add(entry.id);
  }
  return { formatVersion: RUN_PLAN_FORMAT_VERSION, entries };
}

/** One matrix job: one benchmark × one model, with the harness argv it runs. */
export interface ExpandedRun {
  readonly planId: string;
  readonly runId: string;
  readonly benchmark: string;
  readonly model: string;
  readonly args: readonly string[];
  readonly requiresDocker: boolean;
  readonly fetchModelDatasets: boolean;
  readonly label: string;
}

export interface ExpandOptions {
  /**
   * The dispatch's identity: date + workflow run id. Part of every run id, so
   * a later dispatch appends new runs instead of rewriting published ones.
   */
  readonly runStamp: string;
  /** Where each job writes its artifact tree (the CLI's --artifact-dir). */
  readonly artifactDir?: string;
  /** Restrict the expansion (dispatch inputs). */
  readonly only?: { readonly benchmark?: string; readonly model?: string };
  /** Override every run's instance limit (smoke dispatches). */
  readonly limit?: number;
  /** Override every run's spend cap. */
  readonly maxSpendUsd?: number;
}

/**
 * The one charset a workflow step can pass through `${{ matrix.args }}`
 * unquoted. Model ids need `/`, run ids need `-` and `.`, paths need `/` and
 * `_`. Nothing that a shell would expand, split or interpret.
 */
const ARG_TOKEN_PATTERN = /^[A-Za-z0-9._:@/+=,-]+$/;

/**
 * Crosses every plan entry with its models: one job per configuration. Run ids
 * are readable and deterministic (`<stamp>-<benchmark>-<model>`), because they
 * become the published report's URL segment (ADR-0008).
 */
export function expandRunPlan(plan: RunPlan, options: ExpandOptions): readonly ExpandedRun[] {
  const artifactDir = options.artifactDir ?? "artifacts";
  const only = options.only ?? {};
  if (only.benchmark !== undefined && only.benchmark.length === 0) {
    throw new PlanError("--benchmark was empty — omit it to keep every benchmark");
  }
  if (only.model !== undefined && only.model.length === 0) {
    throw new PlanError("--model was empty — omit it to keep every model");
  }
  if (options.limit !== undefined) {
    requirePositiveInt(options.limit, "--limit");
  }
  if (options.maxSpendUsd !== undefined) {
    requirePositiveNumber(options.maxSpendUsd, "--max-spend-usd");
  }

  const runs: ExpandedRun[] = [];
  const seenRunIds = new Set<string>();
  for (const entry of plan.entries) {
    if (only.benchmark !== undefined && entry.benchmark !== only.benchmark) {
      continue;
    }
    for (const model of entry.models) {
      if (only.model !== undefined && model !== only.model) {
        continue;
      }
      const runId = assertRunId(buildRunId([options.runStamp, entry.benchmark, model]), "run id");
      if (seenRunIds.has(runId)) {
        throw new PlanError(
          `two plan entries expand to the same run id ${runId} — one dispatch cannot publish the same (benchmark, model) twice; split them across dispatches`,
        );
      }
      seenRunIds.add(runId);

      const epochs = entry.epochs;
      const limit = options.limit ?? entry.limit;
      const maxSpendUsd = options.maxSpendUsd ?? entry.maxSpendUsd;
      const args = [
        "--benchmark",
        entry.benchmark,
        "--model",
        model,
        "--run-id",
        runId,
        "--artifact-dir",
        artifactDir,
        "--epochs",
        String(epochs),
        "--concurrency",
        String(entry.concurrency),
        ...(limit === null ? [] : ["--limit", String(limit)]),
        ...(maxSpendUsd === null ? [] : ["--max-spend-usd", String(maxSpendUsd)]),
      ];
      for (const token of args) {
        if (!ARG_TOKEN_PATTERN.test(token)) {
          throw new PlanError(
            `run argument "${token}" contains a character a workflow cannot pass safely — refusing to build a command line`,
          );
        }
      }
      runs.push({
        planId: entry.id,
        runId,
        benchmark: entry.benchmark,
        model,
        args,
        requiresDocker: entry.requiresDocker,
        fetchModelDatasets: entry.fetchModelDatasets,
        label: `${entry.id} · ${model}`,
      });
    }
  }
  if (runs.length === 0) {
    const filter = [
      only.benchmark === undefined ? null : `benchmark=${only.benchmark}`,
      only.model === undefined ? null : `model=${only.model}`,
    ]
      .filter((part): part is string => part !== null)
      .join(", ");
    throw new PlanError(
      `the plan expanded to no runs${filter === "" ? "" : ` under ${filter}`} — check the dispatch filter against ci/plan.json`,
    );
  }
  return runs;
}
