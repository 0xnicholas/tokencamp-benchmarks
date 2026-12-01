import { describe, expect, test } from "bun:test";
import {
  AbortRunError,
  ContentFilteredError,
  ContextOverflowError,
  TransportFailedError,
} from "../errors";
import { AttemptLedger } from "../attempts";
import type {
  AttemptRecord,
  AttemptRawCall,
  AttemptScope,
  AttemptStatus,
  ChatMessage,
  GenerateCall,
  GenerateResult,
  ToolCallRequest,
  ToolDefinition,
  Usage,
} from "../types";
import {
  DEFAULT_AGENT_LOOP_BUDGETS,
  driveAgentLoop,
  type AgentLoopResult,
  type AgentResolver,
} from "./loop";
import { AGENTIC_TOOL_DEFINITIONS } from "./tools";
import { DEFAULT_LOOP_SYSTEM_PROMPT, renderSystemPrompt } from "./prompt";

const USAGE_A: Usage = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  reasoningTokens: 5,
};
const USAGE_B: Usage = {
  inputTokens: 250,
  outputTokens: 8,
  cacheReadInputTokens: 90,
  cacheWriteInputTokens: 0,
  reasoningTokens: 0,
};

function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    cacheWriteInputTokens: a.cacheWriteInputTokens + b.cacheWriteInputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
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
  readonly content?: string;
  readonly toolCalls?: readonly ToolCallRequest[];
  readonly usage?: Usage;
}

/**
 * A scripted GenerationResolver over a real AttemptLedger: each turn's calls
 * land in the open scope exactly like the tokencamp adapter's do (ADR-0007:
 * the loop's generate() calls accumulate into one attempt row's rawCalls).
 */
class FakeResolver implements AgentResolver {
  readonly messagesSeen: ChatMessage[][] = [];
  readonly toolsSeen: (readonly ToolDefinition[] | undefined)[] = [];
  readonly #ledger: AttemptLedger;
  readonly #turns: readonly ScriptedTurn[];
  #scope: (AttemptScope & { recordCall: (rawCall: AttemptRawCall) => void }) | null = null;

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
    this.#scope = scope;
    return scope;
  }

  async generate(call: GenerateCall): Promise<GenerateResult> {
    if (call.signal.aborted) {
      throw new AbortRunError("aborted before scripted response", call.instanceId, call.epoch);
    }
    this.messagesSeen.push([...call.messages]);
    this.toolsSeen.push(call.tools);
    const turn = this.#turns[this.messagesSeen.length - 1];
    if (turn === undefined) {
      throw new Error(`scripted turns exhausted (call ${this.messagesSeen.length})`);
    }
    const usage = turn.usage ?? ZERO_USAGE;
    const traceId = `trace-${this.messagesSeen.length}`;
    // Same shape the real adapter records: one raw call per successful turn.
    this.#scope?.recordCall({
      traceId,
      status: "ok" satisfies AttemptStatus,
      generationId: `gen-${this.messagesSeen.length}`,
      usage,
      latencyMs: 10,
      cfRay: null,
      xRequestId: null,
      settledGeneration: null,
      error: null,
    });
    return {
      content: turn.content ?? "",
      usage,
      finishReason: (turn.toolCalls?.length ?? 0) > 0 ? "tool_calls" : "stop",
      latencyMs: 10,
      providerResponseId: `gen-${this.messagesSeen.length}`,
      traceId,
      taskId: null,
      costAttribution: null,
      toolCalls: turn.toolCalls ?? [],
    };
  }

  /** Swap the scripted behavior for a throw (transport/systemic failure tests). */
  failOnTurn(turnNumber: number, error: Error, status: AttemptStatus = "transport-failed"): void {
    const original = this.generate.bind(this);
    this.generate = async (call: GenerateCall): Promise<GenerateResult> => {
      if (this.messagesSeen.length + 1 === turnNumber) {
        this.messagesSeen.push([...call.messages]);
        this.#scope?.recordCall({
          traceId: `trace-failed-${turnNumber}`,
          status,
          generationId: null,
          usage: ZERO_USAGE,
          latencyMs: 5,
          cfRay: null,
          xRequestId: null,
          settledGeneration: null,
          error: error.message,
        });
        throw error;
      }
      return original(call);
    };
  }
}

interface FakeSandbox {
  containerName: string;
  envActivation: string;
  execs: { argv: readonly string[]; stdin: string | null }[];
  exec: (
    argv: readonly string[],
    options: { timeoutMs: number; stdin?: string | null },
  ) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    wallClockMs: number;
  }>;
}

function fakeSandbox(
  results: Record<string, { stdout?: string; stderr?: string; exitCode?: number }> = {},
): FakeSandbox {
  const execs: { argv: readonly string[]; stdin: string | null }[] = [];
  return {
    containerName: "fake-container",
    envActivation: "",
    execs,
    exec: async (argv, options) => {
      execs.push({ argv, stdin: options.stdin ?? null });
      const command = argv.at(-1) ?? "";
      const scripted = Object.entries(results).find(([needle]) => command.includes(needle));
      return {
        exitCode: scripted?.[1]?.exitCode ?? 0,
        stdout: scripted?.[1]?.stdout ?? "",
        stderr: scripted?.[1]?.stderr ?? "",
        timedOut: false,
        wallClockMs: 7,
      };
    },
  };
}

function initialMessages(): readonly ChatMessage[] {
  return [
    { role: "system", content: renderSystemPrompt(DEFAULT_LOOP_SYSTEM_PROMPT, "Fix the bug.") },
    { role: "user", content: "Begin." },
  ];
}

interface Fixture {
  readonly rows: AttemptRecord[];
  run(
    turns: readonly ScriptedTurn[],
    overrides?: Partial<Parameters<typeof driveAgentLoop>[0]>,
  ): Promise<AgentLoopResult>;
  sandbox: FakeSandbox;
  lastResolver: FakeResolver;
}

function fixture(overrides?: {
  now?: () => number;
  extractOutput?: () => Promise<string | null>;
}): Fixture {
  const rows: AttemptRecord[] = [];
  const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
  const sandbox = fakeSandbox();
  const signal = new AbortController().signal;
  const extractOutput = overrides?.extractOutput ?? (async () => "PATCH-BYTES");
  let lastResolver: FakeResolver;
  const base = {
    runId: "run-1",
    benchmarkId: "agentic_repo_task",
    instanceId: "inst-1",
    epoch: 1,
    model: "fake/model",
    temperature: 0,
    sandbox,
    signal,
    tools: AGENTIC_TOOL_DEFINITIONS,
    budgets: DEFAULT_AGENT_LOOP_BUDGETS,
    sandboxSpec: "docker:4cpu:16gb",
    extractOutput,
    ...(overrides?.now !== undefined ? { now: overrides.now } : {}),
    messages: initialMessages(),
  };
  return {
    rows,
    sandbox,
    get lastResolver() {
      return lastResolver;
    },
    async run(turns, runOverrides) {
      const resolver = new FakeResolver(ledger, turns);
      lastResolver = resolver;
      return driveAgentLoop({ ...base, resolver, ...runOverrides });
    },
  };
}

describe("driveAgentLoop — the fixed loop (ADR-0007)", () => {
  test("tool call → result fed back → model stops: the row closes complete", async () => {
    const fx = fixture();
    const result = await fx.run([
      {
        content: "Let me write the fix.",
        toolCalls: [
          {
            id: "call-1",
            name: "write_file",
            arguments: '{"path": "hi.txt", "content": "hello"}',
          },
        ],
        usage: USAGE_A,
      },
      { content: "done", toolCalls: [], usage: USAGE_B },
    ]);

    expect(result.stopReason).toBe("model-stopped");
    expect(result.attemptStatus).toBe("ok");
    expect(result.output).toBe("PATCH-BYTES");
    expect(result.usage).toEqual(addUsage(USAGE_A, USAGE_B));
    expect(result.providerResponseId).toBe("gen-2");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]).toMatchObject({
      toolName: "write_file",
      exitCode: 0,
      wallClockMs: 7,
    });

    // The protocol: the assistant message (with its tool calls) precedes the
    // tool result message keyed by id, then the model sees the exchange.
    const [first, second] = fx.lastResolver.messagesSeen;
    expect(first).toEqual([...initialMessages()]);
    expect(second).toEqual([
      ...initialMessages(),
      {
        role: "assistant",
        content: "Let me write the fix.",
        toolCalls: [
          { id: "call-1", name: "write_file", arguments: '{"path": "hi.txt", "content": "hello"}' },
        ],
      },
      { role: "tool", toolCallId: "call-1", content: "" },
    ]);
    expect(fx.sandbox.execs).toHaveLength(1);
    expect(fx.sandbox.execs[0]!.stdin).toBe("hello");

    expect(fx.rows).toHaveLength(1);
    const row = fx.rows[0]!;
    expect(row.status).toBe("ok");
    expect(row.stopReason).toBe("model-stopped");
    expect(row.output).toBe("PATCH-BYTES");
    expect(row.toolCalls).toHaveLength(1);
    expect(row.sandboxSpec).toBe("docker:4cpu:16gb");
    expect(row.usage).toEqual(addUsage(USAGE_A, USAGE_B));
  });

  test("the loop passes the tool definitions through to every generate() call", async () => {
    const fx = fixture();
    await fx.run([
      { content: "", toolCalls: [{ id: "c", name: "list_files", arguments: "{}" }] },
      { content: "done", toolCalls: [] },
    ]);
    expect(fx.lastResolver.toolsSeen).toHaveLength(2);
    expect(fx.lastResolver.toolsSeen[0]).toBe(AGENTIC_TOOL_DEFINITIONS);
    expect(fx.lastResolver.toolsSeen[1]).toBe(AGENTIC_TOOL_DEFINITIONS);
  });

  test("a batch of tool calls executes sequentially, each result fed back under its own id", async () => {
    const fx = fixture();
    await fx.run([
      {
        toolCalls: [
          { id: "c1", name: "write_file", arguments: '{"path": "a.txt", "content": "A"}' },
          { id: "c2", name: "write_file", arguments: '{"path": "b.txt", "content": "B"}' },
        ],
      },
      { content: "done", toolCalls: [] },
    ]);
    expect(fx.sandbox.execs).toHaveLength(2);
    expect(fx.sandbox.execs[0]!.stdin).toBe("A");
    expect(fx.sandbox.execs[1]!.stdin).toBe("B");
    const second = fx.lastResolver.messagesSeen[1]!;
    expect(second.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual(["c1", "c2"]);
  });

  test("invalid JSON arguments surface as the tool result and a zero-time metering record", async () => {
    const fx = fixture();
    const result = await fx.run([
      { toolCalls: [{ id: "bad", name: "write_file", arguments: "{nope" }] },
      { content: "done", toolCalls: [] },
    ]);
    const second = fx.lastResolver.messagesSeen[1]!;
    const toolMessage = second.find((m) => m.role === "tool");
    expect(toolMessage?.content).toStartWith("Error: write_file:");
    expect(fx.sandbox.execs).toHaveLength(0);
    expect(result.toolCalls).toEqual([
      {
        toolName: "write_file",
        wallClockMs: 0,
        exitCode: null,
        stdoutTail: null,
        stderrTail: toolMessage?.content ?? null,
      },
    ]);
    expect(result.stopReason).toBe("model-stopped");
    expect(result.attemptStatus).toBe("ok");
  });

  test("unknown tool names and invalid ranges surface as errors, never crash the loop", async () => {
    const fx = fixture();
    const result = await fx.run([
      {
        toolCalls: [
          { id: "u", name: "rm_rf", arguments: "{}" },
          { id: "r", name: "read_file", arguments: '{"path": "a.py", "startLine": 0}' },
        ],
      },
      { content: "done", toolCalls: [] },
    ]);
    const second = fx.lastResolver.messagesSeen[1]!;
    const toolMessages = second.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]!.content).toContain("unknown tool");
    expect(toolMessages[1]!.content).toContain("startLine");
    expect(fx.sandbox.execs).toHaveLength(0);
    expect(result.toolCalls).toHaveLength(2);
    expect(result.attemptStatus).toBe("ok");
  });

  test("turn cap: 30 model calls max, the row still closes with the extracted patch", async () => {
    const fx = fixture();
    const toolsTurn: ScriptedTurn = {
      toolCalls: [{ id: "c", name: "list_files", arguments: "{}" }],
      usage: USAGE_A,
    };
    const turns = Array.from({ length: 40 }, () => toolsTurn);
    const result = await fx.run(turns);
    expect(fx.lastResolver.messagesSeen).toHaveLength(DEFAULT_AGENT_LOOP_BUDGETS.turnCap);
    expect(result.stopReason).toBe("turn-cap");
    expect(result.attemptStatus).toBe("ok");
    expect(result.output).toBe("PATCH-BYTES");
    expect(fx.rows[0]!.stopReason).toBe("turn-cap");
    expect(fx.rows[0]!.status).toBe("ok");
    const expectedUsage = turns
      .slice(0, DEFAULT_AGENT_LOOP_BUDGETS.turnCap)
      .reduce((acc, turn) => addUsage(acc, turn.usage ?? ZERO_USAGE), ZERO_USAGE);
    expect(fx.rows[0]!.usage).toEqual(expectedUsage);
  });

  test("tool-call cap: requests beyond the cap never execute", async () => {
    const fx = fixture();
    const calls = Array.from({ length: 105 }, (_, i) => ({
      id: `c${i}`,
      name: "list_files",
      arguments: "{}",
    }));
    const result = await fx.run([{ toolCalls: calls }, { content: "done", toolCalls: [] }]);
    expect(fx.sandbox.execs).toHaveLength(DEFAULT_AGENT_LOOP_BUDGETS.toolCallCap);
    expect(result.stopReason).toBe("tool-call-cap");
    expect(result.toolCalls).toHaveLength(DEFAULT_AGENT_LOOP_BUDGETS.toolCallCap);
  });

  test("epoch clock cap: the loop stops before the next model call once time is up", async () => {
    let tick = 0;
    const fx = fixture({
      now: () => {
        tick += 500;
        return tick;
      },
    });
    const toolsTurn: ScriptedTurn = {
      toolCalls: [{ id: "c", name: "list_files", arguments: "{}" }],
    };
    // Each turn burns 2×500ms = 1s of fake clock (generate check + tool check).
    const turns = Array.from({ length: 2000 }, () => toolsTurn);
    const result = await fx.run(turns, {
      budgets: { ...DEFAULT_AGENT_LOOP_BUDGETS, epochCapMs: 1800 },
    });
    expect(result.stopReason).toBe("epoch-clock");
    expect(fx.lastResolver.messagesSeen.length).toBeLessThan(30);
    expect(result.attemptStatus).toBe("ok");
  });

  test("transport failure mid-loop: the epoch concludes with a transport-failed row and the patch", async () => {
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const first: ScriptedTurn = {
      toolCalls: [{ id: "c", name: "write_file", arguments: '{"path": "x.txt", "content": "hi"}' }],
      usage: USAGE_A,
    };
    const resolver = new FakeResolver(ledger, [first, first, first]);
    // Patched before the loop starts: turn 2 throws after recording its try.
    resolver.failOnTurn(2, new TransportFailedError("transport exhausted", "inst-1", 1));
    const result = await driveAgentLoop({
      runId: "run-1",
      benchmarkId: "agentic_repo_task",
      instanceId: "inst-1",
      epoch: 1,
      model: "fake/model",
      temperature: 0,
      resolver,
      sandbox: fakeSandbox(),
      signal: new AbortController().signal,
      tools: AGENTIC_TOOL_DEFINITIONS,
      budgets: DEFAULT_AGENT_LOOP_BUDGETS,
      sandboxSpec: "docker:4cpu:16gb",
      extractOutput: async () => "PATCH-BYTES",
      messages: initialMessages(),
    });

    expect(result.stopReason).toBe("transport-failed");
    expect(result.attemptStatus).toBe("transport-failed");
    expect(result.output).toBe("PATCH-BYTES");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.status).toBe("transport-failed");
    expect(row.stopReason).toBe("transport-failed");
    expect(row.output).toBe("PATCH-BYTES");
    // rawCalls: the successful first turn + the failed try — spend recorded.
    expect(row.rawCalls).toHaveLength(2);
    expect(row.rawCalls.map((call) => call.status)).toEqual(["ok", "transport-failed"]);
    expect(row.usage).toEqual(USAGE_A);
  });

  test("run abort mid-loop: row closed with spend so far, output null, error rethrown", async () => {
    const controller = new AbortController();
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const resolver = new FakeResolver(ledger, [
      { toolCalls: [{ id: "c", name: "list_files", arguments: "{}" }] },
      { toolCalls: [{ id: "c", name: "list_files", arguments: "{}" }] },
    ]);
    // Abort after the first turn completes.
    const originalGenerate = resolver.generate.bind(resolver);
    resolver.generate = async (call: GenerateCall) => {
      if (resolver.messagesSeen.length === 1) {
        await originalGenerate(call);
        controller.abort();
        // Re-issue with the now-aborted signal — the loop must throw.
        return originalGenerate(call);
      }
      return originalGenerate(call);
    };
    const extractionCalls: number[] = [];
    const promise = driveAgentLoop({
      runId: "run-1",
      benchmarkId: "agentic_repo_task",
      instanceId: "inst-1",
      epoch: 1,
      model: "fake/model",
      temperature: 0,
      resolver,
      sandbox: fakeSandbox(),
      signal: controller.signal,
      tools: AGENTIC_TOOL_DEFINITIONS,
      budgets: DEFAULT_AGENT_LOOP_BUDGETS,
      sandboxSpec: "docker:4cpu:16gb",
      extractOutput: async () => {
        extractionCalls.push(1);
        return "SHOULD-NOT-EXTRACT";
      },
      messages: initialMessages(),
    });
    expect(promise).rejects.toThrow(AbortRunError);
    await promise.catch(() => {});
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("systemic-error");
    expect(rows[0]!.stopReason).toBe("aborted");
    expect(rows[0]!.output).toBeNull();
    expect(rows[0]!.toolCalls).toHaveLength(1);
    expect(extractionCalls).toHaveLength(0);
  });

  test("a failed patch extraction still closes the row — spend recorded, output null — then rethrows", async () => {
    const fx = fixture({
      extractOutput: async () => {
        throw new Error("outcome patch extraction failed (git diff exited 128): No such container");
      },
    });
    const promise = fx.run([{ content: "Done.", toolCalls: [], usage: USAGE_A }]);
    expect(promise).rejects.toThrow(/outcome patch extraction failed/);
    await promise.catch(() => {});

    // The extraction failure is harness failure, not a model outcome — but the
    // epoch's spend is real, so the row closes exactly once (the loop's own
    // contract) before the failure surfaces.
    expect(fx.rows).toHaveLength(1);
    const row = fx.rows[0]!;
    expect(row.status).toBe("ok");
    expect(row.stopReason).toBe("model-stopped");
    expect(row.output).toBeNull();
    expect(row.usage).toEqual(USAGE_A);
    expect(row.rawCalls).toHaveLength(1);
  });

  test("extraction failure after a transport failure still closes the row (status transport-failed)", async () => {
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const resolver = new FakeResolver(ledger, [{ content: "never", toolCalls: [] }]);
    resolver.failOnTurn(1, new TransportFailedError("transport exhausted", "inst-1", 1));
    const promise = driveAgentLoop({
      runId: "run-1",
      benchmarkId: "agentic_repo_task",
      instanceId: "inst-1",
      epoch: 1,
      model: "fake/model",
      temperature: 0,
      resolver,
      sandbox: fakeSandbox(),
      signal: new AbortController().signal,
      tools: AGENTIC_TOOL_DEFINITIONS,
      budgets: DEFAULT_AGENT_LOOP_BUDGETS,
      sandboxSpec: "docker:4cpu:16gb",
      extractOutput: async () => {
        throw new Error("outcome patch extraction failed (git diff exited 128)");
      },
      messages: initialMessages(),
    });
    expect(promise).rejects.toThrow(/outcome patch extraction failed/);
    await promise.catch(() => {});

    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("transport-failed");
    expect(rows[0]!.stopReason).toBe("transport-failed");
    expect(rows[0]!.output).toBeNull();
    expect(rows[0]!.rawCalls.map((call) => call.status)).toEqual(["transport-failed"]);
  });

  test("spend guard: already at the cap — no model call, the row still closes and verifies", async () => {
    const fx = fixture();
    const result = await fx.run([{ content: "unused" }], { budget: { exceeded: true } });

    expect(result.stopReason).toBe("spend-cap");
    expect(result.attemptStatus).toBe("ok");
    expect(result.usage).toEqual(ZERO_USAGE);
    expect(fx.lastResolver.messagesSeen).toHaveLength(0);
    // Budget exhaustion still produces the outcome: the patch is extracted and
    // verified, the flag discloses why the loop stopped (ADR-0007).
    expect(result.output).toBe("PATCH-BYTES");
    expect(fx.rows).toHaveLength(1);
    expect(fx.rows[0]!.stopReason).toBe("spend-cap");
    expect(fx.rows[0]!.status).toBe("ok");
  });

  test("spend guard: checked between turns — the cap stops the next model call", async () => {
    const fx = fixture();
    let reads = 0;
    const budget = {
      get exceeded(): boolean {
        return reads++ > 0;
      },
    };
    const result = await fx.run(
      [
        { toolCalls: [{ id: "c1", name: "list_files", arguments: "{}" }], usage: USAGE_A },
        { content: "must never be requested", usage: USAGE_B },
      ],
      { budget },
    );

    expect(result.stopReason).toBe("spend-cap");
    expect(fx.lastResolver.messagesSeen).toHaveLength(1);
    expect(result.usage).toEqual(USAGE_A);
    expect(fx.rows).toHaveLength(1);
    expect(fx.rows[0]!.stopReason).toBe("spend-cap");
    expect(fx.rows[0]!.output).toBe("PATCH-BYTES");
  });

  test("context overflow ends the epoch as a disclosed outcome, never the run", async () => {
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const resolver = new FakeResolver(ledger, [
      { toolCalls: [{ id: "c1", name: "list_files", arguments: "{}" }], usage: USAGE_A },
      { content: "unused" },
    ]);
    resolver.failOnTurn(
      2,
      new ContextOverflowError("HTTP 400: context_length_exceeded", "inst-1", 1),
      "context-limit",
    );
    const result = await driveAgentLoop({
      runId: "run-1",
      benchmarkId: "agentic_repo_task",
      instanceId: "inst-1",
      epoch: 1,
      model: "fake/model",
      temperature: 0,
      resolver,
      sandbox: fakeSandbox(),
      signal: new AbortController().signal,
      tools: AGENTIC_TOOL_DEFINITIONS,
      budgets: DEFAULT_AGENT_LOOP_BUDGETS,
      sandboxSpec: "docker:4cpu:16gb",
      extractOutput: async () => "PATCH-BYTES",
      messages: initialMessages(),
    });

    expect(result.stopReason).toBe("context-limit");
    expect(result.attemptStatus).toBe("ok");
    expect(result.output).toBe("PATCH-BYTES");
    expect(result.usage).toEqual(USAGE_A);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("ok");
    expect(rows[0]!.stopReason).toBe("context-limit");
    // The overflowed call failed and was not billed; the earlier turns were.
    expect(rows[0]!.rawCalls.map((call) => call.status)).toEqual(["ok", "context-limit"]);
  });

  test("a content-filtered call ends the epoch as a disclosed outcome, never the run", async () => {
    // Calibration #26 discovered upstream moderation refusals (zhipu 400
    // 敏感内容): instance-specific, so the epoch concludes on whatever work
    // happened and the run continues — same shape as the overflow above.
    const rows: AttemptRecord[] = [];
    const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
    const resolver = new FakeResolver(ledger, [
      { toolCalls: [{ id: "c1", name: "list_files", arguments: "{}" }], usage: USAGE_A },
      { content: "unused" },
    ]);
    resolver.failOnTurn(
      2,
      new ContentFilteredError("HTTP 400: 敏感内容 refusal", "inst-1", 1),
      "content-filtered",
    );
    const result = await driveAgentLoop({
      runId: "run-1",
      benchmarkId: "agentic_repo_task",
      instanceId: "inst-1",
      epoch: 1,
      model: "fake/model",
      temperature: 0,
      resolver,
      sandbox: fakeSandbox(),
      signal: new AbortController().signal,
      tools: AGENTIC_TOOL_DEFINITIONS,
      budgets: DEFAULT_AGENT_LOOP_BUDGETS,
      sandboxSpec: "docker:4cpu:16gb",
      extractOutput: async () => "PATCH-BYTES",
      messages: initialMessages(),
    });

    expect(result.stopReason).toBe("content-filtered");
    expect(result.attemptStatus).toBe("ok");
    expect(result.output).toBe("PATCH-BYTES");
    expect(result.usage).toEqual(USAGE_A);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("ok");
    expect(rows[0]!.stopReason).toBe("content-filtered");
    expect(rows[0]!.rawCalls.map((call) => call.status)).toEqual(["ok", "content-filtered"]);
  });

  test("a model that stops immediately still produces its row — measured, never special-cased", async () => {
    const fx = fixture();
    const result = await fx.run([{ content: "I cannot use tools.", toolCalls: [] }]);
    expect(result.stopReason).toBe("model-stopped");
    expect(result.finalContent).toBe("I cannot use tools.");
    expect(result.toolCalls).toHaveLength(0);
    expect(fx.sandbox.execs).toHaveLength(0);
    expect(fx.rows[0]!.status).toBe("ok");
  });
});
