import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "bun:test";
import { AttemptLedger } from "../../core/attempts";
import { getBenchmark } from "../../core/registry";
import { runBenchmark } from "../../core/runner";
import type {
  AttemptRawCall,
  AttemptRecord,
  AttemptVerification,
  GenerateCall,
  GenerateResult,
  OutcomeRow,
  Usage,
} from "../../core/types";
import type { CodegenInstance } from "../../core/datasets";
import type { CodeTestResult, CodeTestRun, CodeTestRunner } from "../../core/verifiers";
import {
  CODEGEN_BENCHMARK_ID,
  CODEGEN_PROMPT_TEMPLATE,
  createCodegenBenchmark,
  registerCodegenBenchmark,
  renderCodegenPrompt,
} from "./codegen";

const USAGE: Usage = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  reasoningTokens: 0,
};

const fixtureInstance = (
  id: string,
  tier: string | null,
  overrides?: Partial<CodegenInstance>,
): CodegenInstance => ({
  id,
  task_type: "code_generation",
  seed: {
    name: "mbpp",
    version: "test",
    license: "Apache-2.0",
    source_url: "https://example.com/mbpp",
  },
  initial_state: {
    prompt:
      "Write a python function to remove first and last occurrence of a given character from the string.",
    entry_point: "remove_Occ",
    function_signature: "def remove_Occ(s,ch)",
    test_setup_code: "",
  },
  expected_outcome: {
    tests: [
      'assert remove_Occ("hello","l") == "heo"',
      'assert remove_Occ("abcda","a") == "bcd"',
      'assert remove_Occ("PHP","P") == "H"',
    ],
    entry_point: "remove_Occ",
  },
  verifier: {
    name: "mbpp_unit_tests",
    params: { image: "pinned-image", network: false, per_test_timeout_s: 10, total_timeout_s: 30 },
  },
  difficulty:
    tier === null
      ? null
      : { tier: tier as "easy", baseline_pass_rate: 0.9, calibrated_at: "2026-01-01" },
  contamination: { disclosed: true, notes: "public dataset" },
  ...overrides,
});

/** A single-shot stub resolver: records the call, writes one standalone attempt row. */
class StubResolver {
  readonly calls: GenerateCall[] = [];
  readonly #ledger: AttemptLedger;
  readonly #contentFor: (call: GenerateCall) => string;

  constructor(ledger: AttemptLedger, contentFor: (call: GenerateCall) => string) {
    this.#ledger = ledger;
    this.#contentFor = contentFor;
  }

  providerFor(): string {
    return "stub";
  }

  async generate(call: GenerateCall): Promise<GenerateResult> {
    this.calls.push(call);
    const content = this.#contentFor(call);
    const rawCall: AttemptRawCall = {
      traceId: `trace-${call.instanceId}-${call.epoch}`,
      status: "ok",
      generationId: `gen-${call.instanceId}-${call.epoch}`,
      usage: USAGE,
      latencyMs: 10,
      cfRay: null,
      xRequestId: null,
      settledGeneration: null,
      error: null,
    };
    this.#ledger.recordStandalone(
      {
        runId: call.runId,
        benchmarkId: call.benchmarkId,
        model: call.model,
        instanceId: call.instanceId,
        epoch: call.epoch,
      },
      rawCall,
      content,
    );
    return {
      content,
      usage: USAGE,
      finishReason: "stop",
      latencyMs: 10,
      providerResponseId: rawCall.generationId,
      traceId: rawCall.traceId,
      taskId: null,
      costAttribution: null,
      toolCalls: [],
    };
  }
}

/** Fake code-test runner scripting outcomes per test index; records what it saw. */
function fakeRunner(
  scripted: readonly CodeTestResult["outcome"][],
): CodeTestRunner & { runs: CodeTestRun[]; prepared: string[] } {
  const runs: CodeTestRun[] = [];
  const prepared: string[] = [];
  return {
    runs,
    prepared,
    prepare(image: string): Promise<void> {
      prepared.push(image);
      return Promise.resolve();
    },
    runTest(run: CodeTestRun): Promise<CodeTestResult> {
      runs.push(run);
      const outcome = scripted[runs.length - 1] ?? "error";
      return Promise.resolve({
        outcome,
        message: outcome === "passed" ? null : `${outcome} at ${runs.length}`,
      });
    },
  };
}

const SOLUTION = "def remove_Occ(s,ch):\n    return s";

let datasetRoot: string;
let cleanupDir: string | null = null;

beforeAll(async () => {
  cleanupDir = await mkdtemp(path.join(tmpdir(), "codegen-bench-"));
  datasetRoot = cleanupDir;
  await mkdir(path.join(datasetRoot, "code_generation/mbpp-test"), { recursive: true });
  await mkdir(path.join(datasetRoot, "code_generation/mbpp-single"), { recursive: true });
  await mkdir(path.join(datasetRoot, "code_generation/broken"), { recursive: true });
  await mkdir(path.join(datasetRoot, "code_generation/two-images"), { recursive: true });
  const instances = [
    fixtureInstance("mbpp-test-11", null),
    fixtureInstance("mbpp-test-12", "easy"),
  ];
  await writeFile(
    path.join(datasetRoot, "code_generation/mbpp-test/instances.jsonl"),
    `${instances.map((instance) => JSON.stringify(instance)).join("\n")}\n`,
  );
  // A single-instance file: verification tests script per-test outcomes, which
  // interleaves nondeterministically across concurrent instances.
  await writeFile(
    path.join(datasetRoot, "code_generation/mbpp-single/instances.jsonl"),
    `${JSON.stringify(fixtureInstance("mbpp-test-11", null))}\n`,
  );
  await writeFile(
    path.join(datasetRoot, "code_generation/broken/instances.jsonl"),
    `${JSON.stringify({ id: "x", task_type: "corpus_qa", initial_state: {} })}\n`,
  );
  // Two instances whose verifier pointers name different images: preflight
  // prepares each distinct image once.
  const withImage = (id: string, image: string): CodegenInstance => ({
    ...fixtureInstance(id, null),
    verifier: {
      name: "mbpp_unit_tests",
      params: { image, network: false, per_test_timeout_s: 10, total_timeout_s: 30 },
    },
  });
  await writeFile(
    path.join(datasetRoot, "code_generation/two-images/instances.jsonl"),
    `${[withImage("mbpp-test-11", "image-a"), withImage("mbpp-test-12", "image-b")]
      .map((instance) => JSON.stringify(instance))
      .join("\n")}\n`,
  );
});

afterAll(async () => {
  if (cleanupDir !== null) await rm(cleanupDir, { recursive: true, force: true });
});

describe("renderCodegenPrompt", () => {
  test("prompt + signature + the function-only instruction; no setup section when test_setup_code is empty", () => {
    const prompt = renderCodegenPrompt(fixtureInstance("mbpp-test-11", null));
    expect(prompt).toContain(
      "Write a python function to remove first and last occurrence of a given character from the string.",
    );
    expect(prompt).toContain("def remove_Occ(s,ch)");
    expect(prompt).toContain("complete function definition and nothing else");
    expect(prompt).not.toContain("setup code");
    expect(prompt.endsWith("no commentary.")).toBe(true);
  });

  test("non-empty test_setup_code renders as a setup section", () => {
    const instance = fixtureInstance("mbpp-test-367", null, {
      initial_state: {
        prompt: "Write a function to check if a binary tree is balanced or not.",
        entry_point: "is_tree_balanced",
        function_signature: "def is_tree_balanced(root)",
        test_setup_code: "root = Node(1)\nroot.left = Node(2)\n",
      },
    });
    const prompt = renderCodegenPrompt(instance);
    expect(prompt).toContain("The hidden tests run after this setup code:");
    expect(prompt).toContain("root = Node(1)\nroot.left = Node(2)");
    expect(prompt.indexOf("def is_tree_balanced(root)")).toBeLessThan(
      prompt.indexOf("root = Node(1)"),
    );
    expect(prompt.endsWith("no commentary.")).toBe(true);
  });

  test("same source row, same prompt — rendering is deterministic and mutation-free", () => {
    const instance = fixtureInstance("mbpp-test-11", null);
    expect(renderCodegenPrompt(instance)).toBe(renderCodegenPrompt(instance));
    expect(instance.initial_state.prompt).toContain("remove first and last occurrence");
  });

  test("the prompt template is exported verbatim for the config snapshot", () => {
    expect(CODEGEN_PROMPT_TEMPLATE).toContain("{prompt}");
    expect(CODEGEN_PROMPT_TEMPLATE).toContain("{function_signature}");
    expect(CODEGEN_PROMPT_TEMPLATE).toContain("{test_setup_section}");
  });
});

describe("code_generation_mbpp — instance mapping and outcome wiring", () => {
  test("one single-shot tool-free generate() per epoch; the raw model text is the attempt's output", async () => {
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const resolver = new StubResolver(ledger, () => SOLUTION);
    const benchmark = createCodegenBenchmark({ datasetRoot, codeTestRunner: fakeRunner([]) });
    const outcomes: OutcomeRow[] = [];

    const result = await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-codegen",
      epochs: 2,
      onOutcome: (row) => outcomes.push(row),
    });

    expect(result.status).toBe("completed");
    // Two epochs × two instances, one generate each.
    expect(resolver.calls).toHaveLength(4);
    expect(outcomes).toHaveLength(4);
    expect(outcomes[0]!.status).toBe("ok");
    expect(outcomes[0]!.content).toBe(SOLUTION);

    // Rows go through the resolver/artifact path exactly as the model layer does.
    expect(rows).toHaveLength(4);
    expect(rows[0]!.benchmarkId).toBe(CODEGEN_BENCHMARK_ID);
    expect(rows[0]!.output).toBe(SOLUTION);
    expect(rows[0]!.stopReason).toBeNull();
    expect(rows[0]!.toolCalls).toEqual([]);
    expect(rows[0]!.sandboxSpec).toBeNull();
  });

  test("generate() receives no tools and the rendered prompt as a user message", async () => {
    const ledger = new AttemptLedger();
    const resolver = new StubResolver(ledger, () => SOLUTION);
    const benchmark = createCodegenBenchmark({ datasetRoot, codeTestRunner: fakeRunner([]) });
    await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-codegen",
      epochs: 1,
    });
    expect(resolver.calls).toHaveLength(2);
    for (const call of resolver.calls) {
      expect(call.tools).toBeUndefined();
      expect(call.messages).toHaveLength(1);
      expect(call.messages[0]!.role).toBe("user");
      expect(call.messages[0]!.content).toContain("def remove_Occ(s,ch)");
      expect(call.messages[0]!.content).toContain("complete function definition and nothing else");
    }
  });

  test("loadInstances maps the frozen dataset file; instanceTiers exposes difficulty tiers (nulls excluded)", async () => {
    const benchmark = createCodegenBenchmark({ datasetRoot });
    const instances = await benchmark.loadInstances();
    expect(instances.map((instance) => instance.id)).toEqual(["mbpp-test-11", "mbpp-test-12"]);

    const tiers = await benchmark.instanceTiers!();
    expect(tiers.get("mbpp-test-12")).toBe("easy");
    expect(tiers.has("mbpp-test-11")).toBe(false);
  });

  test("a dataset file with wrong-type instances refuses loudly", async () => {
    const benchmark = createCodegenBenchmark({
      datasetRoot,
      datasetPath: "code_generation/broken/instances.jsonl",
    });
    await expect(benchmark.loadInstances()).rejects.toThrow("code_generation");
  });

  test("taskConfiguration pins the prompt template and dataset path", () => {
    const benchmark = createCodegenBenchmark({ datasetRoot });
    const config = benchmark.taskConfiguration as {
      promptTemplate: string;
      setupSectionTemplate: string;
      dataset: string;
    };
    expect(config.promptTemplate).toContain("{prompt}");
    expect(config.setupSectionTemplate).toContain("{test_setup_code}");
    expect(config.dataset).toBe("code_generation/mbpp-test/instances.jsonl");
  });
});

describe("code_generation_mbpp — the verification seam", () => {
  test("hidden tests run through the Evaluation Engine's mbpp_unit_tests verifier; the verdict persists", async () => {
    const runner = fakeRunner(["passed", "passed", "passed"]);
    const ledger = new AttemptLedger();
    const resolver = new StubResolver(ledger, () => SOLUTION);
    const benchmark = createCodegenBenchmark({
      datasetRoot,
      datasetPath: "code_generation/mbpp-single/instances.jsonl",
      codeTestRunner: runner,
    });
    const outcomes: OutcomeRow[] = [];
    const verdicts: AttemptVerification[] = [];

    await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-codegen-verify",
      epochs: 1,
      onOutcome: (row) => outcomes.push(row),
      onVerification: (_row, verification) => verdicts.push(verification),
    });

    // The recorded outcome verifies — 1 instance × 1 epoch.
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.verifier).toBe("mbpp_unit_tests");
    expect(verdicts[0]!.gate).toBe(true);
    expect(verdicts[0]!.score).toBe(1);

    // The pinned sandbox params ride the instance, not the benchmark.
    expect(runner.prepared).toEqual(["pinned-image"]);
    expect(runner.runs).toHaveLength(3);
    expect(runner.runs[0]!.image).toBe("pinned-image");
    expect(runner.runs[0]!.networkOff).toBe(true);
  });

  test("partial passes score progress: score = passed/3, gate fails", async () => {
    const runner = fakeRunner(["passed", "failed", "error"]);
    const ledger = new AttemptLedger();
    const resolver = new StubResolver(ledger, () => SOLUTION);
    const benchmark = createCodegenBenchmark({
      datasetRoot,
      datasetPath: "code_generation/mbpp-single/instances.jsonl",
      codeTestRunner: runner,
    });
    const verdicts: AttemptVerification[] = [];

    await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-codegen-partial",
      epochs: 1,
      onVerification: (_row, verification) => verdicts.push(verification),
    });

    expect(verdicts[0]!.gate).toBe(false);
    expect(verdicts[0]!.score).toBeCloseTo(1 / 3, 12);
    const detail = verdicts[0]!.detail as { passed: number; perTest: { outcome: string }[] };
    expect(detail.passed).toBe(1);
    expect(detail.perTest.map((entry) => entry.outcome)).toEqual(["passed", "failed", "error"]);
  });

  test("a transport-failed outcome (null content) still verifies as score 0, gate fail", async () => {
    // Transport failures surface as the runner's dead-attempt outcome: content
    // is null, and ADR-0005's failure policy verifies it as score 0 / gate
    // fail — never throws, never drops the row.
    const runner = fakeRunner([]);
    const benchmark = createCodegenBenchmark({ datasetRoot, codeTestRunner: runner });
    const instance = fixtureInstance("mbpp-test-11", null);
    const verdict = await benchmark.verifyOutcome!(instance, {
      status: "transport-failed",
      content: null,
      usage: null,
      latencyMs: null,
      providerResponseId: null,
    });
    expect(verdict).not.toBeNull();
    expect(verdict!.verifier).toBe("mbpp_unit_tests");
    expect(verdict!.gate).toBe(false);
    expect(verdict!.score).toBe(0);
    expect(runner.runs).toHaveLength(0);
  });
});

describe("code_generation_mbpp — preflight: the verifier's preconditions before any spend", () => {
  test("makes every image the split's verifier pointers name local, once each", async () => {
    const runner = fakeRunner([]);
    const benchmark = createCodegenBenchmark({
      datasetRoot,
      datasetPath: "code_generation/two-images/instances.jsonl",
      codeTestRunner: runner,
    });
    await benchmark.preflight!();
    expect(runner.prepared).toEqual(["image-a", "image-b"]);
    expect(runner.runs).toHaveLength(0);
  });

  test("a runner with nothing to prepare preflights cleanly", async () => {
    const benchmark = createCodegenBenchmark({
      datasetRoot,
      codeTestRunner: { runTest: () => Promise.resolve({ outcome: "passed", message: null }) },
    });
    await expect(benchmark.preflight!()).resolves.toBeUndefined();
  });

  test("an unusable verifier image refuses through preflight — before any attempt exists", async () => {
    const runner: CodeTestRunner = {
      prepare: () =>
        Promise.reject(new Error("docker pull pinned-image failed (exit 1): manifest unknown")),
      runTest: () => {
        throw new Error("no test may run when the image is unusable");
      },
    };
    const benchmark = createCodegenBenchmark({ datasetRoot, codeTestRunner: runner });
    await expect(benchmark.preflight!()).rejects.toThrow("manifest unknown");
  });

  test("a wrong-type dataset refuses through preflight too — the same frozen file, before spend", async () => {
    const benchmark = createCodegenBenchmark({
      datasetRoot,
      datasetPath: "code_generation/broken/instances.jsonl",
      codeTestRunner: fakeRunner([]),
    });
    await expect(benchmark.preflight!()).rejects.toThrow("code_generation");
  });
});

describe("registration", () => {
  test("registerCodegenBenchmark registers the task-layer id with the calibration defaults", () => {
    registerCodegenBenchmark({ datasetRoot });
    const benchmark = getBenchmark(CODEGEN_BENCHMARK_ID);
    expect(benchmark).toBeDefined();
    expect(benchmark!.meta.layer).toBe("task");
    expect(benchmark!.meta.defaultEpochs).toBe(3);
    expect(benchmark!.meta.temperature).toBe(0);
  });
});
