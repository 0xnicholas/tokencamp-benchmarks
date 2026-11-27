import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "bun:test";
import { AttemptLedger } from "../../core/attempts";
import { getBenchmark } from "../../core/registry";
import { runBenchmark } from "../../core/runner";
import type {
  AttemptRecord,
  AttemptRawCall,
  AttemptScope,
  AttemptVerification,
  ChatMessage,
  GenerateCall,
  GenerateResult,
  OutcomeRow,
  ToolCallRequest,
  Usage,
} from "../../core/types";
import type { AgenticImageRef, AgenticInstance } from "../../core/datasets";
import type { ExecOptions, ExecResult } from "../../core/sandbox/docker";
import {
  createAgenticRepoTaskBenchmark,
  createAgenticRepoTaskSingleShotBenchmark,
  registerAgenticBenchmarks,
} from "./agentic-repo-task";

const PATCH_TEXT = "diff --git a/model.py b/model.py\n--- a/model.py\n+++ b/model.py\n";

const TEST_PATCH =
  "diff --git a/tests/test_x.py b/tests/test_x.py\n--- a/tests/test_x.py\n+++ b/tests/test_x.py\n";

const fixtureInstance = (
  id: string,
  tier: string | null,
  overrides?: Partial<AgenticInstance>,
): AgenticInstance => ({
  id,
  task_type: "agentic_repo_task",
  seed: {
    name: "swebench-lite",
    version: "test",
    license: "MIT",
    source_url: "https://example.com/swe",
  },
  initial_state: {
    image: imageRef(id),
    repo: "django/django",
    base_commit: "abc123",
    problem_statement: "the bug is in the matrix",
  },
  expected_outcome: {
    test_patch: TEST_PATCH,
    fail_to_pass: ["test_new_behavior (tests.test_x.NewTests)"],
    pass_to_pass: ["test_existing (tests.test_x.OldTests)"],
  },
  verifier: { name: "swebench_test_suite", params: {} },
  difficulty:
    tier === null
      ? null
      : { tier: tier as "easy", baseline_pass_rate: 0.9, calibrated_at: "2026-01-01" },
  contamination: { disclosed: false, notes: "" },
  ...overrides,
});

function imageRef(instanceId: string): AgenticImageRef {
  const bare = instanceId.replace(/^swebench-lite-/, "");
  return {
    tags: {
      x86_64: `swebench/sweb.eval.x86_64.${bare}`,
      arm64: `swebench/sweb.eval.arm64.${bare}`,
    },
    digests: { x86_64: null, arm64: null },
    digest_status: "unpinned",
  };
}

const ok = (stdout = "", exitCode = 0, wallClockMs = 100): ExecResult => ({
  exitCode,
  stdout,
  stderr: "",
  timedOut: false,
  wallClockMs,
});

interface FakeHost {
  created: string[];
  destroyed: string[];
  execs: { container: string; argv: readonly string[]; stdin: string | null }[];
  imageRef(image: AgenticImageRef): string;
  prepareImage(ref: string): Promise<void>;
  createContainer(name: string, ref: string): Promise<{ name: string }>;
  destroy(name: string): Promise<void>;
  exec(container: string, argv: readonly string[], options: ExecOptions): Promise<ExecResult>;
}

function fakeHost(): FakeHost {
  const created: string[] = [];
  const destroyed: string[] = [];
  const execs: { container: string; argv: readonly string[]; stdin: string | null }[] = [];
  return {
    created,
    destroyed,
    execs,
    imageRef: (image) => image.tags.x86_64!,
    prepareImage: async () => {},
    createContainer: async (name) => {
      created.push(name);
      return { name };
    },
    destroy: async (name) => {
      destroyed.push(name);
    },
    exec: async (container, argv, options) => {
      execs.push({ container, argv, stdin: options.stdin ?? null });
      const command = argv.at(-1) ?? "";
      if (command.includes("git diff --cached")) return ok(PATCH_TEXT);
      // Per-test django commands exit 0 → PASSED; everything else succeeds.
      return ok();
    },
  };
}

const ZERO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  reasoningTokens: 0,
};

interface ScriptedTurn {
  content?: string;
  toolCalls?: readonly ToolCallRequest[];
  usage?: Usage;
}

class FakeResolver {
  readonly messagesSeen: ChatMessage[][] = [];
  readonly toolsSeen: (readonly unknown[] | undefined)[] = [];
  readonly #ledger: AttemptLedger;
  readonly #turns: readonly ScriptedTurn[];
  readonly #perInstanceIndex = new Map<string, number>();
  readonly #openScopes = new Map<
    string,
    AttemptScope & { recordCall: (rawCall: AttemptRawCall) => void }
  >();

  constructor(ledger: AttemptLedger, turns: readonly ScriptedTurn[]) {
    this.#ledger = ledger;
    this.#turns = turns;
  }

  providerFor(): string {
    return "fake";
  }

  beginAttempt(key: {
    runId: string;
    benchmarkId: string;
    model: string;
    instanceId: string;
    epoch: number;
  }): AttemptScope {
    const scope = this.#ledger.beginAttempt(key);
    this.#openScopes.set(`${key.instanceId}\u0000${key.epoch}`, scope);
    return scope;
  }

  async generate(call: GenerateCall): Promise<GenerateResult> {
    this.messagesSeen.push([...call.messages]);
    this.toolsSeen.push(call.tools);
    // Per-instance scripts: the runner runs instances concurrently.
    const index = this.#perInstanceIndex.get(call.instanceId) ?? 0;
    this.#perInstanceIndex.set(call.instanceId, index + 1);
    const turn = this.#turns[index];
    if (turn === undefined) throw new Error("scripted turns exhausted");
    const usage = turn.usage ?? ZERO_USAGE;
    const rawCall: AttemptRawCall = {
      traceId: `trace-${call.instanceId}-${index}`,
      status: "ok",
      generationId: `gen-${call.instanceId}-${index}`,
      usage,
      latencyMs: 10,
      cfRay: null,
      xRequestId: null,
      settledGeneration: null,
      error: null,
    };
    // Mirror the real adapter: scoped calls accumulate; unscoped calls are
    // standalone rows (per-try, retries never vanish).
    const scope = this.#openScopes.get(`${call.instanceId}\u0000${call.epoch}`);
    if (scope !== undefined) {
      scope.recordCall(rawCall);
    } else {
      this.#ledger.recordStandalone(
        {
          runId: call.runId,
          benchmarkId: call.benchmarkId,
          model: call.model,
          instanceId: call.instanceId,
          epoch: call.epoch,
        },
        rawCall,
        turn.content ?? "",
      );
    }
    return {
      content: turn.content ?? "",
      usage,
      finishReason: (turn.toolCalls?.length ?? 0) > 0 ? "tool_calls" : "stop",
      latencyMs: 10,
      providerResponseId: rawCall.generationId,
      traceId: rawCall.traceId,
      taskId: null,
      costAttribution: null,
      toolCalls: turn.toolCalls ?? [],
    };
  }
}

let datasetRoot: string;
let cleanupDir: string | null = null;

beforeAll(async () => {
  cleanupDir = await mkdtemp(path.join(tmpdir(), "agentic-bench-"));
  datasetRoot = cleanupDir;
  await mkdir(path.join(datasetRoot, "agentic_repo_task/swebench-lite-first-report"), {
    recursive: true,
  });
  await mkdir(path.join(datasetRoot, "agentic_repo_task/swebench-lite"), { recursive: true });
  await mkdir(path.join(datasetRoot, "agentic_repo_task/broken"), { recursive: true });
  const firstReport = [
    fixtureInstance("swebench-lite-django__django-11039", "easy"),
    fixtureInstance("swebench-lite-django__django-11040", null),
  ];
  await writeFile(
    path.join(datasetRoot, "agentic_repo_task/swebench-lite-first-report/instances.jsonl"),
    `${firstReport.map((instance) => JSON.stringify(instance)).join("\n")}\n`,
  );
  await writeFile(
    path.join(datasetRoot, "agentic_repo_task/swebench-lite/instances.jsonl"),
    `${JSON.stringify(fixtureInstance("swebench-lite-sympy__sympy-24152", null))}\n`,
  );
  await writeFile(
    path.join(datasetRoot, "agentic_repo_task/broken/instances.jsonl"),
    `${JSON.stringify({ id: "x", task_type: "code_generation", initial_state: {} })}\n`,
  );
});

afterAll(async () => {
  if (cleanupDir !== null) await rm(cleanupDir, { recursive: true, force: true });
});

const LOOP_MESSAGES: readonly ScriptedTurn[] = [
  {
    toolCalls: [
      { id: "c1", name: "write_file", arguments: '{"path": "model.py", "content": "fixed"}' },
    ],
    usage: {
      inputTokens: 10,
      outputTokens: 2,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningTokens: 0,
    },
  },
  { content: "all done", toolCalls: [] },
];

describe("agentic_repo_task benchmark — registration and wiring", () => {
  test("the loop benchmark maps dataset instances, drives the loop, and hands the patch to verification", async () => {
    const host = fakeHost();
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const benchmark = createAgenticRepoTaskBenchmark({ host, datasetRoot });
    const outcomes: OutcomeRow[] = [];
    const verdicts: AttemptVerification[] = [];

    const result = await runBenchmark({
      benchmark,
      resolver: new FakeResolver(ledger, LOOP_MESSAGES) as never,
      model: "fake/model",
      runId: "run-loop",
      epochs: 1,
      onOutcome: (row) => outcomes.push(row),
      onVerification: (_row, verification) => verdicts.push(verification),
    });

    expect(result.status).toBe("completed");
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]!.content).toBe(PATCH_TEXT);
    expect(outcomes[0]!.status).toBe("ok");

    // One attempt row per epoch: toolCalls metering + sandboxSpec + stopReason.
    expect(rows).toHaveLength(2);
    expect(rows[0]!.toolCalls).toHaveLength(1);
    expect(rows[0]!.sandboxSpec).toBe("docker:4cpu:16gb");
    expect(rows[0]!.stopReason).toBe("model-stopped");
    expect(rows[0]!.output).toBe(PATCH_TEXT);

    // Verification joined: both listed tests PASSED (exit 0) → FULL gate.
    expect(verdicts).toHaveLength(2);
    expect(verdicts[0]!.gate).toBe(true);
    expect(verdicts[0]!.score).toBe(1);

    // One loop container + one verification container per epoch, each destroyed.
    expect(host.created).toHaveLength(4);
    expect(host.destroyed).toHaveLength(4);
    expect(host.created.filter((name) => name.startsWith("tokencamp-agent-"))).toHaveLength(2);
    expect(host.created.filter((name) => name.startsWith("tokencamp-verify-"))).toHaveLength(2);
  });

  test("the spend guard reaches the loop: at the cap no model call is made, the epoch still records and verifies", async () => {
    const host = fakeHost();
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const resolver = new FakeResolver(ledger, LOOP_MESSAGES);
    const benchmark = createAgenticRepoTaskBenchmark({
      host,
      datasetRoot,
      budget: { exceeded: true },
    });
    const outcomes: OutcomeRow[] = [];

    const result = await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-budget",
      epochs: 1,
      onOutcome: (row) => outcomes.push(row),
    });

    expect(result.status).toBe("completed");
    expect(resolver.messagesSeen).toHaveLength(0);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]!.content).toBe(PATCH_TEXT);
    expect(rows.map((row) => row.stopReason)).toEqual(["spend-cap", "spend-cap"]);
  });

  test("verification runs in a fresh container, never the loop container", async () => {
    const host = fakeHost();
    const ledger = new AttemptLedger();
    const benchmark = createAgenticRepoTaskBenchmark({ host, datasetRoot });
    await runBenchmark({
      benchmark,
      resolver: new FakeResolver(ledger, LOOP_MESSAGES) as never,
      model: "fake/model",
      runId: "run-loop",
      epochs: 1,
    });
    const containers = new Set(host.execs.map((e) => e.container));
    expect(containers.size).toBe(4); // two loop containers + two verify containers
    const loopContainer = host.created.find((name) => name.startsWith("tokencamp-agent-"))!;
    const verifyContainer = host.created.find((name) => name.startsWith("tokencamp-verify-"))!;
    expect(loopContainer).toBeDefined();
    expect(verifyContainer).toBeDefined();
    expect(loopContainer).not.toBe(verifyContainer);
  });

  test("taskConfiguration carries the prompt template, budgets, and sandbox spec", () => {
    const benchmark = createAgenticRepoTaskBenchmark({ datasetRoot });
    const config = benchmark.taskConfiguration as {
      form: string;
      systemPrompt: { beforeProblemStatement: string };
      budgets: { turnCap: number };
      sandboxSpec: string;
    };
    expect(config.form).toBe("loop");
    expect(config.systemPrompt.beforeProblemStatement).toContain("senior software engineer");
    expect(config.budgets.turnCap).toBe(30);
    expect(config.sandboxSpec).toBe("docker:4cpu:16gb");
  });

  test("CLI budget overrides flow into taskConfiguration (and therefore the configHash)", () => {
    const benchmark = createAgenticRepoTaskBenchmark({
      datasetRoot,
      budgets: { turnCap: 5, toolCallCap: 7, toolTimeoutMs: 60_000, epochCapMs: 90_000 },
    });
    const config = benchmark.taskConfiguration as unknown as { budgets: Record<string, number> };
    expect(config.budgets).toEqual({
      turnCap: 5,
      toolCallCap: 7,
      toolTimeoutMs: 60_000,
      epochCapMs: 90_000,
    });
  });

  test("instanceTiers exposes the frozen dataset's difficulty tiers (nulls excluded)", async () => {
    const benchmark = createAgenticRepoTaskBenchmark({ datasetRoot });
    const tiers = await benchmark.instanceTiers!();
    expect(tiers.get("swebench-lite-django__django-11039")).toBe("easy");
    expect(tiers.has("swebench-lite-django__django-11040")).toBe(false);
  });

  test("a dataset file with wrong-type instances refuses loudly", async () => {
    const benchmark = createAgenticRepoTaskBenchmark({
      datasetRoot,
      datasetPath: "agentic_repo_task/broken/instances.jsonl",
    });
    await expect(benchmark.loadInstances()).rejects.toThrow("agentic_repo_task");
  });
});

describe("agentic_repo_task_single_shot — the degenerate form", () => {
  test("one tool-free generate() call; the emitted text is the patch; verification applies it", async () => {
    const host = fakeHost();
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const emitted = "diff --git a/x.py b/x.py\n--- a/x.py\n+++ b/x.py\n+fixed\n";
    const benchmark = createAgenticRepoTaskSingleShotBenchmark({ host, datasetRoot });
    const verdicts: AttemptVerification[] = [];

    const result = await runBenchmark({
      benchmark,
      resolver: new FakeResolver(ledger, [{ content: emitted }]) as never,
      model: "fake/model",
      runId: "run-shot",
      epochs: 1,
      onVerification: (_row, verification) => verdicts.push(verification),
    });

    expect(result.status).toBe("completed");
    // No sandbox during generation — the text IS the patch.
    expect(host.created).toHaveLength(1); // verification container only
    expect(verdicts[0]!.gate).toBe(true);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("ok");
    expect(rows[0]!.stopReason).toBeNull();
    expect(rows[0]!.toolCalls).toEqual([]);
    expect(rows[0]!.sandboxSpec).toBeNull();
    expect(rows[0]!.output).toBe(emitted);
  });

  test("generate() receives no tools and the single-shot prompt", async () => {
    const host = fakeHost();
    const ledger = new AttemptLedger();
    const resolver = new FakeResolver(ledger, [{ content: "patch" }]);
    const benchmark = createAgenticRepoTaskSingleShotBenchmark({ host, datasetRoot });
    await runBenchmark({
      benchmark,
      resolver: resolver as never,
      model: "fake/model",
      runId: "run-shot",
      epochs: 1,
    });
    expect(resolver.toolsSeen[0]).toBeUndefined();
    const system = resolver.messagesSeen[0]![0]!;
    expect(system.role).toBe("system");
    expect(system.content).toContain("unified diff");
    expect(system.content).not.toContain("tools");
  });

  test("taskConfiguration marks the single_shot form with no budgets and no sandbox", () => {
    const benchmark = createAgenticRepoTaskSingleShotBenchmark({ datasetRoot });
    const config = benchmark.taskConfiguration as {
      form: string;
      budgets: unknown;
      sandboxSpec: unknown;
    };
    expect(config.form).toBe("single_shot");
    expect(config.budgets).toBeNull();
    expect(config.sandboxSpec).toBeNull();
  });

  test("the single-shot benchmark loads the full frozen seed (calibration runs every instance)", async () => {
    const benchmark = createAgenticRepoTaskSingleShotBenchmark({ datasetRoot });
    const instances = await benchmark.loadInstances();
    expect(instances.map((i) => i.id)).toEqual(["swebench-lite-sympy__sympy-24152"]);
  });

  test("the loop benchmark loads the first-report subset", async () => {
    const benchmark = createAgenticRepoTaskBenchmark({ datasetRoot });
    const instances = await benchmark.loadInstances();
    expect(instances.map((i) => i.id)).toEqual([
      "swebench-lite-django__django-11039",
      "swebench-lite-django__django-11040",
    ]);
  });
});

describe("registration", () => {
  test("registerAgenticBenchmarks registers both ids", () => {
    registerAgenticBenchmarks({ datasetRoot });
    expect(getBenchmark("agentic_repo_task")).toBeDefined();
    expect(getBenchmark("agentic_repo_task_single_shot")).toBeDefined();
  });
});
