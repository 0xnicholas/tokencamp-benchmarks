import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "bun:test";
import { AttemptLedger } from "../../core/attempts";
import { enrichAttemptRow } from "../../core/cost";
import { loadPriceTable } from "../../core/prices";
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
import { instanceTiersOf, type CorpusQaInstance } from "../../core/datasets";
import {
  CORPUS_QA_BENCHMARK_ID,
  CORPUS_QA_DATASET,
  CORPUS_QA_PROMPT_TEMPLATE,
  createCorpusQaBenchmark,
  registerCorpusQaBenchmark,
  renderCorpusQaPrompt,
} from "./corpus-qa";

const USAGE: Usage = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  reasoningTokens: 0,
};

/**
 * A DROP-shaped fixture: passage + question in, gold surfaces plus
 * validated_answers out, stratified by answer type (this one is a "number"
 * stratum row — DROP's arithmetic questions).
 */
const numberFixture = (overrides?: Partial<CorpusQaInstance>): CorpusQaInstance => ({
  id: "drop-dev-003b0822-3079-4352-92cd-d7c8582472d5",
  task_type: "corpus_qa",
  seed: {
    name: "drop",
    version: "drop_dataset_dev.json (allennlp S3 release, fetched 2026-11-26)",
    license: "CC BY-SA 4.0",
    source_url: "https://s3-us-west-2.amazonaws.com/allennlp/datasets/drop/drop_dataset.zip",
  },
  initial_state: {
    passage:
      "Hoping to rebound from their divisional loss to the Jaguars, the Texans stayed at home for a Week 4 duel with the Oakland Raiders. Houston delivered the opening shot of the first quarter with kicker Kris Brown's 26-yard field goal, followed by the Raiders tying the game with a 46-yard field goal from kicker Sebastian Janikowski. The Texans would take full command in the second quarter as Brown nailed a 34-yard field goal.",
    question: "How many yards longer was Kris Brown's second field goal compared to his first?",
  },
  expected_outcome: {
    answers: ["8"],
    validated_answers: [["8"], ["8"]],
    answer_types: ["number"],
  },
  verifier: { name: "drop_em_f1", params: { normalization: "drop-canonical" } },
  difficulty: null,
  contamination: {
    disclosed: true,
    notes:
      "Pre-2019 public dataset, heavily represented in model training data. Disclosed, not mitigated: reproducibility over novelty (ADR-0003).",
  },
  ...overrides,
});

/** A "span"-stratum row: the gold surface is a passage span, not a derived number. */
const spanFixture = (overrides?: Partial<CorpusQaInstance>): CorpusQaInstance =>
  numberFixture({
    id: "drop-dev-0155470b-bcc4-4456-a243-33e48c510b44",
    initial_state: {
      passage:
        "According to the market research firm SuperData, as of May 2015, the global games market was worth USD 74.2 billion. By region, North America accounted for $23.6 billion, Asia for $23.1 billion, Europe for $22.1 billion and South America for $4.5 billion.",
      question: "Which region accounted for the most money in 2015?",
    },
    expected_outcome: {
      answers: ["Asia"],
      validated_answers: [["Asia"], ["Asia"]],
      answer_types: ["span"],
    },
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

let datasetRoot: string;
let cleanupDir: string | null = null;
const priceTable = (await loadPriceTable("prices/prices.json")).table;

beforeAll(async () => {
  cleanupDir = await mkdtemp(path.join(tmpdir(), "corpus-qa-bench-"));
  datasetRoot = cleanupDir;
  await mkdir(path.join(datasetRoot, "corpus_qa/drop-dev-stratified"), { recursive: true });
  await mkdir(path.join(datasetRoot, "corpus_qa/multi-type"), { recursive: true });
  await mkdir(path.join(datasetRoot, "corpus_qa/broken"), { recursive: true });
  await writeFile(
    path.join(datasetRoot, "corpus_qa/drop-dev-stratified/instances.jsonl"),
    `${JSON.stringify(numberFixture())}\n${JSON.stringify(spanFixture())}\n`,
  );
  await writeFile(
    path.join(datasetRoot, "corpus_qa/broken/instances.jsonl"),
    `${JSON.stringify({ id: "x", task_type: "code_generation", initial_state: {} })}\n`,
  );
});

afterAll(async () => {
  if (cleanupDir !== null) await rm(cleanupDir, { recursive: true, force: true });
});

describe("renderCorpusQaPrompt", () => {
  test("passage + question + the shortest-answer rule, verbatim", () => {
    const instance = numberFixture();
    const prompt = renderCorpusQaPrompt(instance);
    expect(prompt).toContain(instance.initial_state.passage);
    expect(prompt).toContain(instance.initial_state.question);
    // The instruction pins the output format the verifier grades (ADR-0005
    // scores the raw text verbatim): shortest surface, no explanation.
    expect(prompt).toContain("shortest exact span");
    expect(prompt).toContain("the number or date");
    expect(prompt).toContain("no explanation");
    expect(prompt.endsWith("no commentary.")).toBe(true);
  });

  test("covers all three DROP answer surfaces for span-stratum rows too", () => {
    const prompt = renderCorpusQaPrompt(spanFixture());
    expect(prompt).toContain("Which region accounted for the most money in 2015?");
    expect(prompt).toContain("Asia for $23.1 billion");
  });

  test("same source row, same prompt — rendering is deterministic and mutation-free", () => {
    const instance = spanFixture();
    expect(renderCorpusQaPrompt(instance)).toBe(renderCorpusQaPrompt(instance));
    expect(instance.initial_state.question).toBe(
      "Which region accounted for the most money in 2015?",
    );
  });

  test("the prompt template is exported verbatim for the config snapshot", () => {
    expect(CORPUS_QA_PROMPT_TEMPLATE).toContain("{passage}");
    expect(CORPUS_QA_PROMPT_TEMPLATE).toContain("{question}");
  });

  test("a passage containing template-lookalike text renders verbatim", () => {
    // fillAll renders in one pass over the template, so DROP prose that
    // happens to contain a {token} lookalike is never substituted.
    const instance = numberFixture({
      initial_state: {
        passage: "note\n{passage} and {question} are literals here\nend",
        question: "Q?",
      },
    });
    const prompt = renderCorpusQaPrompt(instance);
    expect(prompt).toContain("{passage} and {question} are literals here");
    expect(prompt).toContain("Q?");
  });
});

describe("corpus_qa — instance loading", () => {
  test("loadInstances serves the vendored DROP stratified file in frozen order", async () => {
    // The real frozen file, offline — vendored in-repo.
    const benchmark = createCorpusQaBenchmark();
    const instances = await benchmark.loadInstances();
    expect(instances).toHaveLength(300);
    expect(instances.every((instance) => instance.id.startsWith("drop-dev-"))).toBe(true);
    expect((instances[0] as CorpusQaInstance).task_type).toBe("corpus_qa");
  });

  test("a dataset file with wrong-type instances refuses loudly", async () => {
    const benchmark = createCorpusQaBenchmark({
      datasetRoot,
      datasetPath: "corpus_qa/broken/instances.jsonl",
    });
    await expect(benchmark.loadInstances()).rejects.toThrow("corpus_qa");
  });

  test("frozen-file fidelity: every row points at drop_em_f1 and carries non-empty gold surfaces", async () => {
    // The ticket's invariant, checked against the real frozen file: the
    // benchmark's verification seam grades what the dataset froze, so the
    // verifier pointer and gold surfaces must survive refreezes unchanged.
    const benchmark = createCorpusQaBenchmark();
    const instances = (await benchmark.loadInstances()) as CorpusQaInstance[];
    const badVerifier = instances.filter((instance) => instance.verifier.name !== "drop_em_f1");
    expect(badVerifier.map((instance) => instance.id)).toEqual([]);
    const emptyGold = instances.filter(
      (instance) =>
        instance.expected_outcome.answers.length === 0 ||
        instance.expected_outcome.answer_types.length === 0,
    );
    expect(emptyGold.map((instance) => instance.id)).toEqual([]);
    // The stratification slice, pinned so --start/--end slicing and the
    // stratum reporting stay stable across refreezes.
    const byStratum = new Map<string, number>();
    for (const instance of instances) {
      for (const answerType of instance.expected_outcome.answer_types) {
        byStratum.set(answerType, (byStratum.get(answerType) ?? 0) + 1);
      }
    }
    expect(byStratum.get("number")).toBe(184);
    expect(byStratum.get("span")).toBe(111);
    expect(byStratum.get("date")).toBe(5);
  });
});

describe("corpus_qa — outcome wiring", () => {
  test("one single-shot tool-free generate() per epoch; the raw model text is the attempt's output", async () => {
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const resolver = new StubResolver(ledger, () => "8");
    const benchmark = createCorpusQaBenchmark({ datasetRoot });
    const outcomes: OutcomeRow[] = [];

    const result = await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-corpus-qa",
      epochs: 2,
      onOutcome: (row) => outcomes.push(row),
    });

    expect(result.status).toBe("completed");
    // Two epochs × two instances (one per stratum fixture), one generate each.
    expect(resolver.calls).toHaveLength(4);
    expect(outcomes).toHaveLength(4);
    expect(outcomes[0]!.status).toBe("ok");

    // Rows go through the resolver/artifact path exactly as the other layers do.
    expect(rows).toHaveLength(4);
    expect(rows[0]!.benchmarkId).toBe(CORPUS_QA_BENCHMARK_ID);
    expect(rows[0]!.output).toBe("8");
    expect(rows[0]!.stopReason).toBeNull();
    expect(rows[0]!.toolCalls).toEqual([]);
    expect(rows[0]!.sandboxSpec).toBeNull();
  });

  test("generate() receives no tools and the rendered prompt as a single user message", async () => {
    const ledger = new AttemptLedger();
    const resolver = new StubResolver(ledger, () => "8");
    const benchmark = createCorpusQaBenchmark({ datasetRoot });
    await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-corpus-qa-prompt",
      epochs: 1,
    });
    expect(resolver.calls).toHaveLength(2);
    for (const call of resolver.calls) {
      expect(call.tools).toBeUndefined();
      expect(call.messages).toHaveLength(1);
      expect(call.messages[0]!.role).toBe("user");
      expect(call.messages[0]!.content).toContain("Passage:");
    }
    const byInstance = new Map(resolver.calls.map((call) => [call.instanceId, call]));
    expect(
      byInstance.get("drop-dev-003b0822-3079-4352-92cd-d7c8582472d5")!.messages[0]!.content,
    ).toContain("How many yards longer was Kris Brown's second field goal compared to his first?");
    expect(
      byInstance.get("drop-dev-0155470b-bcc4-4456-a243-33e48c510b44")!.messages[0]!.content,
    ).toContain("Which region accounted for the most money in 2015?");
  });
});

describe("corpus_qa — the verification seam", () => {
  test("the gold answer verifies gate pass, score 1 through drop_em_f1", async () => {
    const ledger = new AttemptLedger();
    const benchmark = createCorpusQaBenchmark({ datasetRoot });
    const instances = await benchmark.loadInstances();
    const numberInstanceId = "drop-dev-003b0822-3079-4352-92cd-d7c8582472d5";
    const verdicts: Array<{ instanceId: string; verification: AttemptVerification }> = [];

    await runBenchmark({
      benchmark,
      // The stub answers each instance's own gold surface, so the number
      // stratum row hits its "8" exactly.
      resolver: new StubResolver(
        ledger,
        (call) =>
          (instances.find((instance) => instance.id === call.instanceId) as CorpusQaInstance)
            .expected_outcome.answers[0]!,
      ) as never,
      model: "fake/model",
      runId: "run-corpus-qa-verify",
      epochs: 1,
      onVerification: (row, verification) =>
        verdicts.push({ instanceId: row.instanceId, verification }),
    });

    expect(verdicts).toHaveLength(2);
    const verdict = verdicts.find((entry) => entry.instanceId === numberInstanceId)!.verification;
    expect(verdict.verifier).toBe("drop_em_f1");
    expect(verdict.gate).toBe(true);
    expect(verdict.score).toBe(1);
    const detail = verdict.detail as { outcome: string; em: number; f1: number };
    expect(detail.outcome).toBe("scored");
    expect(detail.em).toBe(1);
    expect(detail.f1).toBe(1);
    // The other stratum row (gold "Asia") verified against its own gold
    // surface too — per-instance gold wiring across both strata.
    const other = verdicts.find((entry) => entry.instanceId !== numberInstanceId)!.verification;
    expect(other.verifier).toBe("drop_em_f1");
    expect(other.gate).toBe(true);
    expect(other.score).toBe(1);
  });

  test("the raw output passes through untouched: a full-sentence answer scores partial F1, gate fail", async () => {
    // ADR-0005 scores the attempt output verbatim (trimmed); the ticket
    // forbids answer-normalizing post-processing in this benchmark — if it
    // stripped the sentence down to the span, this model behavior would
    // score 1 instead of showing the real F1 loss.
    const benchmark = createCorpusQaBenchmark({ datasetRoot });
    const instance = (await benchmark.loadInstances())[0] as CorpusQaInstance;
    const verbose = "Kris Brown's second field goal was 8 yards longer than his first.";
    const verdict = await benchmark.verifyOutcome!(instance, {
      status: "ok",
      content: verbose,
      usage: null,
      latencyMs: null,
      providerResponseId: null,
    });
    expect(verdict).not.toBeNull();
    expect(verdict!.verifier).toBe("drop_em_f1");
    expect(verdict!.gate).toBe(false);
    expect(verdict!.score).toBeGreaterThan(0);
    expect(verdict!.score).toBeLessThan(1);
    const detail = verdict!.detail as { predicted: string };
    expect(detail.predicted).toBe(verbose);
  });

  test("a transport-failed outcome (null content) still verifies as score 0, gate fail", async () => {
    // ADR-0005's failure policy: never throws, never drops the row.
    const benchmark = createCorpusQaBenchmark({ datasetRoot });
    const instance = (await benchmark.loadInstances())[0] as CorpusQaInstance;
    const verdict = await benchmark.verifyOutcome!(instance, {
      status: "transport-failed",
      content: null,
      usage: null,
      latencyMs: null,
      providerResponseId: null,
    });
    expect(verdict).not.toBeNull();
    expect(verdict!.verifier).toBe("drop_em_f1");
    expect(verdict!.gate).toBe(false);
    expect(verdict!.score).toBe(0);
  });
});

describe("corpus_qa — the stratum moves to its own seam when difficulty fills", () => {
  test("instanceTiers carries calibrated difficulty again; instanceStrata carries the answer_types slice", async () => {
    // The frozen sample stratifies DROP by answer type. Pre-calibration the
    // stratum rode the tier seam (ticket #25); calibration (#26) fills
    // difficulty and the ADR-0003 amendment moves the seam back to it — the
    // stratum keeps its own additive seam so the reporting slice survives.
    const benchmark = createCorpusQaBenchmark();
    const instances = (await benchmark.loadInstances()) as CorpusQaInstance[];
    const tiers = await benchmark.instanceTiers!();
    // The tier seam is difficulty's again: this seed is the one task type a
    // Calibration Run covered, so every instance carries a measured tier.
    expect(tiers.size).toBe(instances.length);
    expect(tiers).toEqual(instanceTiersOf(instances));
    for (const tier of tiers.values()) {
      expect(["easy", "medium", "hard"]).toContain(tier);
    }
    const strata = await benchmark.instanceStrata!();
    expect(strata.size).toBe(300);
    const counts = new Map<string, number>();
    for (const stratum of strata.values()) {
      counts.set(stratum, (counts.get(stratum) ?? 0) + 1);
    }
    expect(counts.get("number")).toBe(184);
    expect(counts.get("span")).toBe(111);
    expect(counts.get("date")).toBe(5);
  });

  test("multi-type answer_types join into one deterministic stratum label", async () => {
    // Its own seed file, so the shared fixtures stay exactly two rows for
    // every other test regardless of execution order.
    const benchmark = createCorpusQaBenchmark({
      datasetRoot,
      datasetPath: "corpus_qa/multi-type/instances.jsonl",
    });
    const multi = spanFixture({
      id: "drop-dev-multi",
      expected_outcome: {
        answers: ["Asia", "2015"],
        validated_answers: [],
        answer_types: ["span", "number"],
      },
    });
    await writeFile(
      path.join(datasetRoot, "corpus_qa/multi-type/instances.jsonl"),
      `${JSON.stringify(multi)}\n`,
    );
    const strata = await benchmark.instanceStrata!();
    expect(strata.get("drop-dev-multi")).toBe("span+number");
  });

  test("the stratum lands on the artifact row's stratum field through the standard enrich path", async () => {
    // The same seam the CLI wires (instanceStrata → recordAttempt → row): the
    // row carries the slice without displacing Difficulty from difficultyTier.
    const benchmark = createCorpusQaBenchmark({ datasetRoot });
    const strata = await benchmark.instanceStrata!();
    const instanceId = "drop-dev-003b0822-3079-4352-92cd-d7c8582472d5";
    expect(strata.get(instanceId)).toBe("number");
    const record: AttemptRecord = {
      runId: "run-corpus-qa-strata",
      benchmarkId: CORPUS_QA_BENCHMARK_ID,
      model: "minimax/minimax-m3",
      instanceId,
      epoch: 1,
      attempt: 1,
      status: "ok",
      output: "8",
      usage: USAGE,
      traceId: "trace",
      latencyMs: 10,
      providerResponseId: "gen-1",
      rawCalls: [
        {
          traceId: "trace",
          status: "ok",
          generationId: "gen-1",
          usage: USAGE,
          latencyMs: 10,
          cfRay: null,
          xRequestId: null,
          settledGeneration: null,
          error: null,
        },
      ],
      cost: null,
      toolCalls: [],
      sandboxSpec: null,
      stopReason: null,
    };
    const row = enrichAttemptRow(record, { priceTable, instanceStrata: strata });
    expect(row.stratum).toBe("number");
    expect(row.difficultyTier).toBeNull(); // difficulty is its own field again
  });
});

describe("registration", () => {
  test("registerCorpusQaBenchmark registers the task-layer id with the calibration defaults", () => {
    registerCorpusQaBenchmark({ datasetRoot });
    const benchmark = getBenchmark(CORPUS_QA_BENCHMARK_ID);
    expect(benchmark).toBeDefined();
    expect(benchmark!.meta.layer).toBe("task");
    expect(benchmark!.meta.defaultEpochs).toBe(3);
    expect(benchmark!.meta.temperature).toBe(0);
  });

  test("taskConfiguration pins the prompt template and the frozen dataset path", () => {
    const benchmark = createCorpusQaBenchmark({ datasetRoot });
    const config = benchmark.taskConfiguration as {
      promptTemplate: string;
      dataset: string;
    };
    expect(config.promptTemplate).toContain("{passage}");
    expect(config.promptTemplate).toContain("{question}");
    expect(config.dataset).toBe(CORPUS_QA_DATASET);
    expect(CORPUS_QA_DATASET).toBe("corpus_qa/drop-dev-stratified/instances.jsonl");
  });
});
