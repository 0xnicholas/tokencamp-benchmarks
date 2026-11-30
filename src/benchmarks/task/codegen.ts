/**
 * The code-generation task benchmark (ADR-0003, ticket #23): MBPP's frozen test
 * split through the single-shot degenerate Task Configuration — no tools, no
 * loop, one `generate()` per attempt, the raw model text is the attempt's
 * output.
 *
 * The frozen dataset lives at `datasets/code_generation/mbpp-test/instances.jsonl`
 * (500 Task Instances, ADR-0003/#14). Each attempt hands
 * `{output, expected_outcome, verifier}` to the Evaluation Engine's
 * `mbpp_unit_tests` verifier (ADR-0005) through `runVerifier` — the same seam
 * every task benchmark uses; the attempt row and the verification block are
 * written by the resolver/artifact path exactly as the model layer does
 * (ADR-0002). The verifier's Docker sandbox is injectable so tests run with no
 * network and no Docker, and `preflight` makes the pinned image local before
 * the CLI spends anything: a verifier that cannot run must refuse before the
 * first attempt, not after it.
 */

import path from "node:path";
import { loadInstanceFile, type CodegenInstance, type TaskInstance } from "../../core/datasets";
import { runVerifier, type CodeTestRunner } from "../../core/verifiers";
import { DockerCodeTestRunner } from "../../core/verifiers/docker-code-runner";
import { registerBenchmark } from "../../core/registry";
import type {
  AttemptVerification,
  Benchmark,
  BenchmarkInstance,
  InstanceContext,
  InstanceOutcome,
} from "../../core/types";

export const CODEGEN_BENCHMARK_ID = "code_generation_mbpp";

/** The frozen MBPP test split (ADR-0003's code-generation seed, #14). */
export const CODEGEN_DATASET = "code_generation/mbpp-test/instances.jsonl";

/**
 * The single-shot prompt template (ticket #23): the instance's prompt, its
 * function signature, the setup-code section (rendered only when
 * `test_setup_code` is non-empty), and the function-only output rule. The
 * template is verbatim in `taskConfiguration`, so a wording change moves the
 * configHash (ADR-0002) just as loudly as a budget change does.
 */
export const CODEGEN_PROMPT_TEMPLATE = `{prompt}

{function_signature}
{test_setup_section}
Respond with the complete function definition and nothing else — no tests, no examples, no commentary.`;

/** Rendered in place of `{test_setup_section}` only when `test_setup_code` is non-empty. */
export const CODEGEN_SETUP_SECTION_TEMPLATE = `
The hidden tests run after this setup code:

{test_setup_code}
`;

/** Lands in ConfigSnapshot.taskConfiguration, so a prompt change moves the configHash. */
export interface CodegenTaskConfiguration {
  readonly promptTemplate: string;
  readonly setupSectionTemplate: string;
  readonly dataset: string;
}

export interface CodegenBenchmarkOptions {
  /** Dataset root; default "datasets". */
  readonly datasetRoot?: string;
  /** Instance-file path relative to datasetRoot; defaults to the frozen MBPP test split. */
  readonly datasetPath?: string;
  /**
   * How hidden tests execute (ADR-0005 seam). Default is the pinned sandbox
   * via Docker; tests inject an in-memory runner — no network, no Docker.
   */
  readonly codeTestRunner?: CodeTestRunner;
}

const fill = (template: string, token: string, value: string): string =>
  template.replace(token, () => value);

/** Deterministic prompt for one instance: same source row, same prompt. */
export function renderCodegenPrompt(instance: CodegenInstance): string {
  const { prompt, function_signature, test_setup_code } = instance.initial_state;
  const setupSection =
    test_setup_code !== ""
      ? fill(CODEGEN_SETUP_SECTION_TEMPLATE, "{test_setup_code}", test_setup_code)
      : "";
  let rendered = fill(CODEGEN_PROMPT_TEMPLATE, "{prompt}", prompt);
  rendered = fill(rendered, "{function_signature}", function_signature);
  rendered = fill(rendered, "{test_setup_section}", setupSection);
  return rendered;
}

/** Load an instance file and require every row to be a code-generation instance. */
function loadCodegenInstances(file: string): readonly CodegenInstance[] {
  const instances = loadInstanceFile(file);
  const wrong = instances.filter(
    (instance: TaskInstance) => instance.task_type !== "code_generation",
  );
  if (wrong.length > 0) {
    throw new Error(
      `${file}: ${wrong.length} instance(s) are not code_generation — the MBPP benchmark runs the frozen code-generation dataset only (first wrong id: ${String((wrong[0] as { id?: unknown }).id)})`,
    );
  }
  return instances as CodegenInstance[];
}

function tiersOf(instances: readonly CodegenInstance[]): ReadonlyMap<string, string> {
  const tiers = new Map<string, string>();
  for (const instance of instances) {
    if (instance.difficulty !== null) {
      tiers.set(instance.id, instance.difficulty.tier);
    }
  }
  return tiers;
}

export function createCodegenBenchmark(options: CodegenBenchmarkOptions = {}): Benchmark & {
  readonly taskConfiguration: CodegenTaskConfiguration;
  readonly instanceTiers: () => Promise<ReadonlyMap<string, string>>;
} {
  const file = path.join(options.datasetRoot ?? "datasets", options.datasetPath ?? CODEGEN_DATASET);
  const codeTestRunner = options.codeTestRunner ?? new DockerCodeTestRunner();

  const taskConfiguration: CodegenTaskConfiguration = {
    promptTemplate: CODEGEN_PROMPT_TEMPLATE,
    setupSectionTemplate: CODEGEN_SETUP_SECTION_TEMPLATE,
    dataset: options.datasetPath ?? CODEGEN_DATASET,
  };

  return {
    meta: {
      id: CODEGEN_BENCHMARK_ID,
      layer: "task",
      // The Calibration Run's shape (ADR-0005): 3 epochs per instance.
      defaultEpochs: 3,
      temperature: 0,
    },
    taskConfiguration,
    loadInstances: async (): Promise<readonly BenchmarkInstance[]> => loadCodegenInstances(file),
    instanceTiers: async () => tiersOf(await loadCodegenInstances(file)),
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const codegen = instance as CodegenInstance;
      // One single-shot call — no tools, no scope: the resolver records the
      // standalone attempt row (per-try rows on retry — retries never vanish
      // from CPET). The raw model text IS the attempt's output; the verifier
      // owns extraction (one-fence strip, ADR-0005).
      const result = await ctx.resolver.generate({
        runId: ctx.runId,
        benchmarkId: CODEGEN_BENCHMARK_ID,
        instanceId: instance.id,
        epoch: ctx.epoch,
        model: ctx.model,
        temperature: ctx.temperature,
        messages: [{ role: "user", content: renderCodegenPrompt(codegen) }],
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
    // verifier} go to the Evaluation Engine's mbpp_unit_tests verifier, whose
    // block persists onto the attempt row. Transport-failed outcomes verify
    // as score 0 / gate fail — no attempt is ever excluded from scoring.
    verifyOutcome: async (
      instance: BenchmarkInstance,
      outcome: InstanceOutcome,
    ): Promise<AttemptVerification | null> => {
      return runVerifier(instance as CodegenInstance, outcome.content, { codeTestRunner });
    },
    // Before any spend (the CLI runs this before the artifact store exists):
    // every image the frozen split's verifier pointers name — one, pinned by
    // dataset validation — is made local. Left to the first verification, a
    // machine without Docker or an unpullable image refuses after the first
    // attempts' spend, and resume skips any unit that has a row, so those
    // attempts would stay unverified for good.
    preflight: async () => {
      const images = new Set<string>();
      for (const instance of await loadCodegenInstances(file)) {
        images.add((instance.verifier.params as { readonly image: string }).image);
      }
      for (const image of images) {
        await codeTestRunner.prepare?.(image);
      }
    },
  };
}

/** Registers the MBPP benchmark in the name-keyed registry (CLI entry point). */
export function registerCodegenBenchmark(options: CodegenBenchmarkOptions = {}): void {
  registerBenchmark(createCodegenBenchmark(options));
}
