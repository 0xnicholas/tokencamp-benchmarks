/**
 * The structured-extraction task benchmark (ADR-0003/0005, ticket #24): the
 * two vendored extraction seeds through the single-shot degenerate Task
 * Configuration — no tools, no loop, one `generate()` per attempt, the raw
 * model text is the attempt's output.
 *
 * One benchmark id, both seeds (ticket #24's naming decision): the two seed
 * files share one Task Configuration — the same prompt template, the same
 * verifier (`golden_fields_exact`, ADR-0005), the same single-shot form — so
 * a second registry id would duplicate the configHash, not distinguish it.
 * `loadInstances` composes one loader per seed, extractbench first, synthetic
 * second (the pinned order `--start/--end/--limit` slicing sees; instance ids
 * stay seed-prefixed: `extractbench-*`, `synthetic-ext-*` — 94 of the 100
 * extractbench ids are `extractbench-short-*` and 6 are
 * `extractbench-medium-*`). The GLOSSARY defines a Task Type by verification
 * method, and the summary/report tables group by benchmark id — one id keeps
 * structured extraction one task type in every published aggregate.
 *
 * The prompt pins the output format the verifier grades: one JSON object with
 * exactly the listed keys — literal flat keys, so a dotted path like
 * `vendor.address.street` is one key, not a nested object — no prose, no
 * markdown fences. Values are taken from the document without paraphrase,
 * with any line breaks joined: the vendored real-document text breaks values
 * across lines, and ADR-0003's #24 wrap-up amendment records where exact
 * scoring still cannot reproduce the annotation. ADR-0005 scores the raw
 * output verbatim — formatting is the Task Configuration's job, not the
 * verifier's — so a fence-wrapped answer fails as malformed output (score 0,
 * gate fail, attempt still counted).
 *
 * The verification seam is the harness's (ADR-0005, ticket #16):
 * `{output, expected_outcome, verifier}` go to `runVerifier`, which dispatches
 * on the task type to `golden_fields_exact`. That verifier is pure and
 * in-process — no Docker, no images — so this benchmark has no preflight.
 */

import path from "node:path";
import {
  instanceTiersOf,
  loadInstanceFile,
  type ExtractionInstance,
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

export const EXTRACTION_BENCHMARK_ID = "structured_extraction";

/** The frozen extractbench seed (ADR-0003's real-document slice, #14): PDF-extracted text. */
export const EXTRACTBENCH_DATASET =
  "structured_extraction/extractbench-short-exact/instances.jsonl";

/** The frozen synthetic seed (ADR-0003's in-house generator, #14): generated business documents. */
export const SYNTHETIC_DATASET = "structured_extraction/synthetic-v1/instances.jsonl";

/** The benchmark's vendored seeds, in the pinned instance order. */
export const EXTRACTION_DATASETS: readonly string[] = [EXTRACTBENCH_DATASET, SYNTHETIC_DATASET];

/**
 * The single-shot prompt template (ticket #24): the instance's document, its
 * key list, and the JSON-only output rule. The template is verbatim in
 * `taskConfiguration`, so a wording change moves the configHash (ADR-0002)
 * just as loudly as a budget change does.
 */
export const EXTRACTION_PROMPT_TEMPLATE = `Extract the values of the listed keys from the document below.

Document:
{document}

Keys to extract:
{keys_list}

Respond with one JSON object that has exactly the listed keys — each key mapped to its value as a string, taken from the document without paraphrasing, with any line breaks inside a value joined into one line — and no other keys. The listed keys are literal, flat JSON keys: a key that contains a dot is one key with a dot in it, not a nested object. Respond with the JSON object alone and nothing else: no prose, no markdown fences, no commentary.`;

/** Rendered once per key of `initial_state.keys`, in order, under "Keys to extract:". */
export const EXTRACTION_KEYS_LINE_TEMPLATE = "- {key}";

/** Lands in ConfigSnapshot.taskConfiguration, so a prompt change moves the configHash. */
export interface ExtractionTaskConfiguration {
  readonly promptTemplate: string;
  readonly keysLineTemplate: string;
  /** Both vendored seeds, pinned order — the union `loadInstances` serves. */
  readonly datasets: readonly string[];
}

export interface ExtractionBenchmarkOptions {
  /** Dataset root; default "datasets". */
  readonly datasetRoot?: string;
  /** Instance-file paths relative to datasetRoot; defaults to both frozen seeds. */
  readonly datasetPaths?: readonly string[];
}

/** Load one seed file and require every row to be a structured-extraction instance. */
function loadExtractionInstances(file: string): readonly ExtractionInstance[] {
  const instances = loadInstanceFile(file);
  const wrong = instances.filter(
    (instance: TaskInstance) => instance.task_type !== "structured_extraction",
  );
  if (wrong.length > 0) {
    throw new Error(
      `${file}: ${wrong.length} instance(s) are not structured_extraction — the extraction benchmark runs the frozen extraction datasets only (first wrong id: ${String((wrong[0] as { id?: unknown }).id)})`,
    );
  }
  return instances as ExtractionInstance[];
}

export function createExtractionBenchmark(options: ExtractionBenchmarkOptions = {}): Benchmark & {
  readonly taskConfiguration: ExtractionTaskConfiguration;
  readonly instanceTiers: () => Promise<ReadonlyMap<string, string>>;
} {
  const datasetRoot = options.datasetRoot ?? "datasets";
  const datasetPaths = options.datasetPaths ?? EXTRACTION_DATASETS;
  const files = datasetPaths.map((datasetPath) => path.join(datasetRoot, datasetPath));
  const loadAll = async (): Promise<readonly ExtractionInstance[]> => {
    // One loader per seed, composed in the pinned order (extractbench first,
    // synthetic second) so --start/--end/--limit slicing is stable.
    const perSeed = await Promise.all(files.map((file) => loadExtractionInstances(file)));
    return perSeed.flat();
  };

  const taskConfiguration: ExtractionTaskConfiguration = {
    promptTemplate: EXTRACTION_PROMPT_TEMPLATE,
    keysLineTemplate: EXTRACTION_KEYS_LINE_TEMPLATE,
    datasets: datasetPaths,
  };

  return {
    meta: {
      id: EXTRACTION_BENCHMARK_ID,
      layer: "task",
      // The Calibration Run's shape (ADR-0005): 3 epochs per instance.
      defaultEpochs: 3,
      temperature: 0,
    },
    taskConfiguration,
    loadInstances: loadAll,
    instanceTiers: async () => instanceTiersOf(await loadAll()),
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const extraction = instance as ExtractionInstance;
      // One single-shot call — no tools, no loop: the resolver records the
      // standalone attempt row (per-try rows on retry — retries never vanish
      // from CPET). The raw model text IS the attempt's output; JSON parsing
      // and the malformed-output failure policy belong to the verifier, not
      // this benchmark (ticket #24: the text passes through untouched).
      const result = await ctx.resolver.generate({
        runId: ctx.runId,
        benchmarkId: EXTRACTION_BENCHMARK_ID,
        instanceId: instance.id,
        epoch: ctx.epoch,
        model: ctx.model,
        temperature: ctx.temperature,
        messages: [{ role: "user", content: renderExtractionPrompt(extraction) }],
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
    // verifier} go to the Evaluation Engine's golden_fields_exact verifier
    // (dispatched by the task type), whose block persists onto the attempt
    // row. Transport-failed outcomes verify as score 0 / gate fail — no
    // attempt is ever excluded from scoring. The verifier is pure and
    // in-process, so there is no preflight: nothing to make local before
    // spend, unlike the codegen benchmark's Docker images.
    verifyOutcome: async (
      instance: BenchmarkInstance,
      outcome: InstanceOutcome,
    ): Promise<AttemptVerification | null> => {
      return runVerifier(instance as ExtractionInstance, outcome.content);
    },
  };
}

/** Registers the structured-extraction benchmark in the name-keyed registry (CLI entry point). */
export function registerExtractionBenchmark(options: ExtractionBenchmarkOptions = {}): void {
  registerBenchmark(createExtractionBenchmark(options));
}

/** The keys section: one bullet per key, in `initial_state.keys` order. */
export function renderExtractionKeysList(keys: readonly string[]): string {
  return keys.map((key) => fillAll(EXTRACTION_KEYS_LINE_TEMPLATE, { "{key}": key })).join("\n");
}

/**
 * Deterministic prompt for one instance: same source row, same prompt.
 * `fillAll` renders in one pass over the template, so inserted text is never
 * rescanned (a document containing a token lookalike renders verbatim).
 */
export function renderExtractionPrompt(instance: ExtractionInstance): string {
  const { document, keys } = instance.initial_state;
  return fillAll(EXTRACTION_PROMPT_TEMPLATE, {
    "{document}": document,
    "{keys_list}": renderExtractionKeysList(keys),
  });
}
