import { loadModelInstanceFile, type GpqaInstance } from "../../../core/datasets";
import { registerBenchmark } from "../../../core/registry";
import { tallyMcq, tallyMetrics } from "../mcq/score";
import { GPQA_DIAMOND_DATASET } from "../paths";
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
 * GPQA-Diamond, the model layer's reasoning benchmark (Token Economics):
 * 4-way multiple choice over the 198 hard "Google-proof" questions.
 *
 * Ported from OpenRouterTeam/benchmark-harness `src/benchmarks/gpqa.ts`
 * (Apache-2.0): the same prompt template, the same `Answer: $LETTER` closer,
 * the same reference meta (`temperature: 0.5`, `defaultEpochs: 10`). The option
 * order is the freeze's: `seededPermutation(4, instanceIndex)` is applied once
 * in `scripts/fetch-datasets.ts`, so a re-slice of the dataset (`--start`,
 * `--limit`) never re-letters an instance. Not ported: the LLM-judged
 * "integrity" rubric — v1 is deterministic only.
 */

/** The reference's simple-evals system message, verbatim. */
export const GPQA_SYSTEM_PROMPT = "You are a helpful assistant.";

/** The reference's MCQ template, verbatim (`{prompt}` is the question). */
export const GPQA_PROMPT_TEMPLATE = `Answer the following multiple choice question. The last line of your response should be of the following format: 'Answer: $LETTER' (without quotes) where LETTER is one of ABCD.

{prompt}

A) {option_a}
B) {option_b}
C) {option_c}
D) {option_d}`;

export const GPQA_ANSWER_FORMAT = "Answer: $LETTER";

/** Lands in ConfigSnapshot.taskConfiguration, so a prompt change moves the configHash. */
export interface GpqaTaskConfiguration {
  readonly promptTemplate: string;
  readonly systemPrompt: string;
  readonly answerFormat: string;
  /** Options are shuffled once at freeze time, not per run. */
  readonly optionOrder: "frozen-seeded-shuffle";
  readonly dataset: string;
}

const fill = (template: string, token: string, value: string): string =>
  template.replace(token, () => value);

/** Deterministic prompt for one instance: same source row, same prompt. */
export function renderGpqaPrompt(instance: GpqaInstance): string {
  const options = instance.input.options;
  if (options.length !== 4) {
    throw new TypeError(
      `gpqa instance ${instance.id} carries ${options.length} options, expected 4`,
    );
  }
  let prompt = GPQA_PROMPT_TEMPLATE;
  for (const [token, value] of [
    ["{prompt}", instance.input.question],
    ["{option_a}", options[0]!],
    ["{option_b}", options[1]!],
    ["{option_c}", options[2]!],
    ["{option_d}", options[3]!],
  ] as const) {
    prompt = fill(prompt, token, value);
  }
  return prompt;
}

export interface GpqaBenchmarkOptions {
  /** Fixture instances for tests; production loads the frozen/cached file. */
  readonly instances?: readonly GpqaInstance[];
  readonly datasetPath?: string;
}

export function createGpqaDiamondBenchmark(
  options: GpqaBenchmarkOptions = {},
): Benchmark & { readonly taskConfiguration: GpqaTaskConfiguration } {
  const datasetPath = options.datasetPath ?? GPQA_DIAMOND_DATASET;
  let byId: Map<string, GpqaInstance> | null = null;

  const taskConfiguration: GpqaTaskConfiguration = {
    promptTemplate: GPQA_PROMPT_TEMPLATE,
    systemPrompt: GPQA_SYSTEM_PROMPT,
    answerFormat: GPQA_ANSWER_FORMAT,
    optionOrder: "frozen-seeded-shuffle",
    dataset: datasetPath,
  };

  return {
    meta: {
      id: "gpqa_diamond",
      layer: "model",
      // Reference values (OpenRouter GPQA_META): 10 epochs at temperature 0.5.
      defaultEpochs: 10,
      temperature: 0.5,
    },
    taskConfiguration,
    loadInstances: async (): Promise<readonly BenchmarkInstance[]> => {
      const instances =
        options.instances ?? (loadModelInstanceFile(datasetPath) as readonly GpqaInstance[]);
      byId = new Map(instances.map((instance) => [instance.id, instance]));
      return instances;
    },
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const gpqa = instance as GpqaInstance;
      // One single-shot call — the degenerate Task Configuration (GLOSSARY).
      const result = await ctx.resolver.generate({
        runId: ctx.runId,
        benchmarkId: "gpqa_diamond",
        instanceId: instance.id,
        epoch: ctx.epoch,
        model: ctx.model,
        temperature: ctx.temperature,
        messages: [
          { role: "system", content: GPQA_SYSTEM_PROMPT },
          { role: "user", content: renderGpqaPrompt(gpqa) },
        ],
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
    // Run-level only (no verifyOutcome): accuracy is a model-layer rate, not a
    // task-layer Quality Gate (GLOSSARY, settled on #20).
    runLevelScores: (rows: readonly ScoredRow[]): readonly RunLevelScore[] => [
      {
        name: "gpqa_diamond",
        metrics: tallyMetrics(tallyMcq(rows, (id) => byId?.get(id)?.target.answer)),
      },
    ],
    primaryScore: (rows: readonly ScoredRow[]): PrimaryScore => ({
      value: tallyMetrics(tallyMcq(rows, (id) => byId?.get(id)?.target.answer)).accuracy!.value,
      weight: 1,
    }),
  };
}

/** Registers GPQA-Diamond in the name-keyed registry. */
export function registerGpqaDiamondBenchmark(options: GpqaBenchmarkOptions = {}): void {
  registerBenchmark(createGpqaDiamondBenchmark(options));
}
