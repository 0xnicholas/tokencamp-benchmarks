/**
 * The corpus Q&A task benchmark (ADR-0003/0005, ticket #25): DROP's frozen
 * stratified dev sample through the single-shot degenerate Task Configuration
 * — no tools, no loop, one `generate()` per attempt, the raw model text is the
 * attempt's output.
 *
 * The frozen dataset lives at `datasets/corpus_qa/drop-dev-stratified/instances.jsonl`
 * (300 Task Instances stratified by answer type, ADR-0003/#14). Each attempt
 * hands `{output, expected_outcome, verifier}` to the Evaluation Engine's
 * `drop_em_f1` verifier (ADR-0005) through `runVerifier` — the same seam every
 * task benchmark uses; the attempt row and the verification block are written
 * by the resolver/artifact path exactly as the model layer does (ADR-0002).
 * The verifier is pure and in-process (vendored canonical DROP EM/F1), so this
 * benchmark has no preflight, unlike the codegen benchmark's Docker images.
 *
 * ADR-0005 scores the raw output verbatim (whitespace-trimmed) against every
 * gold candidate — so this benchmark does no answer-normalizing
 * post-processing; formatting is the Task Configuration's job, and the prompt
 * pins it: answer with the shortest exact span, number, or date, and nothing
 * else.
 *
 * The row's reporting slice (ticket #25): the frozen sample stratifies DROP by
 * answer type, and calibration has not filled difficulty yet (every row is
 * `difficulty: null`, so `instanceTiersOf` is empty) — `instanceTiers` therefore
 * exposes each instance's `answer_types` stratum through the tier seam, which
 * is what lands on the artifact row's `difficultyTier` and what summary's
 * `byDifficultyTier` grouping reports. Multi-type rows join their types with
 * "+" in stored order.
 */

import path from "node:path";
import {
  instanceTiersOf,
  loadInstanceFile,
  type CorpusQaInstance,
  type TaskInstance,
} from "../../core/datasets";
import { runVerifier } from "../../core/verifiers";
import { fillAll } from "../../core/template";
import { registerBenchmark } from "../../core/registry";
import type {
  AttemptVerification,
  Benchmark,
  BenchmarkInstance,
  InstanceContext,
  InstanceOutcome,
} from "../../core/types";

export const CORPUS_QA_BENCHMARK_ID = "corpus_qa";

/** The frozen DROP dev sample, stratified by answer type (ADR-0003's corpus-Q&A seed, #14). */
export const CORPUS_QA_DATASET = "corpus_qa/drop-dev-stratified/instances.jsonl";

/**
 * The single-shot prompt template (ticket #25): the instance's passage, its
 * question, and the shortest-surface output rule. The template is verbatim in
 * `taskConfiguration`, so a wording change moves the configHash (ADR-0002)
 * just as loudly as a budget change does.
 */
export const CORPUS_QA_PROMPT_TEMPLATE = `Answer the question using only the passage below.

Passage:
{passage}

Question: {question}

Respond with the answer alone — the shortest exact span from the passage, or the number or date the question asks for — and nothing else: no explanation, no full sentence, no markdown fences, no commentary.`;

/** Lands in ConfigSnapshot.taskConfiguration, so a prompt change moves the configHash. */
export interface CorpusQaTaskConfiguration {
  readonly promptTemplate: string;
  readonly dataset: string;
}

export interface CorpusQaBenchmarkOptions {
  /** Dataset root; default "datasets". */
  readonly datasetRoot?: string;
  /** Instance-file path relative to datasetRoot; defaults to the frozen DROP stratified sample. */
  readonly datasetPath?: string;
}

/** Load the instance file and require every row to be a corpus-QA instance. */
function loadCorpusQaInstances(file: string): readonly CorpusQaInstance[] {
  const instances = loadInstanceFile(file);
  const wrong = instances.filter((instance: TaskInstance) => instance.task_type !== "corpus_qa");
  if (wrong.length > 0) {
    throw new Error(
      `${file}: ${wrong.length} instance(s) are not corpus_qa — the corpus Q&A benchmark runs the frozen DROP datasets only (first wrong id: ${String((wrong[0] as { id?: unknown }).id)})`,
    );
  }
  return instances as CorpusQaInstance[];
}

/**
 * Instance id → the answer_types stratum the frozen sample stratifies by —
 * the reporting slice for corpus Q&A (ticket #25). Multi-type rows join their
 * types with "+" in stored order; the vendored file is single-typed per row.
 */
export function answerTypeStrataOf(
  instances: readonly CorpusQaInstance[],
): ReadonlyMap<string, string> {
  return new Map(
    instances.map((instance) => [instance.id, instance.expected_outcome.answer_types.join("+")]),
  );
}

export function createCorpusQaBenchmark(options: CorpusQaBenchmarkOptions = {}): Benchmark & {
  readonly taskConfiguration: CorpusQaTaskConfiguration;
  readonly instanceTiers: () => Promise<ReadonlyMap<string, string>>;
  readonly instanceStrata: () => Promise<ReadonlyMap<string, string>>;
} {
  const file = path.join(
    options.datasetRoot ?? "datasets",
    options.datasetPath ?? CORPUS_QA_DATASET,
  );
  const loadAll = async (): Promise<readonly CorpusQaInstance[]> => loadCorpusQaInstances(file);

  const taskConfiguration: CorpusQaTaskConfiguration = {
    promptTemplate: CORPUS_QA_PROMPT_TEMPLATE,
    dataset: options.datasetPath ?? CORPUS_QA_DATASET,
  };

  return {
    meta: {
      id: CORPUS_QA_BENCHMARK_ID,
      layer: "task",
      // The Calibration Run's shape (ADR-0005): 3 epochs per instance.
      defaultEpochs: 3,
      temperature: 0,
    },
    taskConfiguration,
    loadInstances: loadAll,
    // The tier seam is Difficulty's again (ADR-0003 amendment, ticket #26):
    // instanceTiersOf reads the frozen difficulty records — empty until the
    // Calibration Run fills them, exactly the pre-calibration shape.
    instanceTiers: async () => instanceTiersOf(await loadAll()),
    // The stratum keeps its own additive seam: corpus Q&A's per-row reporting
    // slice (ticket #25's decision), a stratification attribute, not a tier.
    instanceStrata: async () => answerTypeStrataOf(await loadAll()),
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const corpusQa = instance as CorpusQaInstance;
      // One single-shot call — no tools, no loop: the resolver records the
      // standalone attempt row (per-try rows on retry — retries never vanish
      // from CPET). The raw model text IS the attempt's output; scoring it is
      // the verifier's job (ADR-0005 scores it verbatim, trimmed — no
      // answer-normalizing post-processing here, ticket #25).
      const result = await ctx.resolver.generate({
        runId: ctx.runId,
        benchmarkId: CORPUS_QA_BENCHMARK_ID,
        instanceId: instance.id,
        epoch: ctx.epoch,
        model: ctx.model,
        temperature: ctx.temperature,
        messages: [{ role: "user", content: renderCorpusQaPrompt(corpusQa) }],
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
    // The verification seam (ADR-0005, ticket #16): {output, expected_outcome,
    // verifier} go to the Evaluation Engine's drop_em_f1 verifier (dispatched
    // by the task type; `expected_outcome` already carries the gold surfaces
    // plus validated_answers), whose block persists onto the attempt row.
    // Transport-failed outcomes verify as score 0 / gate fail — no attempt is
    // ever excluded from scoring. The verifier is pure and in-process, so
    // there is no preflight: nothing to make local before spend, unlike the
    // codegen benchmark's Docker images.
    verifyOutcome: async (
      instance: BenchmarkInstance,
      outcome: InstanceOutcome,
    ): Promise<AttemptVerification | null> => {
      return runVerifier(instance as CorpusQaInstance, outcome.content);
    },
  };
}

/** Registers the corpus Q&A benchmark in the name-keyed registry (CLI entry point). */
export function registerCorpusQaBenchmark(options: CorpusQaBenchmarkOptions = {}): void {
  registerBenchmark(createCorpusQaBenchmark(options));
}

/**
 * Deterministic prompt for one instance: same source row, same prompt.
 * `fillAll` renders in one pass over the template, so inserted text is never
 * rescanned (a passage containing a token lookalike renders verbatim).
 */
export function renderCorpusQaPrompt(instance: CorpusQaInstance): string {
  const { passage, question } = instance.initial_state;
  return fillAll(CORPUS_QA_PROMPT_TEMPLATE, {
    "{passage}": passage,
    "{question}": question,
  });
}
