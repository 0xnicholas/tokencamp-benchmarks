import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The frozen Task Dataset (ADR-0003, amended by ADR-0007): one Task Instance
 * envelope per line in `datasets/<task_type>/<seed>/instances.jsonl`, a JSON
 * Schema at `datasets/schema/task-instance.schema.json`, and `datasets/pins.json`
 * pinning every file's sha256, source revision, and license.
 *
 * This module is the single source of truth for the envelope, the four verifier
 * pointers (ADR-0005) and the validation CI runs. Re-freezing writes through
 * `scripts/fetch-datasets.ts`, which imports these same types.
 */

export const TASK_TYPES = [
  "code_generation",
  "corpus_qa",
  "structured_extraction",
  "agentic_repo_task",
] as const;

export type TaskType = (typeof TASK_TYPES)[number];

export type VerifierName =
  | "mbpp_unit_tests"
  | "golden_fields_exact"
  | "drop_em_f1"
  | "swebench_test_suite";

/**
 * The four verifier pointers, verbatim from ADR-0005. Semantics live with the
 * Evaluation Engine; the dataset stores only the pointer, so any change here is
 * a scoring change and forces a re-freeze (validation asserts these exactly).
 */
export const VERIFIER_PARAMS: Readonly<Record<VerifierName, Readonly<Record<string, unknown>>>> = {
  mbpp_unit_tests: {
    image: "python:3.12-slim",
    network: false,
    per_test_timeout_s: 10,
    total_timeout_s: 30,
  },
  golden_fields_exact: { trim: true, case_sensitive: true, extra_keys: "ignored" },
  drop_em_f1: { normalization: "drop-canonical" },
  swebench_test_suite: { per_test_timeout_s: 120, total_timeout_s: 1800 },
};

/** One verifier per task type — the uniform rule of ADR-0005. */
export const TASK_TYPE_VERIFIER: Readonly<Record<TaskType, VerifierName>> = {
  code_generation: "mbpp_unit_tests",
  corpus_qa: "drop_em_f1",
  structured_extraction: "golden_fields_exact",
  agentic_repo_task: "swebench_test_suite",
};

export type DifficultyTier = "easy" | "medium" | "hard";

/** Filled by the Calibration Run (Phase 2 of the dataset freeze); null before it. */
export interface DifficultyRecord {
  readonly tier: DifficultyTier;
  readonly baseline_pass_rate: number;
  readonly calibrated_at: string;
}

/**
 * Instance id → difficulty tier from the frozen dataset (ADR-0003), for the
 * benchmarks' `instanceTiers` seam: pre-calibration every record is null, so
 * the map excludes those ids. Shared by every task benchmark — the tier lives
 * on the Task Instance envelope, not on any one benchmark.
 */
export function instanceTiersOf(
  instances: readonly { readonly id: string; readonly difficulty: DifficultyRecord | null }[],
): ReadonlyMap<string, string> {
  const tiers = new Map<string, string>();
  for (const instance of instances) {
    if (instance.difficulty !== null) {
      tiers.set(instance.id, instance.difficulty.tier);
    }
  }
  return tiers;
}

export interface ContaminationDisclosure {
  readonly disclosed: boolean;
  readonly notes: string;
}

/** Provenance of the Seed Dataset a Task Instance was derived from. */
export interface SeedRef {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly source_url: string;
}

export interface VerifierRef {
  readonly name: VerifierName;
  readonly params: Readonly<Record<string, unknown>>;
}

/** Code generation (MBPP): prompt + signature in, hidden tests out. */
export interface CodegenInitialState {
  readonly prompt: string;
  readonly entry_point: string;
  readonly function_signature: string;
  /** Module-level setup MBPP's hidden tests expect (usually empty). */
  readonly test_setup_code: string;
}

export interface CodegenExpectedOutcome {
  /** The 3 hidden tests, verbatim assert statements (ADR-0005 runs one subprocess each). */
  readonly tests: readonly string[];
  readonly entry_point: string;
}

/** Corpus Q&A (DROP): paragraph + question in, gold + validated answers out. */
export interface CorpusQaInitialState {
  readonly passage: string;
  readonly question: string;
}

export interface CorpusQaExpectedOutcome {
  /** Gold answer surfaces: spans, or a number/date rendered as strings. */
  readonly answers: readonly string[];
  /** Human-validated alternates; DROP's canonical EM/F1 takes the max over these (ADR-0005). */
  readonly validated_answers: readonly (readonly string[])[];
  /** DROP answer types present in the gold answer: "span" | "number" | "date". */
  readonly answer_types: readonly ("span" | "number" | "date")[];
}

/** Structured extraction: document text + key list in, golden key→value JSON out. */
export interface ExtractionInitialState {
  readonly document: string;
  readonly keys: readonly string[];
}

export interface ExtractionExpectedOutcome {
  readonly fields: Readonly<Record<string, string>>;
}

/** Agentic repo task (SWE-bench Lite): a pinned eval image + the issue in, a test patch out. */
export interface AgenticImageRef {
  /** Per-arch image tags; ADR-0007 names `swebench/sweb.eval.{x86_64,arm64}.{instance_id}`. */
  readonly tags: Readonly<Record<"x86_64" | "arm64", string>>;
  /** Manifest digests, one per arch — null until `--pin-digests` can reach a registry. */
  readonly digests: Readonly<Record<"x86_64" | "arm64", string | null>>;
  readonly digest_status: "pinned" | "unpinned";
}

export interface AgenticInitialState {
  readonly image: AgenticImageRef;
  readonly repo: string;
  readonly base_commit: string;
  readonly problem_statement: string;
}

export interface AgenticExpectedOutcome {
  readonly test_patch: string;
  readonly fail_to_pass: readonly string[];
  readonly pass_to_pass: readonly string[];
}

interface InstanceEnvelope<TTaskType extends TaskType, TInitial, TExpected> {
  readonly id: string;
  readonly task_type: TTaskType;
  readonly seed: SeedRef;
  readonly initial_state: TInitial;
  readonly expected_outcome: TExpected;
  readonly verifier: VerifierRef;
  /** null pre-calibration (ADR-0003); the Calibration Run fills it. */
  readonly difficulty: DifficultyRecord | null;
  readonly contamination: ContaminationDisclosure;
}

export type CodegenInstance = InstanceEnvelope<
  "code_generation",
  CodegenInitialState,
  CodegenExpectedOutcome
>;
export type CorpusQaInstance = InstanceEnvelope<
  "corpus_qa",
  CorpusQaInitialState,
  CorpusQaExpectedOutcome
>;
export type ExtractionInstance = InstanceEnvelope<
  "structured_extraction",
  ExtractionInitialState,
  ExtractionExpectedOutcome
>;
export type AgenticInstance = InstanceEnvelope<
  "agentic_repo_task",
  AgenticInitialState,
  AgenticExpectedOutcome
>;

export type TaskInstance =
  | CodegenInstance
  | CorpusQaInstance
  | ExtractionInstance
  | AgenticInstance;

// ---------------------------------------------------------------- model layer

/**
 * The model layer's datasets (Token Economics) are capability datasets, not
 * Task Datasets: one frozen prompt-and-answer row per Model Benchmark instance,
 * under `datasets/model/<benchmark>/instances.jsonl`. They carry no Task Type,
 * no Verifier and no difficulty tier (GLOSSARY keeps those task-layer), so they
 * have their own envelope, schema and pins array.
 */
export const MODEL_DIR = "model";

export const MODEL_BENCHMARKS = ["gpqa_diamond", "mmlu_pro", "human_eval", "ifeval"] as const;

export type ModelBenchmarkId = (typeof MODEL_BENCHMARKS)[number];

/** GPQA-Diamond: question + the four options in presented order (freeze applies the seeded shuffle). */
export interface GpqaInput {
  readonly question: string;
  readonly options: readonly string[];
  readonly subdomain: string;
  readonly record_id: string;
}

/** The correct option's letter in presented order. */
export interface GpqaTarget {
  readonly answer: string;
}

/** MMLU-Pro: question + its options in presented order (N/A placeholders filtered at freeze). */
export interface MmluProInput {
  readonly question: string;
  readonly options: readonly string[];
  readonly category: string;
  readonly source: string;
  readonly question_id: number;
}

export interface MmluProTarget {
  readonly answer: string;
}

/** HumanEval: the canonical completion prompt, verbatim upstream (ends with "\n"). */
export interface HumanEvalInput {
  readonly prompt: string;
}

/**
 * HumanEval's grading material: the canonical entry point, the test module's
 * import lines (hoisted out of the upstream test field's module preamble and
 * check body — empty string when the tests import nothing), and the check
 * function's body (dedented, one assert-statement program — the official
 * harness execs it as `def check(candidate): <body>; check(<entry_point>)`).
 * The reference solution is never vendored.
 */
export interface HumanEvalTarget {
  readonly entry_point: string;
  readonly imports: string;
  readonly check_body: string;
}

/** IFEval: the upstream prompt, verbatim. */
export interface IfEvalInput {
  readonly prompt: string;
}

/**
 * IFEval's grading material: the instruction ids to check and their frozen
 * kwargs (shape-validated here; the ids are validated against the ported
 * registry at load by the benchmark module, which owns the canonical list).
 */
export interface IfEvalTarget {
  readonly instruction_id_list: readonly string[];
  readonly kwargs: readonly Readonly<Record<string, string | number | readonly string[] | null>>[];
}

interface ModelInstanceEnvelope<TBenchmark extends ModelBenchmarkId, TInput, TTarget> {
  readonly id: string;
  readonly benchmark: TBenchmark;
  readonly seed: SeedRef;
  readonly input: TInput;
  readonly target: TTarget;
  readonly contamination: ContaminationDisclosure;
}

export type GpqaInstance = ModelInstanceEnvelope<"gpqa_diamond", GpqaInput, GpqaTarget>;
export type MmluProInstance = ModelInstanceEnvelope<"mmlu_pro", MmluProInput, MmluProTarget>;
export type HumanEvalInstance = ModelInstanceEnvelope<
  "human_eval",
  HumanEvalInput,
  HumanEvalTarget
>;
export type IfEvalInstance = ModelInstanceEnvelope<"ifeval", IfEvalInput, IfEvalTarget>;
export type ModelInstance = GpqaInstance | MmluProInstance | HumanEvalInstance | IfEvalInstance;

/** One 5-shot CoT example from the MMLU-Pro validation split (per category). */
export interface MmluProFewShotExample {
  readonly question: string;
  readonly options: readonly string[];
  readonly cot_content: string;
}

export type MmluProFewShot = Readonly<Record<string, readonly MmluProFewShotExample[]>>;

/** One pinned model-layer dataset file in `datasets/pins.json`. */
export interface ModelDatasetPin {
  readonly benchmark: ModelBenchmarkId;
  readonly seed: string;
  /**
   * Where the derived file lives: `datasets/model/<benchmark>/instances.jsonl`
   * for a vendored seed, `.cache/datasets/model/<benchmark>/instances.jsonl`
   * for one fetched at run time and never committed (GPQA is gated upstream).
   */
  readonly path: string;
  readonly vendored: boolean;
  readonly instances: number;
  readonly sha256: string;
  readonly license: string;
  readonly attribution: string;
  readonly derivation: string;
  readonly source: DatasetPin["source"];
  readonly contamination: ContaminationDisclosure;
  /** The upstream canary string, when the seed embeds one (kept out of the frozen rows). */
  readonly canary: string | null;
}

/** A pinned non-instance model-layer asset (the MMLU-Pro few-shot examples). */
export interface ModelAssetPin {
  readonly path: string;
  readonly sha256: string;
  readonly description: string;
}

/** One pinned file in `datasets/pins.json`. */
export interface DatasetPin {
  readonly task_type: TaskType;
  readonly seed: string;
  readonly path: string;
  readonly instances: number;
  readonly sha256: string;
  readonly license: string;
  readonly attribution: string;
  readonly derivation: string;
  readonly source: {
    readonly url: string;
    readonly revision: string;
    readonly license: string;
    readonly sha256: string | null;
  };
}

export interface DatasetPins {
  readonly format_version: number;
  readonly generated_at: string;
  readonly fetch_script: string;
  readonly verifier_params: Readonly<Record<VerifierName, Readonly<Record<string, unknown>>>>;
  readonly datasets: readonly DatasetPin[];
  readonly model_datasets: readonly ModelDatasetPin[];
  readonly model_assets: readonly ModelAssetPin[];
  readonly agentic_images: {
    readonly digest_status: "pinned" | "unpinned";
    readonly note: string;
  };
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function datasetDir(root = "datasets"): string {
  return root;
}

/**
 * Parse one `instances.jsonl` file. Blank lines are rejected: a frozen dataset
 * is machine-written, so a blank line means a broken freeze, not a quirk.
 */
export function parseModelInstanceFile(text: string): ModelInstance[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => JSON.parse(line) as ModelInstance);
}

export function loadModelInstanceFile(path: string): ModelInstance[] {
  return parseModelInstanceFile(readFileSync(path, "utf8"));
}

export function loadMmluProFewShot(path = "datasets/model/mmlu_pro/few-shot.json"): MmluProFewShot {
  return JSON.parse(readFileSync(path, "utf8")) as MmluProFewShot;
}

export function parseInstanceFile(text: string): TaskInstance[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => JSON.parse(line) as TaskInstance);
}

export function loadInstanceFile(path: string): TaskInstance[] {
  return parseInstanceFile(readFileSync(path, "utf8"));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function checkStringArray(
  value: unknown,
  field: string,
  errors: string[],
  allowEmpty = false,
): void {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    errors.push(`${field}: expected a non-empty array`);
    return;
  }
  value.forEach((item, i) => {
    if (!nonEmptyString(item)) errors.push(`${field}[${i}]: expected a non-empty string`);
  });
}

/**
 * Validate one Task Instance against its type's envelope. Returns human-readable
 * errors (empty = valid). Kept hand-rolled and dependency-free: the schema file
 * documents the same shape, and CI runs both this and the pins check.
 */
export function validateInstance(value: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(value)) return ["instance: expected an object"];

  if (!nonEmptyString(value["id"])) errors.push("id: expected a non-empty string");

  const taskType = value["task_type"];
  if (!TASK_TYPES.includes(taskType as TaskType)) {
    return [...errors, `task_type: expected one of ${TASK_TYPES.join(", ")}`];
  }
  const type = taskType as TaskType;

  const seed = value["seed"];
  if (!isRecord(seed)) {
    errors.push("seed: expected an object");
  } else {
    for (const field of ["name", "version", "license", "source_url"] as const) {
      if (!nonEmptyString(seed[field])) errors.push(`seed.${field}: expected a non-empty string`);
    }
  }

  const verifier = value["verifier"];
  const expectedVerifier = TASK_TYPE_VERIFIER[type];
  if (!isRecord(verifier)) {
    errors.push("verifier: expected an object");
  } else if (verifier["name"] !== expectedVerifier) {
    errors.push(`verifier.name: ${type} must use ${expectedVerifier}`);
  } else if (
    JSON.stringify(verifier["params"]) !== JSON.stringify(VERIFIER_PARAMS[expectedVerifier])
  ) {
    errors.push(`verifier.params: must match the pinned params for ${expectedVerifier} (ADR-0005)`);
  }

  if (value["difficulty"] !== null) {
    const difficulty = value["difficulty"];
    if (!isRecord(difficulty)) {
      errors.push("difficulty: expected null pre-calibration or a calibrated record");
    } else {
      const tier = difficulty["tier"];
      if (tier !== "easy" && tier !== "medium" && tier !== "hard") {
        errors.push(`difficulty.tier: expected easy|medium|hard`);
      }
      const rate = difficulty["baseline_pass_rate"];
      if (typeof rate !== "number" || rate < 0 || rate > 1) {
        errors.push("difficulty.baseline_pass_rate: expected a number in [0, 1]");
      }
      if (!nonEmptyString(difficulty["calibrated_at"])) {
        errors.push("difficulty.calibrated_at: expected a timestamp");
      }
    }
  }

  const contamination = value["contamination"];
  if (!isRecord(contamination)) {
    errors.push("contamination: expected an object");
  } else {
    if (contamination["disclosed"] !== true) errors.push("contamination.disclosed: must be true");
    if (!nonEmptyString(contamination["notes"]))
      errors.push("contamination.notes: expected a note");
  }

  const initial = value["initial_state"];
  const expected = value["expected_outcome"];
  if (!isRecord(initial)) errors.push("initial_state: expected an object");
  if (!isRecord(expected)) errors.push("expected_outcome: expected an object");
  if (!isRecord(initial) || !isRecord(expected)) return errors;

  if (type === "code_generation") {
    for (const field of ["prompt", "entry_point", "function_signature"] as const) {
      if (!nonEmptyString(initial[field]))
        errors.push(`initial_state.${field}: expected a non-empty string`);
    }
    if (typeof initial["test_setup_code"] !== "string") {
      errors.push("initial_state.test_setup_code: expected a string (may be empty)");
    }
    if (!Array.isArray(expected["tests"]) || expected["tests"].length !== 3) {
      errors.push("expected_outcome.tests: MBPP instances carry exactly 3 hidden tests (ADR-0005)");
    } else {
      expected["tests"].forEach((test, i) => {
        if (!nonEmptyString(test))
          errors.push(`expected_outcome.tests[${i}]: expected a non-empty string`);
      });
    }
    if (!nonEmptyString(expected["entry_point"])) {
      errors.push("expected_outcome.entry_point: expected a non-empty string");
    }
    if (!nonEmptyString(initial["test_setup_code"]) && initial["test_setup_code"] !== "") {
      errors.push("initial_state.test_setup_code: expected a string");
    }
  }

  if (type === "corpus_qa") {
    for (const field of ["passage", "question"] as const) {
      if (!nonEmptyString(initial[field]))
        errors.push(`initial_state.${field}: expected a non-empty string`);
    }
    checkStringArray(expected["answers"], "expected_outcome.answers", errors);
    if (!Array.isArray(expected["validated_answers"])) {
      errors.push("expected_outcome.validated_answers: expected an array (may be empty)");
    } else {
      expected["validated_answers"].forEach((answer, i) =>
        checkStringArray(answer, `expected_outcome.validated_answers[${i}]`, errors),
      );
    }
    checkStringArray(expected["answer_types"], "expected_outcome.answer_types", errors);
  }

  if (type === "structured_extraction") {
    if (!nonEmptyString(initial["document"])) {
      errors.push("initial_state.document: expected the document text");
    }
    checkStringArray(initial["keys"], "initial_state.keys", errors);
    const fields = expected["fields"];
    if (!isRecord(fields) || Object.keys(fields).length === 0) {
      errors.push("expected_outcome.fields: expected a non-empty key→value map");
    } else {
      for (const [key, fieldValue] of Object.entries(fields)) {
        if (!nonEmptyString(key)) errors.push("expected_outcome.fields: empty key");
        if (typeof fieldValue !== "string") {
          errors.push(`expected_outcome.fields.${key}: golden values are strings (ADR-0005)`);
        }
        if (Array.isArray(initial["keys"]) && !(initial["keys"] as unknown[]).includes(key)) {
          errors.push(`expected_outcome.fields.${key}: not listed in initial_state.keys`);
        }
      }
      if (Array.isArray(initial["keys"])) {
        for (const key of initial["keys"] as unknown[]) {
          if (typeof key === "string" && !(key in fields)) {
            errors.push(`initial_state.keys: ${key} has no golden value`);
          }
        }
      }
    }
  }

  if (type === "agentic_repo_task") {
    const image = initial["image"];
    if (!isRecord(image)) {
      errors.push("initial_state.image: expected an object");
    } else {
      const tags = image["tags"];
      const digests = image["digests"];
      if (!isRecord(tags) || !nonEmptyString(tags["x86_64"]) || !nonEmptyString(tags["arm64"])) {
        errors.push("initial_state.image.tags: expected x86_64 and arm64 image tags");
      }
      if (!isRecord(digests)) {
        errors.push("initial_state.image.digests: expected per-arch digests (null before pinning)");
      } else {
        for (const arch of ["x86_64", "arm64"] as const) {
          const digest = digests[arch];
          if (digest !== null && !/^sha256:[0-9a-f]{64}$/.test(String(digest))) {
            errors.push(`initial_state.image.digests.${arch}: expected sha256:<64 hex> or null`);
          }
        }
        const anyPinned = digests["x86_64"] !== null || digests["arm64"] !== null;
        const status = image["digest_status"];
        if (status === "pinned" && !anyPinned) {
          errors.push("initial_state.image.digest_status: pinned requires at least one digest");
        }
        if (status !== "pinned" && status !== "unpinned") {
          errors.push("initial_state.image.digest_status: expected pinned|unpinned");
        }
      }
    }
    for (const field of ["repo", "base_commit", "problem_statement"] as const) {
      if (!nonEmptyString(initial[field]))
        errors.push(`initial_state.${field}: expected a non-empty string`);
    }
    if (!nonEmptyString(expected["test_patch"])) {
      errors.push("expected_outcome.test_patch: expected the golden test patch");
    }
    checkStringArray(expected["fail_to_pass"], "expected_outcome.fail_to_pass", errors);
    // 6 Lite instances define no PASS_TO_PASS tests at all — empty is legal upstream data.
    checkStringArray(expected["pass_to_pass"], "expected_outcome.pass_to_pass", errors, true);
  }

  return errors;
}

const isAnswerLetter = (value: unknown, options: number): boolean =>
  typeof value === "string" && value.length === 1 && "ABCDEFGHIJ".slice(0, options).includes(value);

/**
 * Validate one Model Instance against its benchmark's envelope. Returns
 * human-readable errors (empty = valid). Model rows carry no verifier and no
 * difficulty: scoring is the benchmark's run-level job, not a task verdict.
 */
export function validateModelInstance(value: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(value)) return ["instance: expected an object"];

  if (!nonEmptyString(value["id"])) errors.push("id: expected a non-empty string");

  const benchmark = value["benchmark"];
  if (!MODEL_BENCHMARKS.includes(benchmark as ModelBenchmarkId)) {
    return [...errors, `benchmark: expected one of ${MODEL_BENCHMARKS.join(", ")}`];
  }

  const seed = value["seed"];
  if (!isRecord(seed)) {
    errors.push("seed: expected an object");
  } else {
    for (const field of ["name", "version", "license", "source_url"] as const) {
      if (!nonEmptyString(seed[field])) errors.push(`seed.${field}: expected a non-empty string`);
    }
  }

  const contamination = value["contamination"];
  if (!isRecord(contamination)) {
    errors.push("contamination: expected an object");
  } else {
    if (contamination["disclosed"] !== true) errors.push("contamination.disclosed: must be true");
    if (!nonEmptyString(contamination["notes"])) {
      errors.push("contamination.notes: expected a note");
    }
  }

  const input = value["input"];
  const target = value["target"];
  if (!isRecord(input)) errors.push("input: expected an object");
  if (!isRecord(target)) errors.push("target: expected an object");
  if (!isRecord(input) || !isRecord(target)) return errors;

  if (benchmark === "human_eval") {
    if (!nonEmptyString(input["prompt"])) {
      errors.push("input.prompt: expected the completion prompt");
    }
    if (!nonEmptyString(target["entry_point"])) {
      errors.push("target.entry_point: expected the canonical entry point");
    }
    if (typeof target["imports"] !== "string") {
      errors.push("target.imports: expected the test module's import lines (possibly empty)");
    }
    const checkBody = target["check_body"];
    if (!nonEmptyString(checkBody)) {
      errors.push("target.check_body: expected the check function's body");
    } else if (!checkBody.includes("assert")) {
      errors.push("target.check_body: expected at least one assert statement");
    }
    if (
      nonEmptyString(input["prompt"]) &&
      nonEmptyString(target["entry_point"]) &&
      !(input["prompt"] as string).includes(target["entry_point"] as string)
    ) {
      errors.push("target.entry_point: expected to appear in the prompt (the canonical def)");
    }
    return errors;
  }

  if (benchmark === "ifeval") {
    if (!nonEmptyString(input["prompt"])) {
      errors.push("input.prompt: expected the upstream prompt text");
    }
    const instructionIds = target["instruction_id_list"];
    if (!Array.isArray(instructionIds) || instructionIds.length === 0) {
      errors.push("target.instruction_id_list: expected a non-empty list of instruction ids");
    } else {
      instructionIds.forEach((id: unknown, index: number) => {
        if (!nonEmptyString(id))
          errors.push(`target.instruction_id_list[${index}]: expected a non-empty string`);
      });
    }
    const kwargs = target["kwargs"];
    if (!Array.isArray(kwargs)) {
      errors.push("target.kwargs: expected a list of kwarg objects");
    } else {
      if (Array.isArray(instructionIds) && kwargs.length !== (instructionIds as unknown[]).length) {
        errors.push(
          `target.kwargs: expected one kwarg object per instruction (${(instructionIds as unknown[]).length}), got ${kwargs.length}`,
        );
      }
      kwargs.forEach((kw: unknown, index: number) => {
        if (!isRecord(kw)) {
          errors.push(`target.kwargs[${index}]: expected an object`);
          return;
        }
        for (const [key, value] of Object.entries(kw)) {
          const legal =
            typeof value === "string" ||
            typeof value === "number" ||
            value === null ||
            (Array.isArray(value) && value.every((item) => typeof item === "string"));
          if (!legal) {
            errors.push(
              `target.kwargs[${index}].${key}: expected a string, integer, list of strings, or null`,
            );
          }
        }
      });
    }
    return errors;
  }

  // The MCQ envelopes (gpqa_diamond, mmlu_pro): question + options + answer letter.
  if (!nonEmptyString(input["question"])) {
    errors.push("input.question: expected the question text");
  }
  const options = input["options"];
  if (!Array.isArray(options) || options.length < 2) {
    errors.push("input.options: expected at least two options");
    return errors;
  }
  options.forEach((option: unknown, index: number) => {
    if (!nonEmptyString(option))
      errors.push(`input.options[${index}]: expected a non-empty string`);
  });

  if (benchmark === "gpqa_diamond") {
    if (options.length !== 4) {
      errors.push("input.options: GPQA-Diamond carries exactly 4 options");
    }
    if (!nonEmptyString(input["subdomain"])) {
      errors.push("input.subdomain: expected the GPQA subdomain");
    }
    if (!nonEmptyString(input["record_id"])) {
      errors.push("input.record_id: expected the upstream record id");
    }
    if (!isAnswerLetter(target["answer"], options.length)) {
      errors.push("target.answer: expected the correct option's letter (A–D)");
    }
  }

  if (benchmark === "mmlu_pro") {
    if (options.length > 10) {
      errors.push("input.options: MMLU-Pro carries at most 10 options");
    }
    if (!nonEmptyString(input["category"])) {
      errors.push("input.category: expected the MMLU-Pro category");
    }
    if (!nonEmptyString(input["source"])) {
      errors.push("input.source: expected the upstream src tag");
    }
    if (typeof input["question_id"] !== "number" || !Number.isInteger(input["question_id"])) {
      errors.push("input.question_id: expected an integer");
    }
    if (!isAnswerLetter(target["answer"], options.length)) {
      errors.push("target.answer: expected a letter within the option range");
    }
  }

  return errors;
}

export interface DatasetFileReport {
  readonly path: string;
  readonly taskType: TaskType | null;
  readonly instances: number;
  readonly sha256: string;
  readonly errors: readonly string[];
}

/** Validate one `instances.jsonl` file: envelope, ids, and `datasets/<type>/<seed>` placement. */
export function validateInstanceFile(path: string, root = "datasets"): DatasetFileReport {
  const text = readFileSync(path, "utf8");
  const relativePath = relative(root, path).split("\\").join("/");
  const [typeSegment] = relativePath.split("/");
  const taskType = TASK_TYPES.includes(typeSegment as TaskType) ? (typeSegment as TaskType) : null;
  const errors: string[] = [];
  let instances: TaskInstance[] = [];
  try {
    instances = parseInstanceFile(text);
  } catch (error) {
    errors.push(`parse: ${(error as Error).message}`);
  }
  if (taskType === null) errors.push(`path: expected datasets/<task_type>/<seed>/instances.jsonl`);
  if (instances.length === 0) errors.push("instances: expected at least one line");

  const seen = new Set<string>();
  instances.forEach((instance, line) => {
    for (const error of validateInstance(instance)) errors.push(`line ${line + 1}: ${error}`);
    if (seen.has(instance.id)) errors.push(`line ${line + 1}: duplicate id ${instance.id}`);
    seen.add(instance.id);
    if (taskType !== null && instance.task_type !== taskType) {
      errors.push(`line ${line + 1}: task_type ${instance.task_type} does not match directory`);
    }
  });

  return {
    path: relativePath,
    taskType,
    instances: instances.length,
    sha256: sha256Hex(text),
    errors,
  };
}

export function instanceFiles(root = "datasets"): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        // datasets/model is the model layer's tree (modelInstanceFiles), not a Task Type.
        if (dir === root && entry === MODEL_DIR) continue;
        walk(path);
      } else if (entry === "instances.jsonl") {
        found.push(path);
      }
    }
  };
  if (!existsSync(root)) return found;
  walk(root);
  return found.sort();
}

/** The model layer's frozen instance files (`datasets/model/<benchmark>/instances.jsonl`). */
export function modelInstanceFiles(root = "datasets"): string[] {
  const modelRoot = join(root, MODEL_DIR);
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (entry === "instances.jsonl") found.push(path);
    }
  };
  if (!existsSync(modelRoot)) return found;
  walk(modelRoot);
  return found.sort();
}

/** Directory segment for a model benchmark: `datasets/model/<benchmark>/`. */
export function modelBenchmarkFromPath(relativePath: string): ModelBenchmarkId | null {
  const segments = relativePath.split("/");
  if (segments[0] !== MODEL_DIR || segments.length < 3) return null;
  const candidate = segments[1];
  return MODEL_BENCHMARKS.includes(candidate as ModelBenchmarkId)
    ? (candidate as ModelBenchmarkId)
    : null;
}

export interface ModelDatasetFileReport {
  readonly path: string;
  readonly benchmark: ModelBenchmarkId | null;
  readonly instances: number;
  readonly sha256: string;
  readonly errors: readonly string[];
}

/** Validate one model-layer `instances.jsonl` file: envelope, ids, and benchmark placement. */
export function validateModelInstanceFile(path: string, root = "datasets"): ModelDatasetFileReport {
  const text = readFileSync(path, "utf8");
  const relativePath = relative(root, path).split("\\").join("/");
  const benchmark = modelBenchmarkFromPath(relativePath);
  const errors: string[] = [];
  let instances: ModelInstance[] = [];
  try {
    instances = parseModelInstanceFile(text);
  } catch (error) {
    errors.push(`parse: ${(error as Error).message}`);
  }
  if (benchmark === null) {
    errors.push(`path: expected datasets/${MODEL_DIR}/<benchmark>/instances.jsonl`);
  }
  if (instances.length === 0) errors.push("instances: expected at least one line");

  const seen = new Set<string>();
  instances.forEach((instance, line) => {
    for (const error of validateModelInstance(instance)) errors.push(`line ${line + 1}: ${error}`);
    if (seen.has(instance.id)) errors.push(`line ${line + 1}: duplicate id ${instance.id}`);
    seen.add(instance.id);
    if (benchmark !== null && instance.benchmark !== benchmark) {
      errors.push(`line ${line + 1}: benchmark ${instance.benchmark} does not match directory`);
    }
  });

  return {
    path: relativePath,
    benchmark,
    instances: instances.length,
    sha256: sha256Hex(text),
    errors,
  };
}

/**
 * The model layer's CI gate: every vendored model instance file validates and
 * matches its pin; every non-vendored (fetched-at-run-time) pin is checked
 * against its cache file when that file is present, and skipped when it is not
 * (a cold checkout has no gated fetch). Pinned non-instance assets (the
 * MMLU-Pro few-shot examples) must match their sha256. Returns errors.
 */
export function validateModelDatasetTree(root = "datasets", pins: DatasetPins | null): string[] {
  const errors: string[] = [];
  const modelPins = pins?.model_datasets ?? [];
  if (modelPins.length === 0) return [`${root}/pins.json: model_datasets is empty`];
  if (!existsSync(join(root, "schema", "model-instance.schema.json"))) {
    errors.push(`${root}/schema/model-instance.schema.json: missing`);
  }

  const vendoredPins = new Map<string, ModelDatasetPin>();
  for (const pin of modelPins) {
    if (pin.vendored) vendoredPins.set(pin.path, pin);
  }

  // Vendored pins must match a file on disk, byte for byte.
  for (const file of modelInstanceFiles(root)) {
    const report = validateModelInstanceFile(file, root);
    const datasetPath = `${root}/${report.path}`;
    for (const error of report.errors) errors.push(`${report.path}: ${error}`);
    const pin = vendoredPins.get(datasetPath);
    if (!pin) {
      errors.push(`${report.path}: missing from pins.json model_datasets`);
      continue;
    }
    checkModelPin(pin, report, errors);
  }
  const onDisk = new Set(
    modelInstanceFiles(root).map((file) => `${root}/${relative(root, file).split("\\").join("/")}`),
  );
  for (const path of vendoredPins.keys()) {
    if (!onDisk.has(path)) errors.push(`${path}: pinned as vendored but file is missing`);
  }

  // Fetched-at-run-time pins are validated only when their cache file exists.
  for (const pin of modelPins) {
    if (pin.vendored) continue;
    if (!existsSync(pin.path)) continue;
    const text = readFileSync(pin.path, "utf8");
    let instances: ModelInstance[] = [];
    try {
      instances = parseModelInstanceFile(text);
    } catch (error) {
      errors.push(`${pin.path}: ${(error as Error).message}`);
      continue;
    }
    checkModelPin(
      pin,
      {
        path: pin.path,
        benchmark: pin.benchmark,
        instances: instances.length,
        sha256: sha256Hex(text),
        errors: instances.flatMap((instance) => validateModelInstance(instance)),
      },
      errors,
    );
  }

  for (const asset of pins?.model_assets ?? []) {
    if (!existsSync(asset.path)) {
      errors.push(`${asset.path}: pinned in pins.json but file is missing`);
      continue;
    }
    if (sha256Hex(readFileSync(asset.path)) !== asset.sha256) {
      errors.push(`${asset.path}: sha256 mismatch against pins.json`);
    }
    if (!nonEmptyString(asset.description)) errors.push(`${asset.path}: description is required`);
  }

  return errors;
}

function checkModelPin(
  pin: ModelDatasetPin,
  report: ModelDatasetFileReport,
  errors: string[],
): void {
  if (pin.sha256 !== report.sha256) {
    errors.push(`${report.path}: sha256 mismatch (pins ${pin.sha256}, file ${report.sha256})`);
  }
  if (pin.instances !== report.instances) {
    errors.push(
      `${report.path}: instance count mismatch (pins ${pin.instances}, file ${report.instances})`,
    );
  }
  if (report.benchmark !== null && pin.benchmark !== report.benchmark) {
    errors.push(`${report.path}: pins benchmark ${pin.benchmark} does not match directory`);
  }
  for (const error of report.errors) {
    if (!errors.includes(error)) errors.push(`${report.path}: ${error}`);
  }
  if (!nonEmptyString(pin.license)) errors.push(`${report.path}: pins license is required`);
  if (!nonEmptyString(pin.attribution)) {
    errors.push(`${report.path}: pins attribution is required`);
  }
  if (!nonEmptyString(pin.derivation)) errors.push(`${report.path}: pins derivation is required`);
  if (pin.contamination?.disclosed !== true) {
    errors.push(`${report.path}: pins contamination must be disclosed`);
  }
  if (pin.canary !== null && typeof pin.canary !== "string") {
    errors.push(`${report.path}: pins canary must be a string or null`);
  }
}

export function loadPins(root = "datasets"): DatasetPins {
  return JSON.parse(readFileSync(join(root, "pins.json"), "utf8")) as DatasetPins;
}

/**
 * The CI gate: every instance file validates, `datasets/pins.json` covers every
 * file with the right sha256, and the schema file is present. Returns errors.
 */
export function validateDatasetTree(root = "datasets"): string[] {
  const errors: string[] = [];
  const files = instanceFiles(root);
  if (files.length === 0) return [`${root}: no instances.jsonl files found`];

  const schemaPath = join(root, "schema", "task-instance.schema.json");
  if (!existsSync(schemaPath)) errors.push(`${schemaPath}: missing`);

  let pins: DatasetPins | null = null;
  try {
    pins = loadPins(root);
  } catch (error) {
    errors.push(`${root}/pins.json: ${(error as Error).message}`);
  }

  const pinned = new Map<string, DatasetPin>();
  if (pins) {
    if (pins.format_version !== 1) errors.push("pins.format_version: expected 1");
    for (const pin of pins.datasets) pinned.set(pin.path, pin);
    for (const [name, params] of Object.entries(VERIFIER_PARAMS)) {
      if (JSON.stringify(pins.verifier_params[name as VerifierName]) !== JSON.stringify(params)) {
        errors.push(`pins.verifier_params.${name}: out of date with ADR-0005`);
      }
    }
  }

  for (const file of files) {
    const report = validateInstanceFile(file, root);
    const datasetPath = `${root}/${report.path}`;
    for (const error of report.errors) errors.push(`${report.path}: ${error}`);
    if (!pins) continue;
    const pin = pinned.get(datasetPath);
    if (!pin) {
      errors.push(`${report.path}: missing from pins.json`);
      continue;
    }
    if (pin.sha256 !== report.sha256) {
      errors.push(`${report.path}: sha256 mismatch (pins ${pin.sha256}, file ${report.sha256})`);
    }
    if (pin.instances !== report.instances) {
      errors.push(
        `${report.path}: instance count mismatch (pins ${pin.instances}, file ${report.instances})`,
      );
    }
    if (report.taskType !== null && pin.task_type !== report.taskType) {
      errors.push(`${report.path}: pins task_type ${pin.task_type} does not match directory`);
    }
    if (!nonEmptyString(pin.license)) errors.push(`${report.path}: pins license is required`);
    if (!nonEmptyString(pin.attribution))
      errors.push(`${report.path}: pins attribution is required`);
  }

  const onDisk = new Set(
    files.map((file) => `${root}/${relative(root, file).split("\\").join("/")}`),
  );
  for (const path of pinned.keys()) {
    if (!onDisk.has(path)) errors.push(`${path}: pinned in pins.json but file is missing`);
  }

  // The model layer's tree is part of the same gate: one command validates the
  // whole frozen dataset, task and model alike.
  errors.push(...validateModelDatasetTree(root, pins));

  return errors;
}
