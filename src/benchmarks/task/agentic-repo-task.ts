/**
 * The agentic repo task benchmark (ADR-0007, ticket #19): the fixed loop over
 * the sandbox driver's five-tool execution, one epoch = one attempt row, and
 * the single-shot degenerate form (calibration-only in v1).
 *
 * Two registered forms:
 * - `agentic_repo_task` — full loop over the **first-report subset** (50
 *   instances): the instance set the first Task Economics Report runs.
 * - `agentic_repo_task_single_shot` — no tools, one call, the emitted text is
 *   the patch, over the **full frozen seed** (300 instances): the calibration
 *   form (ADR-0007 "the single-shot form runs only in the calibration run in
 *   v1"; ticket #26 runs every task benchmark's instances, so the form that
 *   fills difficulty tiers must load them all).
 *
 * Sandbox startup and pulls are harness overhead; only the loop's per-call
 * metering records are the Tool Cost input (ADR-0006). Verification runs in a
 * fresh container and is likewise overhead, never tool cost.
 */

import path from "node:path";
import { loadInstanceFile, VERIFIER_PARAMS, type AgenticInstance } from "../../core/datasets";
import {
  DockerCli,
  SANDBOX_SPEC_V1,
  SWEBENCH_ENV_ACTIVATION,
  type ExecOptions,
  type ExecResult,
} from "../../core/sandbox/docker";
import { extractOutcomePatch } from "../../core/sandbox/outcome";
import { sessionFor } from "../../core/sandbox/tools";
import { runSwebenchVerification } from "../../core/sandbox/swebench-verify";
import { runVerifier } from "../../core/verifiers";
import {
  DEFAULT_AGENT_LOOP_BUDGETS,
  driveAgentLoop,
  type AgentLoopBudgets,
} from "../../core/agent/loop";
import { AGENTIC_TOOL_DEFINITIONS } from "../../core/agent/tools";
import {
  DEFAULT_LOOP_SYSTEM_PROMPT,
  DEFAULT_SINGLE_SHOT_SYSTEM_PROMPT,
  renderSystemPrompt,
  type PromptTemplate,
} from "../../core/agent/prompt";
import { registerBenchmark } from "../../core/registry";
import type {
  AttemptVerification,
  Benchmark,
  BenchmarkInstance,
  InstanceContext,
  InstanceOutcome,
  SpendGuard,
} from "../../core/types";

/**
 * What the agentic benchmark needs from the container layer — structural, so
 * tests inject fakes; `DockerCli` satisfies it directly.
 */
export interface AgenticSandboxHost {
  readonly imageRef: (image: import("../../core/datasets").AgenticImageRef) => string;
  readonly prepareImage: (ref: string) => Promise<void>;
  readonly createContainer: (
    name: string,
    ref: string,
    options?: { entrypoint?: string; keepalive?: readonly string[] },
  ) => Promise<{ name: string }>;
  readonly destroy: (name: string) => Promise<void>;
  readonly exec: (
    containerName: string,
    argv: readonly string[],
    options: ExecOptions,
  ) => Promise<ExecResult>;
}

export interface AgenticBenchmarkOptions {
  /** CLI-overridable loop budgets (loop form only); defaults are ADR-0007's. */
  readonly budgets?: Partial<AgentLoopBudgets>;
  /**
   * The run-level spend guard (ADR-0006), checked between the loop's turns so
   * one epoch cannot spend past `--max-spend-usd` in flight. Runtime state,
   * never part of the configuration snapshot (it does not change what runs).
   */
  readonly budget?: SpendGuard;
  /** Container layer; default is the Docker CLI wrapper. */
  readonly host?: AgenticSandboxHost;
  /** Dataset root; default "datasets". */
  readonly datasetRoot?: string;
  /** Instance-file path relative to datasetRoot; defaults per form. */
  readonly datasetPath?: string;
  /** Shell prefix activating the eval image's testbed env (fixtures opt out with ""). */
  readonly envActivation?: string;
}

/** The agentic task configuration — serialized into the config snapshot (configHash). */
export interface AgenticTaskConfiguration {
  readonly form: "loop" | "single_shot";
  readonly systemPrompt: PromptTemplate;
  readonly budgets: AgentLoopBudgets | null;
  readonly sandboxSpec: string | null;
}

export const AGENTIC_REPO_TASK_ID = "agentic_repo_task";
export const AGENTIC_REPO_TASK_SINGLE_SHOT_ID = "agentic_repo_task_single_shot";

const FIRST_REPORT_DATASET = "agentic_repo_task/swebench-lite-first-report/instances.jsonl";
const FULL_DATASET = "agentic_repo_task/swebench-lite/instances.jsonl";

/** Load an instance file and require every row to be an agentic instance. */
function loadAgenticInstances(file: string): readonly AgenticInstance[] {
  const instances = loadInstanceFile(file);
  const wrong = instances.filter((instance) => instance.task_type !== "agentic_repo_task");
  if (wrong.length > 0) {
    throw new Error(
      `${file}: ${wrong.length} instance(s) are not agentic_repo_task — the agentic benchmark runs the frozen agentic dataset only (first wrong id: ${String((wrong[0] as { id?: unknown }).id)})`,
    );
  }
  return instances as AgenticInstance[];
}

/** The ADR-0007 verification budgets, from the dataset's pinned verifier params. */
function swebenchVerifierBudgets(): { perTestTimeoutMs: number; suiteTimeoutMs: number } {
  const params = VERIFIER_PARAMS.swebench_test_suite;
  return {
    perTestTimeoutMs: Number(params.per_test_timeout_s) * 1000,
    suiteTimeoutMs: Number(params.total_timeout_s) * 1000,
  };
}

function tiersOf(instances: readonly AgenticInstance[]): ReadonlyMap<string, string> {
  const tiers = new Map<string, string>();
  for (const instance of instances) {
    if (instance.difficulty !== null) {
      tiers.set(instance.id, instance.difficulty.tier);
    }
  }
  return tiers;
}

/** The initial conversation: rendered system prompt + a one-line kickoff. */
function initialMessages(
  template: PromptTemplate,
  instance: AgenticInstance,
): readonly InstanceContextMessage[] {
  return [
    {
      role: "system",
      content: renderSystemPrompt(template, instance.initial_state.problem_statement),
    },
    { role: "user", content: "Begin." },
  ];
}

type InstanceContextMessage = { readonly role: "system" | "user"; readonly content: string };

/**
 * The full-loop form: one container per epoch, the fixed loop inside it, the
 * working-tree diff as the outcome. Verification spins a fresh container.
 */
export function createAgenticRepoTaskBenchmark(options: AgenticBenchmarkOptions = {}): Benchmark & {
  readonly taskConfiguration: AgenticTaskConfiguration;
  readonly instanceTiers: () => Promise<ReadonlyMap<string, string>>;
} {
  const budgets: AgentLoopBudgets = { ...DEFAULT_AGENT_LOOP_BUDGETS, ...options.budgets };
  const host = options.host ?? new DockerCli();
  const envActivation = options.envActivation ?? SWEBENCH_ENV_ACTIVATION;
  const file = path.join(
    options.datasetRoot ?? "datasets",
    options.datasetPath ?? FIRST_REPORT_DATASET,
  );

  const taskConfiguration: AgenticTaskConfiguration = {
    form: "loop",
    systemPrompt: DEFAULT_LOOP_SYSTEM_PROMPT,
    budgets,
    sandboxSpec: SANDBOX_SPEC_V1,
  };

  return {
    meta: {
      id: AGENTIC_REPO_TASK_ID,
      layer: "task",
      defaultEpochs: 3,
      temperature: 0,
    },
    taskConfiguration,
    loadInstances: async () => loadAgenticInstances(file),
    instanceTiers: async () => tiersOf(await loadAgenticInstances(file)),
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const agentic = instance as AgenticInstance;
      const imageRef = host.imageRef(agentic.initial_state.image);
      await host.prepareImage(imageRef);
      const container = await host.createContainer(
        `tokencamp-agent-${crypto.randomUUID().slice(0, 8)}`,
        imageRef,
      );
      try {
        const sandbox = sessionFor(
          (name, argv, execOptions) => host.exec(name, argv, execOptions),
          container.name,
          envActivation,
        );
        // The outcome extractor's view: one shell command, working dir /testbed.
        const patchSandbox = {
          exec: (command: string, execOptions?: ExecOptions) =>
            host.exec(container.name, ["sh", "-c", command], execOptions ?? { timeoutMs: 120_000 }),
        };
        const result = await driveAgentLoop({
          runId: ctx.runId,
          benchmarkId: AGENTIC_REPO_TASK_ID,
          instanceId: instance.id,
          epoch: ctx.epoch,
          model: ctx.model,
          temperature: ctx.temperature,
          resolver: ctx.resolver as Parameters<typeof driveAgentLoop>[0]["resolver"],
          sandbox,
          signal: ctx.signal,
          messages: initialMessages(DEFAULT_LOOP_SYSTEM_PROMPT, agentic),
          tools: AGENTIC_TOOL_DEFINITIONS,
          budgets,
          sandboxSpec: SANDBOX_SPEC_V1,
          ...(options.budget !== undefined ? { budget: options.budget } : {}),
          extractOutput: () => extractOutcomePatch(patchSandbox, agentic.initial_state.base_commit),
        });
        return {
          status: result.attemptStatus === "ok" ? "ok" : "transport-failed",
          content: result.output,
          usage: result.usage,
          latencyMs: result.latencyMs,
          providerResponseId: result.providerResponseId,
        };
      } finally {
        await host.destroy(container.name);
      }
    },
    verifyOutcome: async (
      instance: BenchmarkInstance,
      outcome: InstanceOutcome,
    ): Promise<AttemptVerification | null> => {
      const agentic = instance as AgenticInstance;
      const imageRef = host.imageRef(agentic.initial_state.image);
      await host.prepareImage(imageRef);
      // Fresh container from the same image, network off (ADR-0007); the
      // DockerCli satisfies VerifyHost structurally.
      const verified = await runSwebenchVerification(
        host as never,
        imageRef,
        agentic,
        outcome.content,
        swebenchVerifierBudgets(),
        { envActivation },
      );
      return runVerifier(agentic, outcome.content, { testResults: verified.results });
    },
  };
}

/**
 * The single-shot degenerate form (ADR-0007): no tools, one call, the emitted
 * text is the patch. Calibration-only in v1 — the first report runs full-loop
 * configs only.
 */
export function createAgenticRepoTaskSingleShotBenchmark(
  options: AgenticBenchmarkOptions = {},
): Benchmark & {
  readonly taskConfiguration: AgenticTaskConfiguration;
  readonly instanceTiers: () => Promise<ReadonlyMap<string, string>>;
} {
  const host = options.host ?? new DockerCli();
  const envActivation = options.envActivation ?? SWEBENCH_ENV_ACTIVATION;
  const file = path.join(options.datasetRoot ?? "datasets", options.datasetPath ?? FULL_DATASET);

  const taskConfiguration: AgenticTaskConfiguration = {
    form: "single_shot",
    systemPrompt: DEFAULT_SINGLE_SHOT_SYSTEM_PROMPT,
    budgets: null,
    sandboxSpec: null,
  };

  return {
    meta: {
      id: AGENTIC_REPO_TASK_SINGLE_SHOT_ID,
      layer: "task",
      defaultEpochs: 3,
      temperature: 0,
    },
    taskConfiguration,
    loadInstances: async () => loadAgenticInstances(file),
    instanceTiers: async () => tiersOf(await loadAgenticInstances(file)),
    runInstance: async (
      instance: BenchmarkInstance,
      ctx: InstanceContext,
    ): Promise<InstanceOutcome> => {
      const agentic = instance as AgenticInstance;
      // No tools, no scope: the resolver records the standalone attempt row
      // (per-try rows on retry — retries never vanish from CPET).
      const result = await ctx.resolver.generate({
        runId: ctx.runId,
        benchmarkId: AGENTIC_REPO_TASK_SINGLE_SHOT_ID,
        instanceId: instance.id,
        epoch: ctx.epoch,
        model: ctx.model,
        temperature: ctx.temperature,
        messages: initialMessages(DEFAULT_SINGLE_SHOT_SYSTEM_PROMPT, agentic),
        signal: ctx.signal,
      });
      // The emitted text IS the patch — verbatim, no extraction, no cleanup.
      return {
        status: "ok",
        content: result.content,
        usage: result.usage,
        latencyMs: result.latencyMs,
        providerResponseId: result.providerResponseId,
      };
    },
    verifyOutcome: async (
      instance: BenchmarkInstance,
      outcome: InstanceOutcome,
    ): Promise<AttemptVerification | null> => {
      const agentic = instance as AgenticInstance;
      const imageRef = host.imageRef(agentic.initial_state.image);
      await host.prepareImage(imageRef);
      const verified = await runSwebenchVerification(
        host as never,
        imageRef,
        agentic,
        outcome.content,
        swebenchVerifierBudgets(),
        { envActivation },
      );
      return runVerifier(agentic, outcome.content, { testResults: verified.results });
    },
  };
}

/** Registers both forms in the name-keyed registry (CLI entry point). */
export function registerAgenticBenchmarks(options: AgenticBenchmarkOptions = {}): void {
  registerBenchmark(createAgenticRepoTaskBenchmark(options));
  registerBenchmark(createAgenticRepoTaskSingleShotBenchmark(options));
}
