import { loadModelInstanceFile, type HumanEvalInstance } from "../../../core/datasets";
import { HUMAN_EVAL_DATASET } from "../paths";
import { registerBenchmark } from "../../../core/registry";
import {
  buildDriverScript,
  DockerCodeTestRunner,
} from "../../../core/verifiers/docker-code-runner";
import { extractCode, type CodeTestRunner } from "../../../core/verifiers";
import { passAtK } from "./pass-at-k";
import type {
  Benchmark,
  BenchmarkInstance,
  InstanceContext,
  InstanceOutcome,
  RunLevelScore,
  RunScores,
  ScoredRow,
} from "../../../core/types";

/**
 * HumanEval, the model layer's code benchmark (Token Economics): 164 hand-written
 * Python problems scored by functional correctness — the canonical completion
 * style (signature + docstring; the model returns the complete function), the
 * official check program, and pass@k over epochs.
 *
 * Frozen from `openai/human-eval` @ b9453e8f1865df0a0057a1383767caa400acfbcf
 * (MIT) into `datasets/model/human_eval/instances.jsonl`; the reference
 * solution is never vendored, and the dataset is disclosed contaminated
 * (heavily present in training corpora; ADR-0003's disclose-don't-mitigate
 * policy applied to the model layer).
 *
 * The reference harness (OpenRouterTeam/benchmark-harness) has no HumanEval
 * benchmark, so there is no reference default to port: defaultEpochs is 1 at
 * temperature 0 — pass@1 is then the plain pass rate, and pass@10/100 report
 * null until a run passes `--epochs` ≥ k (the estimator refuses to invent).
 * Canonical HumanEval draws 200 samples per problem; a v1 dev-scope run does
 * not (map Notes: build, not run).
 *
 * Scoring runs each attempt's check program through the same sandbox path MBPP
 * uses (ADR-0005's `DockerCodeTestRunner`, `python:3.12-slim`, network off,
 * 10s per execution) — no second execution path. The verdict is binary per
 * attempt (official semantics: any error fails the suite), computed at run
 * level, not through `verifyOutcome` — the model layer has no task-layer
 * Quality Gate semantics (settled on #20). The official harness composes
 *
 *     prompt + completion + test + "check(entry_point)"
 *
 * and execs it as one module; this benchmark composes the same program across
 * the MBPP driver's three chunks (submission = prompt + extracted code,
 * setup = the tests' import lines, test = def check + body + the call), which
 * is the identical module order with identical scope semantics. The extraction
 * keeps the completion's leading indentation: the canonical HumanEval
 * completion is a body-only fragment appended under the prompt's open def, so
 * MBPP's leading trim scored all 164 upstream reference solutions 0 (the #29
 * wrap-up).
 */

export const HUMAN_EVAL_BENCHMARK_ID = "human_eval";

/** The frozen HumanEval dataset (vendored, MIT, #29). */
export const HUMAN_EVAL_DATASET_PATH = HUMAN_EVAL_DATASET;

/** The canonical completion prompt: the frozen prompt, then the output rule. */
export const HUMAN_EVAL_PROMPT_TEMPLATE = `{prompt}

Respond with the complete function definition and nothing else — no tests, no examples, no commentary.`;

/**
 * The pinned execution sandbox (ADR-0005's code-sandbox values, applied to the
 * model layer): one ephemeral `python:3.12-slim` container per attempt, no
 * network, 10s per check program. The budget is MBPP's per-test 10s, not the
 * upstream script's default — `evaluate_functional_correctness`'s `timeout`
 * defaults to 3.0s and `execution.py` carries no default at all — disclosed in
 * ADR-0005's #29 amendment.
 */
export const HUMAN_EVAL_EXECUTION = {
  image: "python:3.12-slim",
  network: false,
  timeoutS: 10,
} as const;

/** The ks the run-level scores report (the reference defaults). */
export const HUMAN_EVAL_KS = [1, 10, 100] as const;

/** Lands in ConfigSnapshot.taskConfiguration, so a prompt or sandbox change moves the configHash. */
export interface HumanEvalTaskConfiguration {
  readonly promptTemplate: string;
  readonly dataset: string;
  readonly execution: {
    readonly image: string;
    readonly network: false;
    readonly timeoutS: number;
  };
}

export interface HumanEvalBenchmarkOptions {
  /** Fixture instances for tests; production loads the frozen file. */
  readonly instances?: readonly HumanEvalInstance[];
  readonly datasetPath?: string;
  /**
   * How the check programs execute (ADR-0005 seam). Default is the pinned
   * sandbox via Docker; tests inject an in-memory runner — no network, no
   * Docker.
   */
  readonly codeTestRunner?: CodeTestRunner;
}

const fill = (template: string, token: string, value: string): string =>
  template.replace(token, () => value);

/** Deterministic prompt for one instance: same source row, same prompt. */
export function renderHumanEvalPrompt(instance: HumanEvalInstance): string {
  return fill(HUMAN_EVAL_PROMPT_TEMPLATE, "{prompt}", instance.input.prompt);
}

/**
 * The submission chunk: the official `prompt + completion` concatenation, with
 * extraction owned by the reused `extractCode` (one leading fence stripped when
 * present — the MBPP rule, so formatting variance stays out of scoring). The
 * leading indentation survives: the canonical completion is a body-only
 * fragment indented under the prompt's open def (`preserveIndent`).
 */
export function renderHumanEvalSubmission(instance: HumanEvalInstance, content: string): string {
  return instance.input.prompt + extractCode(content, { preserveIndent: true }).code;
}

/**
 * The test chunk: the official tail, `def check(candidate): <body>` plus the
 * bare-name call `check(<entry_point>)`, rebuilt from the frozen fields. The
 * freeze stores the body dedented one level; the composer re-indents it under
 * the def (deeper relative indents ride along untouched).
 */
export function composeHumanEvalTest(instance: HumanEvalInstance): string {
  const body = instance.target.check_body
    .split("\n")
    .map((line) => (line === "" ? line : `    ${line}`))
    .join("\n");
  return `def check(candidate):\n${body}\n\ncheck(${instance.target.entry_point})`;
}

/** One attempt's binary verdict from the sandbox. */
interface AttemptVerdict {
  readonly passed: boolean;
  /** Whether the sandbox ran (a null/empty output never does). */
  readonly executed: boolean;
}

/**
 * The run-level pass@k aggregation (the upstream `estimate_pass_at_k` over
 * per-problem (n, c), then `.mean()`): n = completed epochs per instance (the
 * rows' distinct epochs — per-try retry rows of one epoch collapse back into
 * it), c = passing epochs. A k with n < k reports null — for the run, exactly
 * like the upstream evaluation script's `(total >= k).all()` guard — never a
 * partial mean over the instances that happen to qualify.
 */
function humanEvalRunLevelScores(
  rows: readonly ScoredRow[],
  verdicts: ReadonlyMap<string, AttemptVerdict>,
): readonly RunLevelScore[] {
  // Group rows into epochs, then epochs into instances.
  const epochsPerInstance = new Map<string, Map<number, boolean>>();
  let attempts = 0;
  for (const row of rows) {
    attempts++;
    const verdict = verdicts.get(verdictKey(row)) ?? { passed: false, executed: false };
    const epochs = epochsPerInstance.get(row.instanceId) ?? new Map<number, boolean>();
    epochs.set(row.epoch, (epochs.get(row.epoch) ?? false) || verdict.passed);
    epochsPerInstance.set(row.instanceId, epochs);
  }

  const metrics: Record<string, { readonly value: number | null }> = {};
  for (const k of HUMAN_EVAL_KS) {
    const name = `pass@${k}`;
    // The (total >= k).all() guard: null unless every instance drew n ≥ k.
    const eligible = [...epochsPerInstance.values()].filter((epochs) => epochs.size >= k);
    metrics[name] = {
      value:
        epochsPerInstance.size === 0 || eligible.length < epochsPerInstance.size
          ? null
          : eligible.reduce((sum, epochs) => {
              const n = epochs.size;
              const c = [...epochs.values()].filter((passed) => passed).length;
              return sum + (passAtK(n, c, k) ?? 0);
            }, 0) / eligible.length,
    };
  }
  metrics["attempts"] = { value: attempts };
  metrics["instances"] = { value: epochsPerInstance.size };

  return [{ name: HUMAN_EVAL_BENCHMARK_ID, metrics }];
}

const verdictKey = (row: {
  readonly instanceId: string;
  readonly epoch: number;
  readonly content: string | null;
}): string => `${row.instanceId}\u0000${row.epoch}\u0000${row.content ?? ""}`;

export function createHumanEvalBenchmark(
  options: HumanEvalBenchmarkOptions = {},
): Benchmark & { readonly taskConfiguration: HumanEvalTaskConfiguration } {
  const datasetPath = options.datasetPath ?? HUMAN_EVAL_DATASET_PATH;
  const codeTestRunner = options.codeTestRunner ?? new DockerCodeTestRunner();
  let byId: Map<string, HumanEvalInstance> | null = null;

  /**
   * Verdicts by attempt (instance, epoch, content): the sandbox executes a
   * given completion once per process even when scores are computed twice (the
   * runner's own pass and the artifact rescore of a resumed run share this
   * closure). Sound because the check program is deterministic in the frozen
   * row + the completion's bytes.
   */
  const verdicts = new Map<string, AttemptVerdict>();

  const verdictFor = async (
    instance: HumanEvalInstance,
    row: ScoredRow,
  ): Promise<AttemptVerdict> => {
    const key = verdictKey(row);
    const memo = verdicts.get(key);
    if (memo !== undefined) return memo;
    let verdict: AttemptVerdict;
    if (row.content === null || row.content.trim() === "") {
      // No completion, no execution: a transport-failed or empty attempt is a
      // failing epoch (ADR-0005's failure policy applied to the model layer).
      verdict = { passed: false, executed: false };
    } else {
      const script = buildDriverScript(
        instance.target.imports,
        renderHumanEvalSubmission(instance, row.content),
        composeHumanEvalTest(instance),
      );
      const result = await codeTestRunner.runTest({
        script,
        image: HUMAN_EVAL_EXECUTION.image,
        networkOff: HUMAN_EVAL_EXECUTION.network === false,
        timeoutMs: HUMAN_EVAL_EXECUTION.timeoutS * 1000,
      });
      verdict = { passed: result.outcome === "passed", executed: true };
    }
    verdicts.set(key, verdict);
    return verdict;
  };

  const taskConfiguration: HumanEvalTaskConfiguration = {
    promptTemplate: HUMAN_EVAL_PROMPT_TEMPLATE,
    dataset: datasetPath,
    execution: {
      image: HUMAN_EVAL_EXECUTION.image,
      network: false,
      timeoutS: HUMAN_EVAL_EXECUTION.timeoutS,
    },
  };

  return {
    meta: {
      id: HUMAN_EVAL_BENCHMARK_ID,
      layer: "model",
      // Settled at claim (ticket #29): no reference default exists, pass@1 is
      // the pass rate, pass@10/100 report null until --epochs ≥ k.
      defaultEpochs: 1,
      temperature: 0,
    },
    taskConfiguration,
    loadInstances: async (): Promise<readonly BenchmarkInstance[]> => {
      const instances =
        options.instances ?? (loadModelInstanceFile(datasetPath) as readonly HumanEvalInstance[]);
      byId = new Map(instances.map((instance) => [instance.id, instance]));
      return instances;
    },
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const humanEval = instance as HumanEvalInstance;
      // One single-shot call — the degenerate Task Configuration (GLOSSARY).
      const result = await ctx.resolver.generate({
        runId: ctx.runId,
        benchmarkId: HUMAN_EVAL_BENCHMARK_ID,
        instanceId: instance.id,
        epoch: ctx.epoch,
        model: ctx.model,
        temperature: ctx.temperature,
        messages: [{ role: "user", content: renderHumanEvalPrompt(humanEval) }],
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
    // Execution-backed run-level scoring: the verdicts do not exist until the
    // check programs have run, so the whole block is produced async here (the
    // sync pair stays for the pure-function MCQ benchmarks).
    runScoresAsync: async (rows: readonly ScoredRow[]): Promise<RunScores> => {
      const instanceOf = (id: string): HumanEvalInstance | undefined => {
        if (byId === null) {
          byId = new Map(
            (
              options.instances ??
              (loadModelInstanceFile(datasetPath) as readonly HumanEvalInstance[])
            ).map((loaded) => [loaded.id, loaded]),
          );
        }
        return byId.get(id);
      };
      for (const row of rows) {
        const instance = instanceOf(row.instanceId);
        if (instance === undefined) continue;
        if (row.content === null || row.content.trim() === "") continue;
        await verdictFor(instance, row);
      }
      const runLevel = humanEvalRunLevelScores(rows, verdicts);
      const primary = runLevel[0]!.metrics["pass@1"]!.value;
      return {
        // The empty-tally convention (MCQ's): 0, never NaN — the payload needs
        // a number for quality, and a run with no rows has no pass rate.
        primary: { value: primary ?? 0, weight: 1 },
        runLevel,
      };
    },
    // Before any spend (the CLI runs this before the artifact store exists):
    // the pinned image is made local, so a machine without Docker or an
    // unpullable image refuses with "nothing ran" — scores need the sandbox,
    // and resume skips any unit that has a row (the #23 preflight discipline).
    preflight: async () => {
      await codeTestRunner.prepare?.(HUMAN_EVAL_EXECUTION.image);
    },
  };
}

/** Registers HumanEval in the name-keyed registry (CLI entry point). */
export function registerHumanEvalBenchmark(options: HumanEvalBenchmarkOptions = {}): void {
  registerBenchmark(createHumanEvalBenchmark(options));
}
