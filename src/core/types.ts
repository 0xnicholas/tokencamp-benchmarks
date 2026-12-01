export type BenchmarkLayer = "model" | "task";

export interface BenchmarkMeta {
  readonly id: string;
  readonly layer: BenchmarkLayer;
  readonly defaultEpochs: number;
  readonly temperature: number;
}

export interface BenchmarkInstance {
  readonly id: string;
}

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  /** Tool result id — required on role "tool" messages (OpenAI tool protocol). */
  readonly toolCallId?: string;
  /** Calls a prior assistant message requested — required on assistant messages that carry them. */
  readonly toolCalls?: readonly ToolCallRequest[];
}

/** A tool the caller offers the model (OpenAI tools format, passed through as-is). */
export interface ToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description?: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

/** One tool invocation the model requested back (OpenAI tool_calls). */
export interface ToolCallRequest {
  readonly id: string;
  readonly name: string;
  /** Raw JSON arguments string, exactly as the model emitted it. */
  readonly arguments: string;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheWriteInputTokens: number;
  readonly reasoningTokens: number;
}

export interface GenerateCall {
  readonly runId: string;
  readonly benchmarkId: string;
  readonly instanceId: string;
  readonly epoch: number;
  readonly model: string;
  readonly temperature: number;
  readonly messages: readonly ChatMessage[];
  readonly signal: AbortSignal;
  /** Tools offered to the model for this call (agentic seam, ADR-0007). Omitted for single-shot. */
  readonly tools?: readonly ToolDefinition[];
}

export interface GenerateResult {
  readonly content: string;
  readonly usage: Usage;
  readonly finishReason: string;
  readonly latencyMs: number;
  readonly providerResponseId: string | null;
  readonly traceId: string | null;
  /** Real in v1 (ADR-0004): the tokencamp task id from the response, when the gateway sends one. */
  readonly taskId: string | null;
  /** Real in v1 (ADR-0004): the authoritative settle record fetched via GET /v1/generation/{id}. */
  readonly costAttribution: unknown;
  /** Tool invocations the model requested (agentic seam, ADR-0007). Empty for plain completions. */
  readonly toolCalls: readonly ToolCallRequest[];
}

export interface GenerationResolver {
  readonly providerFor: (modelId: string) => string;
  readonly generate: (call: GenerateCall) => Promise<GenerateResult>;
  /**
   * Opens the per-epoch attempt scope the agentic loop works inside (ADR-0007):
   * while open, that epoch's generate() calls accumulate into one attempt row's
   * rawCalls. Required by the agentic loop; plain single-shot resolvers omit it.
   */
  readonly beginAttempt?: (key: {
    readonly runId: string;
    readonly benchmarkId: string;
    readonly model: string;
    readonly instanceId: string;
    readonly epoch: number;
  }) => AttemptScope;
}

export interface InstanceContext {
  readonly runId: string;
  readonly epoch: number;
  readonly model: string;
  readonly temperature: number;
  readonly resolver: GenerationResolver;
  readonly signal: AbortSignal;
}

export type OutcomeStatus = "ok" | "transport-failed";

/** Anything that can refuse new attempts when the run's spend cap is reached (ADR-0006). */
export interface SpendGuard {
  readonly exceeded: boolean;
}

/** Status of one attempt: the resolver's granularity, finer than the runner's OutcomeStatus. */
export type AttemptStatus =
  | "ok"
  | "transport-failed"
  | "systemic-error"
  | "context-limit"
  | "content-filtered";

/**
 * One billed sandbox tool execution inside an Agent Loop epoch (ADR-0007):
 * the Tool Cost input the cost module prices at the pinned machine rate.
 * 8KB output tails keep the artifact row bounded.
 */
export interface ToolCallMetering {
  readonly toolName: string;
  readonly wallClockMs: number;
  readonly exitCode: number | null;
  readonly stdoutTail: string | null;
  readonly stderrTail: string | null;
}

/**
 * Per-raw-call cost, derived by the cost module (#13): settledCostUsd from the
 * settle record (null when missing/unparseable), computedCostUsd from the
 * pinned price table.
 */
export interface RawCallCost {
  readonly settledCostUsd: number | null;
  readonly computedCostUsd: number;
}

export type AttemptArtifactRawCall = AttemptRawCall & RawCallCost;

/** How much of an attempt's token spend carries a settle record (ADR-0006). */
export type SettleFlag = "settled" | "missing" | "unbilled";

/**
 * The ADR-0006 spend model for one attempt: tokens (settled headline,
 * computed anchor) + tools (pinned machine rate × billed wall-clock).
 * Headline = settledTokenUsd + toolCostUsd — the CPET numerator.
 */
export interface AttemptCost {
  readonly settle: SettleFlag;
  readonly headlineUsd: number;
  readonly settledTokenUsd: number;
  readonly computedTokenUsd: number;
  readonly toolCostUsd: number;
}

/**
 * The attempt row as written to results.jsonl: the resolver's record with the
 * cost block filled (#13), the dataset's difficulty tier, and a verification
 * seam (null until the Evaluation Engine's verifiers run, ADR-0005).
 */
export interface ArtifactAttemptRow extends Omit<AttemptRecord, "cost" | "rawCalls"> {
  readonly cost: AttemptCost;
  readonly rawCalls: readonly AttemptArtifactRawCall[];
  readonly difficultyTier: string | null;
  /** Benchmark-specific reporting slice (corpus Q&A Stratum); null elsewhere. */
  readonly stratum: string | null;
  readonly verification: AttemptVerification | null;
}

/** Benchmark-side execution cost disclosed in summary.json, excluded from CPET (ADR-0006). */
export interface HarnessOverhead {
  readonly verifierExecutionUsd: number;
  readonly sandboxStartupUsd: number;
}

/** Quality aggregation per ADR-0005 — computed over verified attempt outcomes only. */
export interface VerificationAggregate {
  readonly verifiedAttempts: number;
  readonly taskSuccessRate: number | null;
  readonly meanQualityScore: number | null;
  readonly reliability: number | null;
  readonly instancesWithVerification: number;
}

/** Money aggregation per ADR-0006 over a set of attempt rows. */
export interface MoneyAggregate {
  readonly attempts: number;
  readonly totalSpendUsd: number;
  readonly effectiveTasks: number;
  /** null when no attempt is verified effective — never an invented number. */
  readonly cpetUsd: number | null;
  /** Verified-failed spend ÷ total spend; unverifiedSpendUsd discloses the gap. */
  readonly wasteShare: number | null;
  readonly unverifiedSpendUsd: number;
  readonly tokenSpendUsd: { readonly settled: number; readonly computed: number };
  readonly toolSpendUsd: number;
  readonly settleCoverage: Readonly<Record<SettleFlag, number>>;
}

/**
 * The Quality Gate + Quality Score verdict for one attempt (ADR-0005), written
 * by the Evaluation Engine's verifiers. `detail` is per-unit evidence (per-test
 * results, per-key matches, F1 parts, F2P/P2P lists) — typed per verifier.
 * Gate ⟺ score is exactly 1.0, the uniform rule across all task types.
 */
export interface AttemptVerification {
  readonly verifier: string;
  readonly gate: boolean;
  readonly score: number;
  readonly detail: unknown;
}

/**
 * One physical model call (including retries) issued through the resolver —
 * the Raw Call ledger the cost module (#13) reconciles settled cost against.
 */
export interface AttemptRawCall {
  readonly traceId: string;
  readonly status: AttemptStatus;
  /** The tokencamp generation id (request id) — the GET /v1/generation/{id} hook. */
  readonly generationId: string | null;
  readonly usage: Usage;
  readonly latencyMs: number | null;
  readonly cfRay: string | null;
  readonly xRequestId: string | null;
  /** Raw GET /v1/generation/{id} payload — authoritative cost/latency/served-model (ADR-0004). */
  readonly settledGeneration: unknown;
  /** Failure reason for non-ok tries; null on success. */
  readonly error: string | null;
}

/**
 * One attempt row (ADR-0002): the resolver's own record, one per logical call for
 * single-shot and one per epoch for the agentic loop (rawCalls accumulate, ADR-0007).
 * `cost` is the cost module's field (#13) — stubbed until that ticket lands.
 */
export interface AttemptRecord {
  readonly runId: string;
  readonly benchmarkId: string;
  readonly model: string;
  readonly instanceId: string;
  readonly epoch: number;
  /** Per-(instanceId, epoch) attempt-row counter, 1-based. */
  readonly attempt: number;
  readonly status: AttemptStatus;
  readonly output: string | null;
  readonly usage: Usage | null;
  readonly traceId: string | null;
  readonly latencyMs: number | null;
  readonly providerResponseId: string | null;
  readonly rawCalls: readonly AttemptRawCall[];
  readonly cost: null;
  /** Billed sandbox tool executions for this attempt (agentic rows, ADR-0007). */
  readonly toolCalls: readonly ToolCallMetering[];
  /** Which pinned sandbox spec priced this attempt's toolCalls; null = tool-free. */
  readonly sandboxSpec: string | null;
  /** Why the Agent Loop ended (agentic rows); null on single-shot rows. */
  readonly stopReason: AttemptStopReason | null;
}

/**
 * Why an Agent Loop epoch ended (ADR-0007's "status flag on the attempt row"):
 * budget exhaustion still verifies — the flag discloses why the loop stopped,
 * it is not a failure status. null on single-shot rows (no loop).
 */
export type AttemptStopReason =
  | "model-stopped"
  | "turn-cap"
  | "tool-call-cap"
  | "epoch-clock"
  | "spend-cap"
  | "context-limit"
  | "content-filtered"
  | "transport-failed"
  | "aborted";

/**
 * Scope the agentic loop opens around an epoch so the loop's generate() calls
 * accumulate into one attempt row's rawCalls instead of standalone rows (ADR-0007).
 */
export interface AttemptScope {
  readonly finish: (summary: {
    readonly status: AttemptStatus;
    readonly output?: string | null;
    readonly usage?: Usage | null;
    readonly latencyMs?: number | null;
    readonly providerResponseId?: string | null;
    readonly toolCalls?: readonly ToolCallMetering[];
    readonly sandboxSpec?: string | null;
    readonly stopReason?: AttemptStopReason | null;
  }) => void;
}

export interface InstanceOutcome {
  readonly status: OutcomeStatus;
  readonly content: string | null;
  readonly usage: Usage | null;
  readonly latencyMs: number | null;
  readonly providerResponseId: string | null;
}

export interface OutcomeRow extends InstanceOutcome {
  readonly runId: string;
  readonly benchmarkId: string;
  readonly layer: BenchmarkLayer;
  readonly model: string;
  readonly instanceId: string;
  readonly epoch: number;
}

export interface RunLevelScore {
  readonly name: string;
  /** A metric whose value is null was not computable (e.g. pass@k with n < k) — reported, never invented. */
  readonly metrics: Readonly<Record<string, { readonly value: number | null }>>;
}

export interface PrimaryScore {
  readonly value: number;
  readonly weight: number;
}

/**
 * The row view run-level scoring needs. Both an in-memory `OutcomeRow` (the
 * runner's rows) and a stored `ArtifactAttemptRow` (the artifact store's rows)
 * satisfy it, so a resumed run's scores cover every stored row, not just the
 * rows it re-ran.
 */
export interface ScoredRow {
  readonly instanceId: string;
  readonly epoch: number;
  /** The model's raw output; null when the attempt never produced one. */
  readonly content: string | null;
}

/** A run's model-layer scores: the headline score and the reported metrics. */
export interface RunScores {
  readonly primary: PrimaryScore | null;
  readonly runLevel: readonly RunLevelScore[];
}

export interface Benchmark {
  readonly meta: BenchmarkMeta;
  readonly loadInstances: () => Promise<readonly BenchmarkInstance[]>;
  readonly runInstance: (
    instance: BenchmarkInstance,
    ctx: InstanceContext,
  ) => Promise<InstanceOutcome>;
  /**
   * This benchmark's task configuration (prompt template, loop budgets, sandbox
   * spec): lands in ConfigSnapshot.taskConfiguration and therefore the configHash
   * (ADR-0002) — a prompt or budget change forces a new config. Task benchmarks
   * carry their loop/sandbox config here; model benchmarks carry theirs too
   * (prompt template, option-ordering and few-shot policy, frozen dataset path),
   * because a prompt change must move the configHash just as loudly. Undefined
   * only for a benchmark with nothing worth pinning.
   */
  readonly taskConfiguration?: unknown;
  /**
   * Instance id → difficulty tier from the frozen dataset (ADR-0003), for the
   * artifact rows' difficultyTier field. null pre-calibration.
   */
  readonly instanceTiers?: () => Promise<ReadonlyMap<string, string>>;
  /**
   * Instance id → a benchmark-specific per-row reporting slice (corpus Q&A's
   * answer_types Stratum), for the artifact rows' additive stratum field.
   * Deliberately separate from instanceTiers: the tier seam is Difficulty's
   * (ADR-0003 amendment), and a stratum is a stratification attribute, not a
   * tier.
   */
  readonly instanceStrata?: () => Promise<ReadonlyMap<string, string>>;
  readonly runLevelScores?: (rows: readonly ScoredRow[]) => readonly RunLevelScore[];
  readonly primaryScore?: (rows: readonly ScoredRow[]) => PrimaryScore | undefined;
  /**
   * Execution-backed run-level scoring (ticket #29): the whole scores block
   * computed async — HumanEval runs its frozen tests through the sandbox
   * here, because a code benchmark's verdicts do not exist until code has
   * executed. Declared instead of (not in addition to) the sync pair, which
   * stays for the pure-function benchmarks (MCQ). Called wherever the sync
   * hooks are: after the runner's units conclude, and on the artifact
   * rescore of a resumed run.
   */
  readonly runScoresAsync?: (rows: readonly ScoredRow[]) => Promise<RunScores>;
  /**
   * Evaluation Engine hook (ADR-0005, ticket #16): run the Task Type's Verifier
   * on one attempt outcome. Called for every recorded outcome — including
   * transport-failed ones, which verify as score 0 / gate fail (ADR-0005's
   * failure policy: no attempt is ever excluded from scoring). Return null for
   * benchmarks with no deterministic verifier (model benchmarks). Task
   * benchmarks delegate to `runVerifier` from core/verifiers.
   */
  readonly verifyOutcome?: (
    instance: BenchmarkInstance,
    outcome: InstanceOutcome,
  ) => Promise<AttemptVerification | null>;
  /**
   * Run-level preconditions the CLI checks before anything is spent or
   * written — the price table's discipline (ADR-0006) applied to execution:
   * the codegen benchmark makes its verifier image local here, so a machine
   * without Docker, or an unpullable image, refuses up front with "nothing
   * ran" instead of at the first verification. Found late, that refusal
   * comes after the first attempts' spend and strands their rows: resume
   * skips any unit that has a row, so those attempts would never verify.
   * Must throw an actionable message on refusal. Optional — benchmarks with
   * nothing to prepare omit it.
   */
  readonly preflight?: () => Promise<void>;
}

export interface RunParams {
  readonly epochs: number;
  readonly concurrency: number;
  readonly start: number | null;
  readonly end: number | null;
  readonly limit: number | null;
  readonly artifactDir: string | null;
  readonly resumeId: string | null;
}

export interface ConfigSnapshot {
  readonly benchmarkId: string;
  readonly layer: BenchmarkLayer;
  readonly model: string;
  readonly temperature: number;
  readonly gitSha: string | null;
  readonly params: RunParams;
  readonly priceTableRef: string | null;
  /** The benchmark's task configuration (prompt/budgets for task layer); null for model layer. */
  readonly taskConfiguration: unknown;
}
