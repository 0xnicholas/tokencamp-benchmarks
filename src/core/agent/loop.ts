/**
 * The fixed agent loop (ADR-0007 "The fixed agent loop"): the harness drives
 * OpenAI tool-calling over the resolver's non-streaming `generate()` — one
 * turn = one model call plus sequential execution of the tool calls it
 * requested, results fed back as tool messages. Hard budgets end the loop but
 * never drop the epoch: every exit path closes the attempt scope, so the row
 * always records (ADR-0005's never-drop-a-row policy) with `stopReason`
 * disclosing why the loop stopped.
 *
 * The loop owns the attempt scope's lifecycle: `beginAttempt` before the first
 * call, `finish` exactly once — on completion, on budget exhaustion, on
 * transport failure, even when the run aborts mid-epoch. Spend that happened
 * is spend that is recorded. A patch extraction that fails (the container died,
 * git itself failed) also leaves the row closed — output null — and then
 * rethrows: the failure belongs to the harness, but dropping the row would
 * vanish spend that was already paid.
 *
 * Invalid tool calls (unparseable JSON, unknown tool, bad arguments) are
 * model outcomes: the error text feeds back as the tool result and the turn
 * is billed — never special-cased, never a crash (ADR-0007).
 */

import {
  AbortRunError,
  ContentFilteredError,
  ContextOverflowError,
  TransportFailedError,
} from "../errors";
import type {
  AttemptStatus,
  AttemptStopReason,
  ChatMessage,
  GenerateCall,
  GenerationResolver,
  SpendGuard,
  ToolCallMetering,
  ToolDefinition,
  Usage,
} from "../types";
import type { AttemptScope } from "../types";
import { runTool, type ToolSandbox } from "../sandbox/tools";
import { parseToolArguments } from "./tools";

/** Hard loop budgets (ADR-0007), all CLI-overridable via the benchmark wiring. */
export interface AgentLoopBudgets {
  /** Maximum model calls per epoch. */
  readonly turnCap: number;
  /** Maximum tool calls the model may request per epoch (executed or invalid). */
  readonly toolCallCap: number;
  /** Per-tool-call wall-clock timeout, passed through to the sandbox exec. */
  readonly toolTimeoutMs: number;
  /** Epoch wall-clock cap, measured from loop start (container startup excluded). */
  readonly epochCapMs: number;
}

export const DEFAULT_AGENT_LOOP_BUDGETS: AgentLoopBudgets = {
  turnCap: 30,
  toolCallCap: 100,
  toolTimeoutMs: 600_000,
  epochCapMs: 1_800_000,
};

/**
 * The resolver contract the loop drives: generation plus the per-epoch attempt
 * scope (ADR-0007) — while open, every generate() call accumulates into one
 * attempt row's rawCalls instead of standalone rows. Satisfied structurally by
 * `TokencampResolver`.
 */
export interface AgentResolver extends GenerationResolver {
  readonly beginAttempt: (key: {
    readonly runId: string;
    readonly benchmarkId: string;
    readonly model: string;
    readonly instanceId: string;
    readonly epoch: number;
  }) => AttemptScope;
}

export interface AgentLoopInput {
  readonly runId: string;
  readonly benchmarkId: string;
  readonly instanceId: string;
  readonly epoch: number;
  readonly model: string;
  readonly temperature: number;
  readonly resolver: AgentResolver;
  /** Bound view of the epoch's container — every tool call executes inside it. */
  readonly sandbox: ToolSandbox;
  readonly signal: AbortSignal;
  /** The initial messages (system prompt + kickoff user message). */
  readonly messages: readonly ChatMessage[];
  /** The OpenAI tools offered to the model (the five-tool allowlist). */
  readonly tools: readonly ToolDefinition[];
  readonly budgets: AgentLoopBudgets;
  /** Which sandbox spec prices this epoch's toolCalls (ADR-0006); null = tool-free. */
  readonly sandboxSpec: string | null;
  /**
   * The run-level spend guard (ADR-0006): checked between turns, so one epoch
   * cannot spend its way past `--max-spend-usd` while in flight. The guard
   * only refuses *new* work — the epoch still closes, extracts, and verifies.
   */
  readonly budget?: SpendGuard;
  /**
   * Produces the attempt's output just before the attempt row closes — the
   * working-tree patch extraction (ADR-0007 "Outcome artifact"). Skipped when
   * the run is aborting (no outcome was produced to extract).
   */
  readonly extractOutput?: () => Promise<string | null>;
  /** Injectable clock for the epoch wall-clock budget (tests; default Date.now). */
  readonly now?: () => number;
}

export interface AgentLoopResult {
  /** Why the loop stopped — the attempt row's stopReason. */
  readonly stopReason: AttemptStopReason;
  /** ok, or transport-failed when the transport gave out mid-loop (row + outcome agree). */
  readonly attemptStatus: AttemptStatus;
  /** The extracted output (the patch); null when none was produced or extracted. */
  readonly output: string | null;
  /** Usage summed over the loop's successful model calls. */
  readonly usage: Usage;
  /** Loop wall-clock, model calls and tool execution included (container startup excluded). */
  readonly latencyMs: number;
  /** Generation id of the last successful model call. */
  readonly providerResponseId: string | null;
  /** Per-call metering records from the sandbox driver — the Tool Cost input. */
  readonly toolCalls: readonly ToolCallMetering[];
  /** The model's final assistant text (its summary); null when it never produced one. */
  readonly finalContent: string | null;
}

const ZERO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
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

/**
 * Drive one agentic epoch to completion. Throws only for run-level conditions
 * (AbortRunError — the runner aborts the run; or unexpected internal errors,
 * which fail fast): a mid-loop transport failure is an epoch outcome, not a
 * run failure — the loop closes the row and returns it.
 */
export async function driveAgentLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  if (input.resolver.beginAttempt === undefined) {
    throw new Error(
      "the agentic loop requires a resolver with beginAttempt — attempt scoping is ADR-0007's one-row-per-epoch contract",
    );
  }
  const now = input.now ?? Date.now;
  const startedAt = now();
  const scope = input.resolver.beginAttempt({
    runId: input.runId,
    benchmarkId: input.benchmarkId,
    model: input.model,
    instanceId: input.instanceId,
    epoch: input.epoch,
  });

  const messages: ChatMessage[] = [...input.messages];
  const metering: ToolCallMetering[] = [];
  let usage: Usage = ZERO_USAGE;
  let providerResponseId: string | null = null;
  let finalContent: string | null = null;
  let stopReason: AttemptStopReason | null = null;
  let status: AttemptStatus = "ok";
  let toolRequests = 0;

  const close = async (): Promise<AgentLoopResult> => {
    const latencyMs = now() - startedAt;
    // Abort/systemic exits skip extraction: the run is dying, and no outcome
    // was produced to hand to verification.
    const extract = input.extractOutput !== undefined && status !== "systemic-error";
    let output: string | null = null;
    let extractionError: unknown = null;
    if (extract) {
      try {
        output = await input.extractOutput!();
      } catch (error) {
        // Extraction is harness failure, not a model outcome: the row closes
        // anyway (ADR-0005 never drops a row; the epoch's spend is real), the
        // patch is recorded as absent, and the failure surfaces afterwards so
        // it can never be mistaken for an empty trajectory.
        extractionError = error;
      }
    }
    scope.finish({
      status,
      output,
      usage,
      latencyMs,
      providerResponseId,
      toolCalls: metering,
      sandboxSpec: input.sandboxSpec,
      stopReason,
    });
    if (extractionError !== null) {
      throw extractionError;
    }
    return {
      stopReason: stopReason ?? "model-stopped",
      attemptStatus: status,
      output,
      usage,
      latencyMs,
      providerResponseId,
      toolCalls: [...metering],
      finalContent,
    };
  };

  const generateCall = (messages: readonly ChatMessage[]): GenerateCall => ({
    runId: input.runId,
    benchmarkId: input.benchmarkId,
    instanceId: input.instanceId,
    epoch: input.epoch,
    model: input.model,
    temperature: input.temperature,
    messages,
    signal: input.signal,
    tools: input.tools,
  });

  const epochClockExceeded = (): boolean => now() - startedAt >= input.budgets.epochCapMs;
  const ensureNotAborted = (): void => {
    if (input.signal.aborted) {
      throw new AbortRunError(
        `run aborted during the agent loop (${input.instanceId} epoch ${input.epoch})`,
        input.instanceId,
        input.epoch,
      );
    }
  };

  try {
    for (let turn = 1; turn <= input.budgets.turnCap; turn++) {
      ensureNotAborted();
      if (input.budget?.exceeded) {
        // The run reached --max-spend-usd: refuse the next turn (the #13 guard's
        // in-flight rule), but the epoch still concludes and verifies.
        stopReason = "spend-cap";
        break;
      }
      if (epochClockExceeded()) {
        stopReason = "epoch-clock";
        break;
      }
      const result = await input.resolver.generate(generateCall(messages));
      usage = addUsage(usage, result.usage);
      if (result.providerResponseId !== null) {
        providerResponseId = result.providerResponseId;
      }

      if (result.toolCalls.length === 0) {
        // No tool calls = the model is done (finish_reason stop). Its final
        // text is the loop's disclosure; the patch is the outcome, not this.
        stopReason = "model-stopped";
        finalContent = result.content;
        messages.push({ role: "assistant", content: result.content });
        break;
      }

      messages.push({ role: "assistant", content: result.content, toolCalls: result.toolCalls });

      let capped = false;
      for (const call of result.toolCalls) {
        if (toolRequests >= input.budgets.toolCallCap) {
          stopReason = "tool-call-cap";
          capped = true;
          break;
        }
        toolRequests++;
        ensureNotAborted();
        if (epochClockExceeded()) {
          stopReason = "epoch-clock";
          capped = true;
          break;
        }
        const parsed = parseToolArguments(call.name, call.arguments);
        if (!parsed.ok) {
          // Invalid model emission: surfaced as the tool result, billed as a
          // (zero-time) tool call — never special-cased, never a crash.
          metering.push({
            toolName: call.name,
            wallClockMs: 0,
            exitCode: null,
            stdoutTail: null,
            stderrTail: parsed.error,
          });
          messages.push({ role: "tool", toolCallId: call.id, content: parsed.error });
          continue;
        }
        const toolResult = await runTool(
          input.sandbox,
          parsed.call.name,
          parsed.call.args,
          input.budgets.toolTimeoutMs,
        );
        metering.push(toolResult.metering);
        messages.push({ role: "tool", toolCallId: call.id, content: toolResult.output });
      }
      if (capped) {
        break;
      }
    }
    // Fell out of the turn loop: the model still wanted to work at the cap.
    stopReason ??= "turn-cap";
  } catch (error) {
    if (error instanceof ContextOverflowError) {
      // The conversation outgrew the model's window. ADR-0007 sets no token cap,
      // so this is the epoch's outcome, not a run failure: close with the patch
      // from whatever work happened and let verification grade it.
      stopReason = "context-limit";
      return await close();
    }
    if (error instanceof ContentFilteredError) {
      // An upstream content-filter refusal is instance-specific moderation of
      // this input (calibration #26): the epoch concludes on whatever work
      // happened, disclosed by the stopReason, and the run continues.
      stopReason = "content-filtered";
      return await close();
    }
    if (error instanceof TransportFailedError) {
      // Transport gave out mid-loop: the epoch still concludes — row closed
      // with the patch extracted from whatever work happened (never dropped).
      status = "transport-failed";
      stopReason = "transport-failed";
      return await close();
    }
    // AbortRunError (systemic 4xx, run abort) or an unexpected internal error:
    // close the row with the spend recorded so far, then let the runner's
    // policy apply (aborts end the run; unexpected errors fail fast).
    status = "systemic-error";
    stopReason = "aborted";
    await close();
    throw error;
  }
  return await close();
}
