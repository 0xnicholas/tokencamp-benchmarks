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
import type { ExtractionInstance } from "../../core/datasets";
import {
  createExtractionBenchmark,
  EXTRACTION_BENCHMARK_ID,
  EXTRACTION_PROMPT_TEMPLATE,
  registerExtractionBenchmark,
  renderExtractionPrompt,
} from "./extraction";

const USAGE: Usage = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  reasoningTokens: 0,
};

/**
 * Two fixtures, one per vendored seed shape: the synthetic seed's generated
 * business documents (invoices, purchase orders) and the extractbench seed's
 * real PDF-extracted documents (tax forms and the like).
 */
const syntheticFixture = (overrides?: Partial<ExtractionInstance>): ExtractionInstance => ({
  id: "synthetic-ext-001",
  task_type: "structured_extraction",
  seed: {
    name: "synthetic-extraction-generator",
    version: "v1 (scripts/seeds/synthetic-extraction.ts, seed 20261126)",
    license: "MIT (in-house, this repository)",
    source_url:
      "https://github.com/0xnicholas/tokencamp-benchmarks/blob/main/scripts/seeds/synthetic-extraction.ts",
  },
  initial_state: {
    document:
      "Aurora Components GmbH\n1200 Commerce Way, Suite 647\n\nINVOICE\nInvoice number: INV-2026-3175\nInvoice date: 2026-07-28\nDue date: 2026-08-30\n\nTotal due: USD 13,542.65",
    keys: ["invoice_number", "buyer_name", "total_due"],
  },
  expected_outcome: {
    fields: {
      invoice_number: "INV-2026-3175",
      buyer_name: "Kestrel Systems",
      total_due: "13,542.65",
    },
  },
  verifier: {
    name: "golden_fields_exact",
    params: { trim: true, case_sensitive: true, extra_keys: "ignored" },
  },
  difficulty: null,
  contamination: { disclosed: true, notes: "generated in-house, disclosed" },
  ...overrides,
});

const extractbenchFixture = (overrides?: Partial<ExtractionInstance>): ExtractionInstance => ({
  id: "extractbench-short-00581-2011-p0050",
  task_type: "structured_extraction",
  seed: {
    name: "extractbench",
    version:
      "llamaindex/ExtractBench@cf8568882e56774bc550a58e054d88620176eb27 (short / medium / long splits)",
    license: "Apache-2.0",
    source_url:
      "https://huggingface.co/datasets/llamaindex/ExtractBench/tree/cf8568882e56774bc550a58e054d88620176eb27",
  },
  initial_state: {
    document:
      "1\n651108\nSchedule K-1 2008(Form 101.15) For calendar year .2008, or tax\nDepartment of the Treasury year beginning\nInternal Revenue Service ending\n~ ",
    keys: ["partnership_ein", "partnership_name", "irs_center"],
  },
  expected_outcome: {
    fields: {
      partnership_ein: "26-1287244",
      partnership_name: "TELCO EXPERTS LLC",
      irs_center: "OGDEN, UT",
    },
  },
  verifier: {
    name: "golden_fields_exact",
    params: { trim: true, case_sensitive: true, extra_keys: "ignored" },
  },
  difficulty: null,
  contamination: { disclosed: true, notes: "public dataset" },
  ...overrides,
});

/** The one "- key" bullet lines of the rendered keys section, in order. */
const renderedKeyLines = (prompt: string): string[] =>
  prompt
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));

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

const goldenJsonOf = (instance: ExtractionInstance): string =>
  JSON.stringify(instance.expected_outcome.fields);

let datasetRoot: string;
let cleanupDir: string | null = null;

beforeAll(async () => {
  cleanupDir = await mkdtemp(path.join(tmpdir(), "extraction-bench-"));
  datasetRoot = cleanupDir;
  await mkdir(path.join(datasetRoot, "structured_extraction/extractbench-short-exact"), {
    recursive: true,
  });
  await mkdir(path.join(datasetRoot, "structured_extraction/synthetic-v1"), { recursive: true });
  await mkdir(path.join(datasetRoot, "structured_extraction/broken"), { recursive: true });
  await mkdir(path.join(datasetRoot, "structured_extraction/two-tiers"), { recursive: true });
  await writeFile(
    path.join(datasetRoot, "structured_extraction/extractbench-short-exact/instances.jsonl"),
    `${JSON.stringify(extractbenchFixture())}\n`,
  );
  await writeFile(
    path.join(datasetRoot, "structured_extraction/synthetic-v1/instances.jsonl"),
    `${JSON.stringify(syntheticFixture())}\n`,
  );
  await writeFile(
    path.join(datasetRoot, "structured_extraction/broken/instances.jsonl"),
    `${JSON.stringify({ id: "x", task_type: "code_generation", initial_state: {} })}\n`,
  );
  const tiered = syntheticFixture({ id: "synthetic-ext-002" });
  await writeFile(
    path.join(datasetRoot, "structured_extraction/two-tiers/instances.jsonl"),
    `${[syntheticFixture(), tiered]
      .map((instance, index) =>
        JSON.stringify({
          ...instance,
          difficulty:
            index === 1
              ? { tier: "easy", baseline_pass_rate: 0.9, calibrated_at: "2026-01-01" }
              : null,
        }),
      )
      .join("\n")}\n`,
  );
});

afterAll(async () => {
  if (cleanupDir !== null) await rm(cleanupDir, { recursive: true, force: true });
});

describe("renderExtractionPrompt", () => {
  test("document + keys + the JSON-only rule, for the synthetic seed", () => {
    const instance = syntheticFixture();
    const prompt = renderExtractionPrompt(instance);
    expect(prompt).toContain(instance.initial_state.document);
    for (const key of instance.initial_state.keys) {
      expect(prompt).toContain(`- ${key}`);
    }
    expect(prompt).toContain("exactly the listed keys");
    expect(prompt).toContain("nothing else");
    // The JSON-only rule is the Task Configuration doing its formatting job:
    // the verifier scores the raw text verbatim (ADR-0005), so fences or
    // prose in the response would zero the attempt.
    expect(prompt).toContain("no markdown fences");
  });

  test("document + keys + the JSON-only rule, for the extractbench seed", () => {
    const instance = extractbenchFixture();
    const prompt = renderExtractionPrompt(instance);
    expect(prompt).toContain("Schedule K-1 2008(Form 101.15)");
    for (const key of instance.initial_state.keys) {
      expect(prompt).toContain(`- ${key}`);
    }
    expect(prompt).toContain("exactly the listed keys");
    expect(prompt.endsWith("no markdown fences, no commentary.")).toBe(true);
  });

  test("the keys list is exactly initial_state.keys, in order, one bullet per key", () => {
    const instance = syntheticFixture({
      initial_state: {
        document: "D",
        keys: ["z_key", "a_key", "m_key"],
      },
    });
    expect(renderedKeyLines(renderExtractionPrompt(instance))).toEqual(["z_key", "a_key", "m_key"]);
  });

  test("dotted golden paths render as literal flat keys, and the prompt says so", () => {
    // The ExtractBench slice flattens nested schemas to dotted paths (14
    // instances, 131 fields); the verifier reads the dotted string as one key,
    // so the Task Configuration must forbid the conventional nested object.
    const instance = extractbenchFixture({
      initial_state: {
        document: "D",
        keys: ["vendor.name", "vendor.address.city"],
      },
    });
    const prompt = renderExtractionPrompt(instance);
    expect(renderedKeyLines(prompt)).toEqual(["vendor.name", "vendor.address.city"]);
    expect(prompt).toContain("literal, flat JSON keys");
    expect(prompt).toContain("not a nested object");
    // Values the PDF text splits across lines are joined, not copied with the
    // newline (ADR-0003's #24 wrap-up amendment).
    expect(prompt).toContain("line breaks inside a value joined into one line");
  });

  test("same source row, same prompt — rendering is deterministic and mutation-free", () => {
    const instance = extractbenchFixture();
    expect(renderExtractionPrompt(instance)).toBe(renderExtractionPrompt(instance));
    expect(instance.initial_state.keys).toEqual([
      "partnership_ein",
      "partnership_name",
      "irs_center",
    ]);
  });

  test("the prompt template is exported verbatim for the config snapshot", () => {
    expect(EXTRACTION_PROMPT_TEMPLATE).toContain("{document}");
    expect(EXTRACTION_PROMPT_TEMPLATE).toContain("{keys_list}");
  });

  test("a document containing template-lookalike text renders verbatim", () => {
    const instance = syntheticFixture({
      initial_state: {
        document: "memo\n{keys_list} and {document} are literals here\nend",
        keys: ["memo_id"],
      },
    });
    const prompt = renderExtractionPrompt(instance);
    expect(prompt).toContain("{keys_list} and {document} are literals here");
    expect(renderedKeyLines(prompt)).toEqual(["memo_id"]);
  });
});

describe("structured_extraction — instance loading", () => {
  test("loadInstances composes both seed files in the pinned order (extractbench first, synthetic second)", async () => {
    const benchmark = createExtractionBenchmark({ datasetRoot });
    const instances = await benchmark.loadInstances();
    expect(instances.map((instance) => instance.id)).toEqual([
      "extractbench-short-00581-2011-p0050",
      "synthetic-ext-001",
    ]);
  });

  test("a dataset file with wrong-type instances refuses loudly", async () => {
    const benchmark = createExtractionBenchmark({
      datasetRoot,
      datasetPaths: ["structured_extraction/broken/instances.jsonl"],
    });
    await expect(benchmark.loadInstances()).rejects.toThrow("structured_extraction");
  });

  test("instanceTiers exposes difficulty tiers from the frozen dataset (nulls excluded)", async () => {
    const benchmark = createExtractionBenchmark({
      datasetRoot,
      datasetPaths: ["structured_extraction/two-tiers/instances.jsonl"],
    });
    const tiers = await benchmark.instanceTiers!();
    expect(tiers.get("synthetic-ext-002")).toBe("easy");
    expect(tiers.has("synthetic-ext-001")).toBe(false);
  });

  test("key-list fidelity over the vendored seeds: initial_state.keys == the golden fields' keys", async () => {
    // The ticket's invariant, checked against the real frozen files (offline —
    // vendored in-repo): the prompt's key list must name exactly the keys the
    // verifier grades, or the Task Configuration teaches a different task
    // than the Evaluation Engine scores.
    const benchmark = createExtractionBenchmark();
    const instances = await benchmark.loadInstances();
    expect(instances).toHaveLength(250);
    const mismatched = instances
      .map((instance) => instance as ExtractionInstance)
      .filter(
        (instance) =>
          JSON.stringify(instance.initial_state.keys) !==
          JSON.stringify(Object.keys(instance.expected_outcome.fields)),
      );
    expect(mismatched.map((instance) => instance.id)).toEqual([]);
    // The pinned seed order and per-seed counts, so --start/--end slicing is
    // stable across refreezes. (The extractbench slice spans the short and
    // medium splits: 94 short- + 6 medium-prefixed ids.)
    expect(instances.filter((i) => i.id.startsWith("extractbench-"))).toHaveLength(100);
    expect(instances.filter((i) => i.id.startsWith("synthetic-ext-"))).toHaveLength(150);
    // The flat-key rule is not vacuous: the real-document seed carries dotted
    // golden paths, which a nested answer would miss (ADR-0003 #24 wrap-up).
    const dotted = (instances as ExtractionInstance[]).filter((instance) =>
      instance.initial_state.keys.some((key) => key.includes(".")),
    );
    expect(dotted).toHaveLength(14);
    expect(
      dotted.reduce(
        (count, instance) =>
          count + instance.initial_state.keys.filter((key) => key.includes(".")).length,
        0,
      ),
    ).toBe(131);
  });
});

describe("structured_extraction — outcome wiring", () => {
  test("one single-shot tool-free generate() per epoch; the raw model text is the attempt's output", async () => {
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const resolver = new StubResolver(ledger, () => "{}");
    const benchmark = createExtractionBenchmark({ datasetRoot });
    const outcomes: OutcomeRow[] = [];

    const result = await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-extraction",
      epochs: 2,
      onOutcome: (row) => outcomes.push(row),
    });

    expect(result.status).toBe("completed");
    // Two epochs × two instances (one per seed fixture), one generate each.
    expect(resolver.calls).toHaveLength(4);
    expect(outcomes).toHaveLength(4);
    expect(outcomes[0]!.status).toBe("ok");

    // Rows go through the resolver/artifact path exactly as the other layers do.
    expect(rows).toHaveLength(4);
    expect(rows[0]!.benchmarkId).toBe(EXTRACTION_BENCHMARK_ID);
    expect(rows[0]!.output).toBe("{}");
    expect(rows[0]!.stopReason).toBeNull();
    expect(rows[0]!.toolCalls).toEqual([]);
    expect(rows[0]!.sandboxSpec).toBeNull();
  });

  test("generate() receives no tools and the rendered prompt as a user message", async () => {
    const ledger = new AttemptLedger();
    const resolver = new StubResolver(ledger, () => "{}");
    const benchmark = createExtractionBenchmark({ datasetRoot });
    await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-extraction-prompt",
      epochs: 1,
    });
    expect(resolver.calls).toHaveLength(2);
    for (const call of resolver.calls) {
      expect(call.tools).toBeUndefined();
      expect(call.messages).toHaveLength(1);
      expect(call.messages[0]!.role).toBe("user");
      // Both seeds' prompts carry their own document and keys.
      expect(call.messages[0]!.content).toContain("Keys to extract:");
    }
    const byInstance = new Map(resolver.calls.map((call) => [call.instanceId, call]));
    expect(byInstance.get("extractbench-short-00581-2011-p0050")!.messages[0]!.content).toContain(
      "Schedule K-1 2008(Form 101.15)",
    );
    expect(byInstance.get("synthetic-ext-001")!.messages[0]!.content).toContain("INV-2026-3175");
  });
});

describe("structured_extraction — the verification seam", () => {
  test("a golden JSON answer verifies gate pass, score 1 through golden_fields_exact", async () => {
    const ledger = new AttemptLedger();
    const benchmark = createExtractionBenchmark({
      datasetRoot,
      datasetPaths: ["structured_extraction/synthetic-v1/instances.jsonl"],
    });
    const instance = (await benchmark.loadInstances())[0] as ExtractionInstance;
    const verdicts: AttemptVerification[] = [];

    await runBenchmark({
      benchmark,
      resolver: new StubResolver(ledger, () => goldenJsonOf(instance)) as never,
      model: "fake/model",
      runId: "run-extraction-verify",
      epochs: 1,
      onVerification: (_row, verification) => verdicts.push(verification),
    });

    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.verifier).toBe("golden_fields_exact");
    expect(verdicts[0]!.gate).toBe(true);
    expect(verdicts[0]!.score).toBe(1);
    const detail = verdicts[0]!.detail as { outcome: string; matched: number; total: number };
    expect(detail.outcome).toBe("scored");
    expect(detail.matched).toBe(3);
    expect(detail.total).toBe(3);
  });

  test("the raw output passes through untouched: a fence-wrapped JSON object verifies as malformed (score 0, gate fail) and the attempt still counts", async () => {
    // ADR-0005 scores the attempt output verbatim; formatting is the prompt's
    // job (ticket #24). The benchmark must not strip fences or parse JSON —
    // if it did, this model behavior would score instead of failing loudly.
    const rows: AttemptRecord[] = [];
    const recorded = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const benchmark = createExtractionBenchmark({
      datasetRoot,
      datasetPaths: ["structured_extraction/synthetic-v1/instances.jsonl"],
    });
    const instance = (await benchmark.loadInstances())[0] as ExtractionInstance;
    const fenced = "```json\n" + goldenJsonOf(instance) + "\n```";
    const verdicts: AttemptVerification[] = [];

    await runBenchmark({
      benchmark,
      resolver: new StubResolver(recorded, () => fenced) as never,
      model: "fake/model",
      runId: "run-extraction-fenced",
      epochs: 1,
      onVerification: (_row, verification) => verdicts.push(verification),
    });

    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.gate).toBe(false);
    expect(verdicts[0]!.score).toBe(0);
    const detail = verdicts[0]!.detail as { outcome: string; reason: string };
    expect(detail.outcome).toBe("invalid-output");
    // The attempt still counts: the row was recorded with the verbatim text.
    expect(rows[0]!.output).toBe(fenced);
  });

  test("partial matches score progress: score = matched keys / total keys, gate fails", async () => {
    const benchmark = createExtractionBenchmark({
      datasetRoot,
      datasetPaths: ["structured_extraction/synthetic-v1/instances.jsonl"],
    });
    const instance = (await benchmark.loadInstances())[0] as ExtractionInstance;
    const keys = Object.keys(instance.expected_outcome.fields);
    const partial: Record<string, string> = {};
    for (const [index, key] of keys.entries()) {
      partial[key] = index === 0 ? "totally wrong value" : instance.expected_outcome.fields[key]!;
    }
    const verdict = await benchmark.verifyOutcome!(instance, {
      status: "ok",
      content: JSON.stringify(partial),
      usage: null,
      latencyMs: null,
      providerResponseId: null,
    });
    expect(verdict).not.toBeNull();
    expect(verdict!.verifier).toBe("golden_fields_exact");
    expect(verdict!.gate).toBe(false);
    expect(verdict!.score).toBeCloseTo((keys.length - 1) / keys.length, 12);
  });

  test("a transport-failed outcome (null content) still verifies as score 0, gate fail", async () => {
    // ADR-0005's failure policy: never throws, never drops the row.
    const benchmark = createExtractionBenchmark({
      datasetRoot,
      datasetPaths: ["structured_extraction/synthetic-v1/instances.jsonl"],
    });
    const instance = (await benchmark.loadInstances())[0] as ExtractionInstance;
    const verdict = await benchmark.verifyOutcome!(instance, {
      status: "transport-failed",
      content: null,
      usage: null,
      latencyMs: null,
      providerResponseId: null,
    });
    expect(verdict).not.toBeNull();
    expect(verdict!.verifier).toBe("golden_fields_exact");
    expect(verdict!.gate).toBe(false);
    expect(verdict!.score).toBe(0);
  });
});

describe("registration", () => {
  test("registerExtractionBenchmark registers the task-layer id with the calibration defaults", () => {
    registerExtractionBenchmark({ datasetRoot });
    const benchmark = getBenchmark(EXTRACTION_BENCHMARK_ID);
    expect(benchmark).toBeDefined();
    expect(benchmark!.meta.layer).toBe("task");
    expect(benchmark!.meta.defaultEpochs).toBe(3);
    expect(benchmark!.meta.temperature).toBe(0);
  });

  test("taskConfiguration pins the prompt template, key-line template and both seed paths", () => {
    const benchmark = createExtractionBenchmark({ datasetRoot });
    const config = benchmark.taskConfiguration as {
      promptTemplate: string;
      keysLineTemplate: string;
      datasets: readonly string[];
    };
    expect(config.promptTemplate).toContain("{document}");
    expect(config.promptTemplate).toContain("{keys_list}");
    expect(config.keysLineTemplate).toContain("{key}");
    expect(config.datasets).toEqual([
      "structured_extraction/extractbench-short-exact/instances.jsonl",
      "structured_extraction/synthetic-v1/instances.jsonl",
    ]);
  });
});
