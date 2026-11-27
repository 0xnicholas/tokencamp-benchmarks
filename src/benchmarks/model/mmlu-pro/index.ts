import {
  loadMmluProFewShot,
  loadModelInstanceFile,
  type MmluProFewShot,
  type MmluProInstance,
} from "../../../core/datasets";
import { registerBenchmark } from "../../../core/registry";
import { extractMmluProAnswer } from "../mcq/extract-mmlu-pro";
import { tallyMcq, tallyMetrics } from "../mcq/score";
import { MMLU_PRO_DATASET, MMLU_PRO_FEW_SHOT } from "../paths";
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
 * MMLU-Pro, the model layer's knowledge-Q&A benchmark (Token Economics):
 * 10-way multiple choice over 12,032 questions in 14 categories, with a 5-shot
 * chain-of-thought prompt per category.
 *
 * Ported from OpenRouterTeam/benchmark-harness `src/benchmarks/mmlu-pro.ts`,
 * `mmlu-pro-prompt.ts`, `mmlu-pro-dataset.ts` and `scorers/mcq/mmlu-pro-*`
 * (Apache-2.0): the same preamble (`The answer is (X)`), the same per-category
 * CoT examples drawn from the validation split (first 5 rows per category), the
 * same `N/A`-filtered options, `temperature: 0`, `defaultEpochs: 1`. The
 * run-level scores mirror `mmluProRunLevelScores`: an overall accuracy plus one
 * per category.
 */

const MMLU_PRO_LETTERS = "ABCDEFGHIJ";
const LETTERS_PER_CATEGORY = 5;

/** The reference's preamble, verbatim: prefix + category + suffix. */
export const MMLU_PRO_PREAMBLE_PREFIX =
  "The following are multiple choice questions (with answers) about ";
export const MMLU_PRO_PREAMBLE_SUFFIX =
  '. Think step by step and then output the answer in the format of "The answer is (X)" at the end.\n\n';
export const MMLU_PRO_ANSWER_FORMAT = "The answer is (X)";
export const MMLU_PRO_COT_FALLBACK = "Let's think step by step.";

/** Lands in ConfigSnapshot.taskConfiguration, so a prompt change moves the configHash. */
export interface MmluProTaskConfiguration {
  readonly promptTemplate: string;
  readonly answerFormat: string;
  readonly fewShot: "validation-5-per-category";
  readonly fewShotPath: string;
  readonly dataset: string;
}

/** One CoT example as the prompt renders it (`A: ` prefix stripped, options lettered). */
export function formatMmluProExample(
  question: string,
  options: readonly string[],
  cotContent: string,
): string {
  let normalizedCotContent = cotContent;
  if (cotContent === "") {
    normalizedCotContent = MMLU_PRO_COT_FALLBACK;
  } else if (cotContent.startsWith("A: ")) {
    normalizedCotContent = cotContent.slice(3);
  }
  const formattedOptions = options
    .filter((option) => option !== "N/A")
    .map((option, index) => `${MMLU_PRO_LETTERS[index]}. ${option}\n`)
    .join("");
  return `Question: ${question}\nOptions: ${formattedOptions}Answer: ${normalizedCotContent}\n\n`;
}

/**
 * The 5-shot CoT prompt for one instance. Few-shot examples are only used when
 * the instance's category has them; a category without examples still asks for
 * the same output format (the reference's `buildMmluProPrompt` semantics).
 */
export function renderMmluProPrompt(instance: MmluProInstance, fewShot: MmluProFewShot): string {
  const { question, options, category } = instance.input;
  const examples = (fewShot[category] ?? []).slice(0, LETTERS_PER_CATEGORY);
  const preamble = `${MMLU_PRO_PREAMBLE_PREFIX}${category}${MMLU_PRO_PREAMBLE_SUFFIX}`;
  const rendered = examples
    .map((example) => formatMmluProExample(example.question, example.options, example.cot_content))
    .join("");
  return `${preamble}${rendered}${formatMmluProExample(question, options, "")}`;
}

export interface MmluProBenchmarkOptions {
  /** Fixture instances for tests; production loads the frozen file. */
  readonly instances?: readonly MmluProInstance[];
  /** Fixture few-shot examples for tests; production loads the frozen asset. */
  readonly fewShot?: MmluProFewShot;
  readonly datasetPath?: string;
  readonly fewShotPath?: string;
}

export function createMmluProBenchmark(
  options: MmluProBenchmarkOptions = {},
): Benchmark & { readonly taskConfiguration: MmluProTaskConfiguration } {
  const datasetPath = options.datasetPath ?? MMLU_PRO_DATASET;
  const fewShotPath = options.fewShotPath ?? MMLU_PRO_FEW_SHOT;
  let byId: Map<string, MmluProInstance> | null = null;
  let fewShot: MmluProFewShot = options.fewShot ?? {};

  const taskConfiguration: MmluProTaskConfiguration = {
    promptTemplate: `${MMLU_PRO_PREAMBLE_PREFIX}{category}${MMLU_PRO_PREAMBLE_SUFFIX}`,
    answerFormat: MMLU_PRO_ANSWER_FORMAT,
    fewShot: "validation-5-per-category",
    fewShotPath,
    dataset: datasetPath,
  };

  const targetOf = (id: string): string | undefined => byId?.get(id)?.target.answer;
  // MMLU-Pro's reference extractor tolerates long CoT and falls back to the
  // last standalone letter, so it scores its own completions (see extract-mmlu-pro.ts).
  const overall = (rows: readonly ScoredRow[]) => tallyMcq(rows, targetOf, extractMmluProAnswer);

  return {
    meta: {
      id: "mmlu_pro",
      layer: "model",
      // Reference values (OpenRouter MMLU_PRO_META): one epoch, greedy.
      defaultEpochs: 1,
      temperature: 0,
    },
    taskConfiguration,
    loadInstances: async (): Promise<readonly BenchmarkInstance[]> => {
      const instances =
        options.instances ?? (loadModelInstanceFile(datasetPath) as readonly MmluProInstance[]);
      fewShot = options.fewShot ?? loadMmluProFewShot(fewShotPath);
      byId = new Map(instances.map((instance) => [instance.id, instance]));
      return instances;
    },
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const mmlu = instance as MmluProInstance;
      // Single-shot, no system message — the reference's solver is a bare generate().
      const result = await ctx.resolver.generate({
        runId: ctx.runId,
        benchmarkId: "mmlu_pro",
        instanceId: instance.id,
        epoch: ctx.epoch,
        model: ctx.model,
        temperature: ctx.temperature,
        messages: [{ role: "user", content: renderMmluProPrompt(mmlu, fewShot) }],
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
    // Overall accuracy plus one score per category, mirroring the reference's
    // `mmluProRunLevelScores`. Categories are sorted so a summary is stable.
    runLevelScores: (rows: readonly ScoredRow[]): readonly RunLevelScore[] => {
      const categories = new Map<string, ScoredRow[]>();
      for (const row of rows) {
        const category = byId?.get(row.instanceId)?.input.category;
        if (category === undefined) continue;
        const bucket = categories.get(category);
        if (bucket === undefined) categories.set(category, [row]);
        else bucket.push(row);
      }
      return [
        { name: "mmlu_pro", metrics: tallyMetrics(overall(rows)) },
        ...[...categories.keys()].sort().map((category) => ({
          name: `mmlu_pro_${category}`,
          metrics: tallyMetrics(
            tallyMcq(categories.get(category)!, targetOf, extractMmluProAnswer),
          ),
        })),
      ];
    },
    primaryScore: (rows: readonly ScoredRow[]): PrimaryScore => ({
      value: tallyMetrics(overall(rows)).accuracy!.value,
      weight: 1,
    }),
  };
}

/** Registers MMLU-Pro in the name-keyed registry. */
export function registerMmluProBenchmark(options: MmluProBenchmarkOptions = {}): void {
  registerBenchmark(createMmluProBenchmark(options));
}
