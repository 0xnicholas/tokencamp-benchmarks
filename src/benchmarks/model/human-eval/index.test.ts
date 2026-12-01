import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { HumanEvalInstance } from "../../../core/datasets";
import { runBenchmark } from "../../../core/runner";
import {
  extractCode,
  type CodeTestResult,
  type CodeTestRun,
  type CodeTestRunner,
} from "../../../core/verifiers";
import type { OutcomeRow } from "../../../core/types";
import { makeStubResolver } from "../testing";
import {
  HUMAN_EVAL_BENCHMARK_ID,
  HUMAN_EVAL_EXECUTION,
  HUMAN_EVAL_PROMPT_TEMPLATE,
  composeHumanEvalTest,
  createHumanEvalBenchmark,
  renderHumanEvalPrompt,
  renderHumanEvalSubmission,
} from "./index";

// ---------------------------------------------------------------- fixtures

/** HumanEval/0's real frozen row shape — prompt and tests verbatim upstream. */
const HAS_CLOSE_ELEMENTS: HumanEvalInstance = {
  id: "human_eval-0",
  benchmark: "human_eval",
  seed: {
    name: "human-eval",
    version: "openai/human-eval@b9453e8f1865df0a0057a1383767caa400acfbcf",
    license: "MIT",
    source_url:
      "https://github.com/openai/human-eval/tree/b9453e8f1865df0a0057a1383767caa400acfbcf",
  },
  input: {
    prompt:
      'from typing import List\n\n\ndef has_close_elements(numbers: List[float], threshold: float) -> bool:\n    """ Check if in given list of numbers, are any two numbers closer to each other than\n    given threshold.\n    >>> has_close_elements([1.0, 2.0, 3.0], 0.5)\n    False\n    >>> has_close_elements([1.0, 2.8, 3.0, 4.0, 5.0, 2.0], 0.3)\n    True\n    """\n',
  },
  target: {
    entry_point: "has_close_elements",
    imports: "",
    check_body:
      "assert candidate([1.0, 2.0, 3.9, 4.0, 5.0, 2.2], 0.3) == True\nassert candidate([1.0, 2.0, 3.9, 4.0, 5.0, 2.2], 0.05) == False",
  },
  contamination: {
    disclosed: true,
    notes: "HumanEval (2021) is heavily present in training corpora. Disclosed, not mitigated.",
  },
};

/** A procedural check body (imports + seeded setup, shaped like HumanEval/32). */
const POLY_CHECK: HumanEvalInstance = {
  ...HAS_CLOSE_ELEMENTS,
  id: "human_eval-32",
  input: {
    prompt:
      'import math\n\n\ndef poly(coefficients: list, argument: float) -> float:\n    """ Evaluate polynomial with coefficients a1, a2, a3 at argument x. """\n',
  },
  target: {
    entry_point: "poly",
    imports: "import math\nimport random",
    check_body: "rng = random.Random(42)\nassert abs(poly([1, 2], 3) - 7) < 1e-4",
  },
};

const CORRECT_COMPLETION =
  "def has_close_elements(numbers: List[float], threshold: float) -> bool:\n    for i in range(len(numbers)):\n        for j in range(i + 1, len(numbers)):\n            if abs(numbers[i] - numbers[j]) < threshold:\n                return True\n    return False\n";

const WRONG_COMPLETION =
  "def has_close_elements(numbers: List[float], threshold: float) -> bool:\n    return False\n";

/**
 * The canonical HumanEval completion format: a body-only fragment, already
 * indented for the prompt's open def (the upstream dataset's own
 * `canonical_solution`).
 */
const BODY_ONLY_COMPLETION =
  "    for i in range(len(numbers)):\n        for j in range(i + 1, len(numbers)):\n            if abs(numbers[i] - numbers[j]) < threshold:\n                return True\n    return False";

/** A stub code-test runner: verdicts decided by the submitted text, calls counted. */
function makeStubRunner(decide: (run: CodeTestRun) => CodeTestResult["outcome"] = () => "passed"): {
  runner: CodeTestRunner;
  runs: CodeTestRun[];
} {
  const runs: CodeTestRun[] = [];
  return {
    runs,
    runner: {
      async runTest(run: CodeTestRun) {
        runs.push(run);
        const outcome = decide(run);
        return { outcome, message: outcome === "passed" ? null : `${outcome} under stub` };
      },
    },
  };
}

/** Rebuilds the driver's three embedded chunks (the driver base64-encodes them). */
function decodeDriverChunks(script: string): string {
  return [...script.matchAll(/b64decode\("([A-Za-z0-9+/=]+)"\)/g)]
    .map((match) => Buffer.from(match[1]!, "base64").toString("utf8"))
    .join("\n---chunk---\n");
}

// ---------------------------------------------------------------- the seam tests

describe("human_eval prompt and composition", () => {
  test("the prompt is the canonical completion style: frozen prompt + the complete-function-only rule", () => {
    const rendered = renderHumanEvalPrompt(HAS_CLOSE_ELEMENTS);
    expect(rendered).toContain(HAS_CLOSE_ELEMENTS.input.prompt);
    expect(rendered).toContain("complete function definition");
    expect(rendered.endsWith(HAS_CLOSE_ELEMENTS.input.prompt)).toBe(false);
    // deterministic: same row, same prompt
    expect(renderHumanEvalPrompt(HAS_CLOSE_ELEMENTS)).toBe(rendered);
    // the template is pinned verbatim so a wording change moves the configHash
    expect(HUMAN_EVAL_PROMPT_TEMPLATE).toContain("{prompt}");
  });

  test("submission composition reuses extractCode — one fence stripped, prose dropped", () => {
    // the reuse path (ticket #29: no second extraction): fenced completion
    const fenced = "```python\n" + CORRECT_COMPLETION + "```\nSome trailing prose.";
    const { code, mode } = extractCode(fenced);
    expect(mode).toBe("fenced");
    expect(renderHumanEvalSubmission(HAS_CLOSE_ELEMENTS, fenced)).toBe(
      HAS_CLOSE_ELEMENTS.input.prompt + code,
    );
    // verbatim output runs through the same reuse path, so the submission is
    // the official prompt + completion module
    expect(renderHumanEvalSubmission(HAS_CLOSE_ELEMENTS, CORRECT_COMPLETION)).toBe(
      HAS_CLOSE_ELEMENTS.input.prompt + CORRECT_COMPLETION.trimEnd(),
    );
  });

  test("a body-only completion keeps its indentation — the canonical HumanEval format", () => {
    // The upstream dataset's canonical_solution and example solutions are
    // body-only fragments appended under the prompt's open docstring. MBPP's
    // leading trim turned every one of the 164 reference solutions into an
    // IndentationError, so the submission path preserves indentation (#29
    // wrap-up).
    expect(renderHumanEvalSubmission(HAS_CLOSE_ELEMENTS, BODY_ONLY_COMPLETION)).toBe(
      HAS_CLOSE_ELEMENTS.input.prompt + BODY_ONLY_COMPLETION,
    );
    expect(
      renderHumanEvalSubmission(HAS_CLOSE_ELEMENTS, "```python\n" + BODY_ONLY_COMPLETION + "\n```"),
    ).toBe(HAS_CLOSE_ELEMENTS.input.prompt + BODY_ONLY_COMPLETION);
  });

  test("test composition rebuilds the official check program tail: def check + body + check(entry_point)", () => {
    expect(composeHumanEvalTest(HAS_CLOSE_ELEMENTS)).toBe(
      "def check(candidate):\n" +
        HAS_CLOSE_ELEMENTS.target.check_body
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n") +
        "\n\ncheck(has_close_elements)",
    );
    // procedural bodies compose the same way; imports ride the setup chunk
    expect(composeHumanEvalTest(POLY_CHECK)).toContain("check(poly)");
    expect(composeHumanEvalTest(POLY_CHECK)).toContain("    rng = random.Random(42)");
  });
});

describe("human_eval benchmark", () => {
  test("meta carries the settled run shape: defaultEpochs 1 @ temperature 0", () => {
    const benchmark = createHumanEvalBenchmark();
    expect(benchmark.meta.id).toBe(HUMAN_EVAL_BENCHMARK_ID);
    expect(benchmark.meta.layer).toBe("model");
    expect(benchmark.meta.defaultEpochs).toBe(1);
    expect(benchmark.meta.temperature).toBe(0);
  });

  test("runInstance makes one single-shot generate() with the rendered prompt", async () => {
    const { resolver, calls } = makeStubResolver({ contentFor: () => CORRECT_COMPLETION });
    const benchmark = createHumanEvalBenchmark({ instances: [HAS_CLOSE_ELEMENTS] });
    await benchmark.runInstance(HAS_CLOSE_ELEMENTS, {
      runId: "run",
      epoch: 0,
      model: "minimax/minimax-m3",
      temperature: 0,
      resolver,
      signal: new AbortController().signal,
    });
    expect(calls.length).toBe(1);
    expect(calls[0]!.temperature).toBe(0);
    expect(calls[0]!.benchmarkId).toBe("human_eval");
    expect(calls[0]!.messages).toEqual([
      { role: "user", content: renderHumanEvalPrompt(HAS_CLOSE_ELEMENTS) },
    ]);
  });

  test("preflight prepares the pinned image before anything is spent", async () => {
    const { runner, runs } = makeStubRunner();
    const prepared: string[] = [];
    const benchmark = createHumanEvalBenchmark({
      instances: [HAS_CLOSE_ELEMENTS],
      codeTestRunner: {
        ...runner,
        prepare: async (image: string) => {
          prepared.push(image);
        },
      },
    });
    await benchmark.preflight?.();
    expect(prepared).toEqual([HUMAN_EVAL_EXECUTION.image]);
    expect(runs.length).toBe(0);
  });

  test("scores run the sandbox per attempt at run level — attempt rows + pass@k", async () => {
    const { runner, runs } = makeStubRunner((run) =>
      decodeDriverChunks(run.script).includes("for i in range(len(numbers))") ? "passed" : "failed",
    );
    const { resolver } = makeStubResolver({
      contentFor: (call) =>
        call.instanceId === "human_eval-0" && call.epoch === 1
          ? CORRECT_COMPLETION
          : WRONG_COMPLETION,
    });
    const benchmark = createHumanEvalBenchmark({
      instances: [HAS_CLOSE_ELEMENTS, POLY_CHECK],
      codeTestRunner: runner,
    });
    const result = await runBenchmark({
      benchmark,
      resolver,
      model: "minimax/minimax-m3",
      runId: "run-human-eval",
      epochs: 2,
      concurrency: 4,
    });

    // every (instance, epoch) got an attempt row
    expect(result.rows.length).toBe(4);
    expect(result.rows.every((row: OutcomeRow) => row.benchmarkId === "human_eval")).toBe(true);
    expect(result.rows.every((row: OutcomeRow) => row.layer === "model")).toBe(true);

    // the sandbox executed once per attempt, each script the official composition
    expect(runs.length).toBe(4);
    for (const run of runs) {
      expect(run.image).toBe(HUMAN_EVAL_EXECUTION.image);
      expect(run.networkOff).toBe(true);
      expect(run.timeoutMs).toBe(HUMAN_EVAL_EXECUTION.timeoutS * 1000);
    }

    // pass@k over epochs per instance, averaged: human_eval-0 passes 1 of 2
    // epochs (0.5), human_eval-32 passes 0 of 2 (0.0) → pass@1 = 0.25;
    // pass@10/100 have n < k for every instance → null, not invented.
    expect(result.scores).not.toBeNull();
    const primary = result.scores!.primary!;
    expect(primary.value).toBeCloseTo(0.25, 12);
    expect(primary.weight).toBe(1);
    const entry = result.scores!.runLevel[0]!;
    expect(entry.name).toBe("human_eval");
    expect(entry.metrics["pass@1"]!.value).toBeCloseTo(0.25, 12);
    expect(entry.metrics["pass@10"]!.value).toBeNull();
    expect(entry.metrics["pass@100"]!.value).toBeNull();
    expect(entry.metrics.attempts!.value).toBe(4);
    expect(entry.metrics.instances!.value).toBe(2);
  });

  test("a transport-failed attempt is a failing epoch that never reaches the sandbox", async () => {
    const { runner, runs } = makeStubRunner();
    const benchmark = createHumanEvalBenchmark({
      instances: [HAS_CLOSE_ELEMENTS],
      codeTestRunner: runner,
    });
    const rows = [
      { instanceId: "human_eval-0", epoch: 1, content: null },
      { instanceId: "human_eval-0", epoch: 2, content: CORRECT_COMPLETION },
    ];
    const scores = await benchmark.runScoresAsync!(rows);
    const metrics = scores.runLevel[0]!.metrics;
    // n = 2 epochs (both rows exist), c = 1 passing → pass@1 = 0.5
    expect(metrics["pass@1"]!.value).toBeCloseTo(0.5, 12);
    expect(runs.length).toBe(1);
  });

  test("the sandbox executes once per distinct attempt, shared across scoring passes", async () => {
    const { runner, runs } = makeStubRunner();
    const benchmark = createHumanEvalBenchmark({
      instances: [HAS_CLOSE_ELEMENTS],
      codeTestRunner: runner,
    });
    const rows = [
      { instanceId: "human_eval-0", epoch: 0, content: CORRECT_COMPLETION },
      { instanceId: "human_eval-0", epoch: 0, content: CORRECT_COMPLETION },
    ];
    await benchmark.runScoresAsync!(rows);
    await benchmark.runScoresAsync!(rows);
    // one distinct attempt content → one execution, shared across rows and passes
    expect(runs.length).toBe(1);
  });

  test("empty rows score the empty-tally convention: primary 0, every pass@k null", async () => {
    const { runner, runs } = makeStubRunner();
    const benchmark = createHumanEvalBenchmark({
      instances: [HAS_CLOSE_ELEMENTS],
      codeTestRunner: runner,
    });
    const scores = await benchmark.runScoresAsync!([]);
    expect(scores.primary!.value).toBe(0);
    expect(scores.runLevel[0]!.metrics["pass@1"]!.value).toBeNull();
    expect(scores.runLevel[0]!.metrics.attempts!.value).toBe(0);
    expect(runs.length).toBe(0);
  });
});

describe("human_eval dataset and integration", () => {
  const DATASET = "datasets/model/human_eval/instances.jsonl";

  test("the frozen dataset exists with 164 instances and no vendored reference solutions", () => {
    expect(existsSync(DATASET)).toBe(true);
    const rows = readFileSync(DATASET, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as HumanEvalInstance);
    expect(rows.length).toBe(164);
    expect(rows[0]!.id).toBe("human_eval-0");
    expect(rows[163]!.id).toBe("human_eval-163");
    for (const row of rows) {
      const text = JSON.stringify(row);
      expect(text).not.toContain("canonical_solution");
      expect(row.contamination.disclosed).toBe(true);
      expect(row.target.check_body.length).toBeGreaterThan(0);
      expect(row.input.prompt.endsWith("\n")).toBe(true);
    }
  });

  test("one real HumanEval problem through the driver end-to-end (real Docker, auto-skipped)", async () => {
    const dockerBin = Bun.which("docker");
    if (dockerBin === null) return;
    const imageReady =
      Bun.spawnSync([dockerBin, "images", "-q", HUMAN_EVAL_EXECUTION.image])
        .stdout.toString()
        .trim() !== "";
    if (!imageReady) return;

    const rows = readFileSync(DATASET, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as HumanEvalInstance);
    const realZero = rows.find((row) => row.id === "human_eval-0")!;

    const correct = createHumanEvalBenchmark({ instances: [realZero] });
    const correctResult = await runBenchmark({
      benchmark: correct,
      resolver: makeStubResolver({ contentFor: () => CORRECT_COMPLETION }).resolver,
      model: "minimax/minimax-m3",
      runId: "run-human-eval-real-pass",
      epochs: 1,
      concurrency: 1,
    });
    // the real suite passes for the real completion
    expect(correctResult.scores!.primary!.value).toBe(1);

    // the canonical body-only completion format passes the real suite too (it
    // used to score 0: the extraction trimmed its leading indentation)
    const bodyOnly = createHumanEvalBenchmark({ instances: [realZero] });
    const bodyOnlyResult = await runBenchmark({
      benchmark: bodyOnly,
      resolver: makeStubResolver({ contentFor: () => BODY_ONLY_COMPLETION }).resolver,
      model: "minimax/minimax-m3",
      runId: "run-human-eval-real-body-only",
      epochs: 1,
      concurrency: 1,
    });
    expect(bodyOnlyResult.scores!.primary!.value).toBe(1);

    const wrong = createHumanEvalBenchmark({ instances: [realZero] });
    const wrongResult = await runBenchmark({
      benchmark: wrong,
      resolver: makeStubResolver({ contentFor: () => WRONG_COMPLETION }).resolver,
      model: "minimax/minimax-m3",
      runId: "run-human-eval-real-fail",
      epochs: 1,
      concurrency: 1,
    });
    expect(wrongResult.scores!.primary!.value).toBe(0);
  }, 120_000);
});
