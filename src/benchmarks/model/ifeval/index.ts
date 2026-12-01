import { loadModelInstanceFile, type IfEvalInstance } from "../../../core/datasets";
import { registerBenchmark } from "../../../core/registry";
import { IFEVAL_DATASET } from "../paths";
import { checkLoose, checkStrict, type IfEvalCheckInput, type ResponseCheck } from "./check";
import { ifevalRunLevelScores, type ScoredCheck } from "./metrics";
import type {
  Benchmark,
  BenchmarkInstance,
  InstanceContext,
  InstanceOutcome,
  PrimaryScore,
  RunLevelScore,
  ScoredRow,
} from "../../../core/types";

/**
 * IFEval, the model layer's instruction-following benchmark (Token Economics):
 * 541 prompts whose responses are graded by 25 constraint checkers — keywords,
 * length, format, punctuation, casing, language and combination instructions —
 * under the canonical strict reading and the loose upper bound.
 *
 * Ported from `google-research/google-research`
 * `instruction_following_eval/` @ e6890f85757dd84e27ca6df2dd30651dafad28e0
 * (Apache-2.0): the 25 registered checkers of `instructions.py`, the
 * strict/loose composition of `evaluation_lib.py`, and the four metrics of
 * `print_report` (prompt-strict, instruction-strict, prompt-loose,
 * instruction-loose — prompt-strict is the `primaryScore`). There is **no
 * reference implementation in OpenRouterTeam/benchmark-harness** — its
 * `ifstruct/` is a different benchmark — so this is a direct port of
 * google-research's Python, differential-tested against it (the canonical
 * suite's own cases, plus frozen per-instruction verdicts for 1,080 synthetic
 * responses over 90 sampled instances, reproduced exactly).
 *
 * The canonical evaluation sends the bare prompt (it scores pre-existing
 * responses; lm-eval-harness and every port since do the same), greedy:
 * `defaultEpochs: 1` at `temperature: 0`. No LLM judge — v1 is deterministic
 * only. The canonical detector (`langdetect`) is nondeterministic when
 * unseeded; this port pins a seed, so a run's scores are reproducible
 * (disclosed in ADR-0005's #30 amendment).
 */

export const IFEVAL_BENCHMARK_ID = "ifeval";

/** The canonical prompt is the frozen prompt, verbatim — no wrapper. */
export const IFEVAL_PROMPT_TEMPLATE = "{prompt}";

/** The vendored detector's fixed seed (the canonical factory leaves it unseeded). */
export const IFEVAL_DETECTOR_SEED = 0;

/** Lands in ConfigSnapshot.taskConfiguration, so a prompt or scoring change moves the configHash. */
export interface IfEvalTaskConfiguration {
  readonly promptTemplate: string;
  readonly dataset: string;
  readonly scoring: {
    /** The ported reference, at the pinned commit. */
    readonly instructionSource: string;
    readonly detectorSeed: number;
    /** The canonical loose check's eight response variants. */
    readonly looseVariants: 8;
  };
}

/** Deterministic prompt for one instance: the frozen prompt, verbatim. */
export function renderIfEvalPrompt(instance: IfEvalInstance): string {
  return IFEVAL_PROMPT_TEMPLATE.replace("{prompt}", () => instance.input.prompt);
}

/** One row's strict + loose verdicts; null output fails everything (the failure policy). */
export interface IfEvalRowCheck {
  readonly strict: ResponseCheck;
  readonly loose: ResponseCheck;
}

/** Scores one response against one frozen instance. */
export function scoreIfEvalRow(instance: IfEvalInstance, content: string | null): IfEvalRowCheck {
  const input: IfEvalCheckInput = {
    instruction_id_list: instance.target
      .instruction_id_list as IfEvalCheckInput["instruction_id_list"],
    kwargs: instance.target.kwargs as IfEvalCheckInput["kwargs"],
    prompt: instance.input.prompt,
  };
  return { strict: checkStrict(input, content), loose: checkLoose(input, content) };
}

export interface IfEvalBenchmarkOptions {
  /** Fixture instances for tests; production loads the frozen file. */
  readonly instances?: readonly IfEvalInstance[];
  readonly datasetPath?: string;
}

export function createIfEvalBenchmark(
  options: IfEvalBenchmarkOptions = {},
): Benchmark & { readonly taskConfiguration: IfEvalTaskConfiguration } {
  const datasetPath = options.datasetPath ?? IFEVAL_DATASET;
  const loadInstances = (): readonly IfEvalInstance[] =>
    options.instances ?? (loadModelInstanceFile(datasetPath) as readonly IfEvalInstance[]);
  let byId: Map<string, IfEvalInstance> | null = null;

  // Verdicts by attempt (instance, epoch, content): the checks are pure
  // functions of the frozen row + the response's bytes, so the runner's pass
  // and the artifact rescore of a resumed run share this cache safely.
  const checks = new Map<string, IfEvalRowCheck>();

  const checkFor = (row: ScoredRow): IfEvalRowCheck => {
    const key = `${row.instanceId}\u0000${row.epoch}\u0000${row.content ?? ""}`;
    const memo = checks.get(key);
    if (memo !== undefined) return memo;
    const instance = byId?.get(row.instanceId);
    // Unknown instance: every instruction un-followed — the canonical scorer
    // never skips a prompt, and an unknown id means the row predates the
    // frozen file (ADR-0005's failure policy applied to the model layer).
    const verdict = instance === undefined ? UNFOLLOWED : scoreIfEvalRow(instance, row.content);
    checks.set(key, verdict);
    return verdict;
  };

  const scoredChecks = (rows: readonly ScoredRow[]): readonly ScoredCheck[] =>
    rows.map((row) => {
      const verdict = checkFor(row);
      return { instanceId: row.instanceId, strict: verdict.strict, loose: verdict.loose };
    });

  const taskConfiguration: IfEvalTaskConfiguration = {
    promptTemplate: IFEVAL_PROMPT_TEMPLATE,
    dataset: datasetPath,
    scoring: {
      instructionSource: `google-research/google-research@e6890f85757dd84e27ca6df2dd30651dafad28e0`,
      detectorSeed: IFEVAL_DETECTOR_SEED,
      looseVariants: 8,
    },
  };

  return {
    meta: {
      id: IFEVAL_BENCHMARK_ID,
      layer: "model",
      // The canonical eval is greedy: one epoch at temperature 0.
      defaultEpochs: 1,
      temperature: 0,
    },
    taskConfiguration,
    loadInstances: async (): Promise<readonly BenchmarkInstance[]> => {
      const instances = loadInstances();
      byId = new Map(instances.map((instance) => [instance.id, instance]));
      return instances;
    },
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const ifeval = instance as IfEvalInstance;
      // One single-shot call — the degenerate Task Configuration (GLOSSARY).
      const result = await ctx.resolver.generate({
        runId: ctx.runId,
        benchmarkId: IFEVAL_BENCHMARK_ID,
        instanceId: instance.id,
        epoch: ctx.epoch,
        model: ctx.model,
        temperature: ctx.temperature,
        messages: [{ role: "user", content: renderIfEvalPrompt(ifeval) }],
        signal: ctx.signal,
      });
      return {
        status: "ok",
        content: result.content,
        usage: result.usage,
        latencyMs: result.latencyMs,
        providerResponseId: result.providerResponseId,
      };
    },
    // Run-level only (no verifyOutcome): instruction following is a model-layer
    // rate, not a task-layer Quality Gate (GLOSSARY, settled on #20). Pure
    // checks, so the sync pair serves (HumanEval's async seam is for execution).
    runLevelScores: (rows: readonly ScoredRow[]): readonly RunLevelScore[] =>
      ifevalRunLevelScores(scoredChecks(rows)),
    primaryScore: (rows: readonly ScoredRow[]): PrimaryScore => {
      const [scores] = ifevalRunLevelScores(scoredChecks(rows));
      return { value: scores!.metrics.prompt_strict!.value ?? 0, weight: 1 };
    },
  };
}

/**
 * The verdict for a row that cannot be scored (unknown instance): every
 * instruction un-followed, contributing zero instructions to the aggregate.
 */
const UNFOLLOWED: IfEvalRowCheck = {
  strict: { followedAllInstructions: false, followInstructionList: [] },
  loose: { followedAllInstructions: false, followInstructionList: [] },
};

/** Registers IFEval in the name-keyed registry (CLI entry point). */
export function registerIfEvalBenchmark(options: IfEvalBenchmarkOptions = {}): void {
  registerBenchmark(createIfEvalBenchmark(options));
}
