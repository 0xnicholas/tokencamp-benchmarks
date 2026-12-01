import { isModelInMatrix } from "./core/matrix";
import { assertRunId } from "./core/run-id";
import { TokencampResolver } from "./core/adapters/tokencamp";
import { AttemptLedger } from "./core/attempts";
import { RunBudget } from "./core/budget";
import { RunArtifactStore, recordAttempt, tokencampVersionFromEnv } from "./core/artifacts";
import { VerificationRecorder } from "./core/verifiers/recorder";
import { assertSandboxSpecPriced, loadPriceTable, type PriceTable } from "./core/prices";
import { allBenchmarks, benchmarkIds, getBenchmark } from "./core/registry";
import { runBenchmark } from "./core/runner";
import { computeRunScores, scoredRowsFromAttempts } from "./core/scores";
import { registerCodegenBenchmark } from "./benchmarks/task/codegen";
import { registerCorpusQaBenchmark } from "./benchmarks/task/corpus-qa";
import { registerExtractionBenchmark } from "./benchmarks/task/extraction";
import { registerAgenticBenchmarks } from "./benchmarks/task/agentic-repo-task";
import { registerModelBenchmarks } from "./benchmarks/model/register";
import type { GenerationResolver, OutcomeRow, RunScores } from "./core/types";

const DEFAULT_PRICE_TABLE_PATH = "prices/prices.json";

const USAGE = `Usage: bun run bench -- --benchmark <id> --model <model-id> [options]

Options:
  --benchmark <id>       Benchmark id from the registry (required unless --list)
  --model <model-id>     Model id from the pinned matrix (models/matrix.json)
  --limit <n>            Max instances to run
  --start <n>            0-based inclusive instance index to start from
  --end <n>              Exclusive end instance index
  --epochs <n>           Epochs per instance (default: benchmark's defaultEpochs)
  --concurrency <n>      Global concurrency cap (default 8)
  --artifact-dir <path>  Run artifact directory: <path>/<runId>/ holds manifest.json,
                         results.jsonl, and summary.json (ADR-0002)
  --run-id <id>          The run's identity: its artifact directory, manifest field and
                         published URL segment. Defaults to a random UUID; CI pins a
                         readable id (ADR-0008). Refused together with --resume-id.
  --resume-id <id>       Reopen run <id> in --artifact-dir: refuses on configHash mismatch,
                         skips completed instances, appends new rows (ADR-0002/0006)
  --max-spend-usd <usd>  Refuse new attempts once settled spend reaches this budget (ADR-0006)
  --turn-cap <n>         Agentic loop: max model calls per epoch (default 30, ADR-0007)
  --tool-call-cap <n>    Agentic loop: max tool calls per epoch (default 100, ADR-0007)
  --tool-timeout-seconds <n>   Agentic loop: per-tool-call wall-clock cap (default 600, ADR-0007)
  --epoch-cap-seconds <n>      Agentic loop: epoch wall-clock cap (default 1800, ADR-0007)
  --list                 List registered benchmarks and exit
`;

const VALUE_FLAGS = new Set([
  "--benchmark",
  "--model",
  "--limit",
  "--start",
  "--end",
  "--epochs",
  "--concurrency",
  "--artifact-dir",
  "--run-id",
  "--resume-id",
  "--max-spend-usd",
  "--turn-cap",
  "--tool-call-cap",
  "--tool-timeout-seconds",
  "--epoch-cap-seconds",
]);

const NUMERIC_FLAGS = new Set([
  "--limit",
  "--start",
  "--end",
  "--epochs",
  "--concurrency",
  "--max-spend-usd",
  "--turn-cap",
  "--tool-call-cap",
  "--tool-timeout-seconds",
  "--epoch-cap-seconds",
]);

interface CliArgs {
  benchmark?: string;
  model?: string;
  limit?: number;
  start?: number;
  end?: number;
  epochs?: number;
  concurrency?: number;
  artifactDir?: string;
  runId?: string;
  resumeId?: string;
  maxSpendUsd?: number;
  turnCap?: number;
  toolCallCap?: number;
  toolTimeoutSeconds?: number;
  epochCapSeconds?: number;
  list: boolean;
}

type ParseOutcome = { ok: true; args: CliArgs } | { ok: false; error: string };

function parsePositiveInt(flag: string, raw: string): number | string {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    return `${flag} expects a positive integer, got "${raw}"`;
  }
  return value;
}

function parsePositiveNumber(flag: string, raw: string): number | string {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return `${flag} expects a positive number, got "${raw}"`;
  }
  return value;
}

function parseNonNegativeInt(flag: string, raw: string): number | string {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    return `${flag} expects a non-negative integer, got "${raw}"`;
  }
  return value;
}

function parseArgs(argv: readonly string[]): ParseOutcome {
  const args: CliArgs = { list: false };
  let index = 0;
  while (index < argv.length) {
    const flag = argv[index]!;
    if (!VALUE_FLAGS.has(flag)) {
      if (flag === "--list") {
        args.list = true;
        index++;
        continue;
      }
      return { ok: false, error: `unknown flag "${flag}"` };
    }
    const rawValue = argv[index + 1];
    if (rawValue === undefined) {
      return { ok: false, error: `${flag} expects a value` };
    }
    if (NUMERIC_FLAGS.has(flag)) {
      const parsed =
        flag === "--start" || flag === "--end"
          ? parseNonNegativeInt(flag, rawValue)
          : flag === "--max-spend-usd"
            ? parsePositiveNumber(flag, rawValue)
            : parsePositiveInt(flag, rawValue);
      if (typeof parsed === "string") {
        return { ok: false, error: parsed };
      }
      switch (flag) {
        case "--limit":
          args.limit = parsed;
          break;
        case "--start":
          args.start = parsed;
          break;
        case "--end":
          args.end = parsed;
          break;
        case "--epochs":
          args.epochs = parsed;
          break;
        case "--concurrency":
          args.concurrency = parsed;
          break;
        case "--max-spend-usd":
          args.maxSpendUsd = parsed;
          break;
        case "--turn-cap":
          args.turnCap = parsed;
          break;
        case "--tool-call-cap":
          args.toolCallCap = parsed;
          break;
        case "--tool-timeout-seconds":
          args.toolTimeoutSeconds = parsed;
          break;
        case "--epoch-cap-seconds":
          args.epochCapSeconds = parsed;
          break;
      }
    } else {
      switch (flag) {
        case "--benchmark":
          args.benchmark = rawValue;
          break;
        case "--model":
          args.model = rawValue;
          break;
        case "--artifact-dir":
          args.artifactDir = rawValue;
          break;
        case "--run-id":
          args.runId = rawValue;
          break;
        case "--resume-id":
          args.resumeId = rawValue;
          break;
      }
    }
    index += 2;
  }
  // One run, one identity: --resume-id already names the run it reopens.
  if (args.runId !== undefined && args.resumeId !== undefined) {
    return {
      ok: false,
      error: "--run-id and --resume-id both name the run identity — pass one of them",
    };
  }
  // Both flags name the run id, and the run id is a path segment under
  // --artifact-dir: every seam that accepts one asserts the same shape
  // (ADR-0008 CI amendment), so a resume can never leave the artifact dir.
  for (const [flag, value] of [
    ["--run-id", args.runId],
    ["--resume-id", args.resumeId],
  ] as const) {
    if (value === undefined) continue;
    try {
      assertRunId(value, flag);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { ok: true, args };
}

function printList(): void {
  const benchmarks = allBenchmarks();
  if (benchmarks.length === 0) {
    console.log("no benchmarks registered yet");
    return;
  }
  console.log("id\tlayer\tepochs\ttemperature");
  for (const benchmark of benchmarks) {
    const { meta } = benchmark;
    console.log(`${meta.id}\t${meta.layer}\t${meta.defaultEpochs}\t${meta.temperature}`);
  }
}

function resolveGitSha(): string | null {
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD"]);
  if (result.exitCode !== 0) {
    return null;
  }
  return result.stdout.toString().trim();
}

function printOutcome(row: OutcomeRow): void {
  const latency = row.latencyMs === null ? "-" : `${Math.round(row.latencyMs)}ms`;
  console.error(`${row.status} ${row.instanceId} epoch=${row.epoch} (${latency})`);
}

async function run(args: CliArgs, budget: RunBudget | null): Promise<number> {
  // Registration happened at the top level (with the parsed budget overrides,
  // ADR-0007) so --list and registry lookups both see the task benchmarks.
  const benchmarkId = args.benchmark;
  if (benchmarkId === undefined) {
    console.error("--benchmark is required (use --list to see registered benchmarks)");
    return 2;
  }
  const benchmark = getBenchmark(benchmarkId);
  if (benchmark === undefined) {
    console.error(
      `unknown benchmark "${benchmarkId}" (registered: ${benchmarkIds().join(", ") || "none"})`,
    );
    return 2;
  }

  // Loop-budget flags only mean something on a benchmark with loop budgets:
  // silently ignoring them would run (and hash) a different config than the
  // operator asked for.
  const benchmarkBudgets = (
    benchmark.taskConfiguration as { budgets?: { turnCap: number } | null } | undefined
  )?.budgets;
  const hasLoopBudgets = benchmarkBudgets != null;
  if (
    !hasLoopBudgets &&
    (args.turnCap !== undefined ||
      args.toolCallCap !== undefined ||
      args.toolTimeoutSeconds !== undefined ||
      args.epochCapSeconds !== undefined)
  ) {
    console.error(
      `loop-budget flags require an agentic loop benchmark — "${benchmarkId}" has no loop budgets to override`,
    );
    return 2;
  }

  const model = args.model;
  if (model === undefined) {
    console.error("--model is required");
    return 2;
  }
  if (!isModelInMatrix(model)) {
    console.error(
      `model "${model}" is not in the pinned matrix (models/matrix.json) — nothing outside the matrix runs (ADR-0004)`,
    );
    return 2;
  }

  const { start, end } = args;
  if (start !== undefined && end !== undefined && end < start) {
    console.error(`--end (${end}) must be >= --start (${start})`);
    return 2;
  }

  const runId = args.runId ?? args.resumeId ?? crypto.randomUUID();

  // Cost discipline (ADR-0006): the price table loads and validates at startup —
  // an unknown model refuses to run, because a score without cost violates the
  // destination.
  let priceTable: PriceTable;
  let catalogSnapshotSha256: string;
  try {
    const loaded = await loadPriceTable();
    priceTable = loaded.table;
    catalogSnapshotSha256 = loaded.sha256;
  } catch (error) {
    console.error(
      `${error instanceof Error ? error.message : String(error)}\n\nthe pinned price table must load before anything runs (ADR-0006)`,
    );
    return 2;
  }
  if (!priceTable.hasModel(model)) {
    console.error(
      `model "${model}" is not in the pinned price table (prices/prices.json) — a score without cost violates the destination (ADR-0006)`,
    );
    return 2;
  }
  // Same discipline for the sandbox: a benchmark that prices tool time must
  // have its pinned machine rate before anything runs. A missing pin found at
  // row-enrichment time fails *after* the spend it was meant to price.
  const taskConfiguration = benchmark.taskConfiguration as { sandboxSpec?: unknown } | undefined;
  const sandboxSpec =
    typeof taskConfiguration?.sandboxSpec === "string" ? taskConfiguration.sandboxSpec : null;
  try {
    assertSandboxSpecPriced(priceTable, sandboxSpec);
  } catch (error) {
    console.error(
      `${error instanceof Error ? error.message : String(error)}\n\nnothing ran — the benchmark's sandbox spec must be priced before any spend (ADR-0006)`,
    );
    return 2;
  }
  if (args.resumeId !== undefined && args.artifactDir === undefined) {
    console.error("--resume-id requires --artifact-dir (the run directory to reopen)");
    return 2;
  }

  // Execution preconditions get the price table's discipline: checked before
  // anything is spent *or written*. The codegen benchmark makes its verifier
  // image local here; found at the first verification instead, a missing
  // Docker or an unpullable image refuses after the first attempts' spend —
  // rows that resume never verifies (any unit with a row is complete) under a
  // run directory for a run that never was.
  if (benchmark.preflight !== undefined) {
    try {
      await benchmark.preflight();
    } catch (error) {
      console.error(
        `${error instanceof Error ? error.message : String(error)}\n\nnothing ran — the benchmark's verifier preconditions must hold before any spend (ADR-0005)`,
      );
      return 2;
    }
  }

  const priceTableRef = `${DEFAULT_PRICE_TABLE_PATH}@sha256:${catalogSnapshotSha256}`;
  const tokencampVersion = tokencampVersionFromEnv(process.env);
  const epochs = args.epochs ?? benchmark.meta.defaultEpochs;
  const concurrency = args.concurrency ?? 8;
  const params = {
    epochs,
    concurrency,
    start: args.start ?? null,
    end: args.end ?? null,
    limit: args.limit ?? null,
    artifactDir: args.artifactDir ?? null,
    resumeId: args.resumeId ?? null,
  };

  // The artifact store streams cost-enriched attempt rows to results.jsonl and
  // refuses a resume whose configHash (or price-table pin) drifted.
  let store: RunArtifactStore | null = null;
  const instanceTiers =
    benchmark.instanceTiers !== undefined ? await benchmark.instanceTiers() : undefined;
  const instanceStrata =
    benchmark.instanceStrata !== undefined ? await benchmark.instanceStrata() : undefined;
  if (args.artifactDir !== undefined) {
    try {
      store = await RunArtifactStore.init({
        artifactDir: args.artifactDir,
        runId,
        config: {
          configSnapshot: {
            benchmarkId: benchmark.meta.id,
            layer: benchmark.meta.layer,
            model,
            temperature: benchmark.meta.temperature,
            gitSha: resolveGitSha(),
            params,
            priceTableRef,
            taskConfiguration: benchmark.taskConfiguration ?? null,
          },
          tokencampVersion,
          catalogSnapshotSha256,
        },
        priceTable,
        ...(instanceTiers !== undefined ? { instanceTiers } : {}),
        ...(instanceStrata !== undefined ? { instanceStrata } : {}),
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }

  // The Evaluation Engine's verdict join: resolves (instanceId, epoch,
  // attempt) from recorded rows and writes through appendVerification.
  const recorder = new VerificationRecorder(store);
  const ledger = new AttemptLedger({
    // One pricing path, two sinks: artifacts when configured, and the spend
    // guard always — `--max-spend-usd` must bite even on a run that writes no
    // results (ADR-0006). In-flight attempts finish; only new ones are refused.
    onAttempt: (record) => {
      const row = recordAttempt(
        {
          store,
          priceTable,
          budget,
          ...(instanceTiers !== undefined ? { instanceTiers } : {}),
          ...(instanceStrata !== undefined ? { instanceStrata } : {}),
        },
        record,
      );
      // Verdicts join onto recorded rows — the recorder resolves the attempt
      // number (last recorded per (instanceId, epoch), ADR-0002 amendment).
      recorder.noteRecorded(row);
    },
  });

  let resolver: GenerationResolver;
  try {
    // Env validation happens at construction — fail before spending anything.
    resolver = TokencampResolver.fromEnv(process.env, { ledger });
  } catch (error) {
    console.error(
      `${error instanceof Error ? error.message : String(error)}\n\nset TOKENCAMP_API_KEY and TOKENCAMP_BASE_URL (v1 routes every benchmark call through the tokencamp API, ADR-0004)`,
    );
    return 2;
  }
  const result = await runBenchmark({
    benchmark,
    resolver,
    model,
    runId,
    epochs: args.epochs,
    concurrency: args.concurrency,
    start,
    end,
    limit: args.limit,
    artifactDir: args.artifactDir ?? null,
    resumeId: args.resumeId ?? null,
    priceTableRef,
    completedUnits: store?.completedUnits(),
    budget: budget ?? undefined,
    gitSha: resolveGitSha(),
    onOutcome: printOutcome,
    onVerification: (row, verification) => {
      recorder.record(row, verification);
      console.error(
        `verified ${row.instanceId} epoch=${row.epoch}: ${verification.gate ? "GATE PASS" : "gate fail"} score=${verification.score.toFixed(2)}`,
      );
    },
  });

  // Run-level scores cover every stored row, so a resumed run's summary is not
  // just the slice it re-ran (core/scores.ts); without an artifact dir the
  // runner's own scores stand.
  const scored: RunScores | null =
    store !== null
      ? await computeRunScores(benchmark, scoredRowsFromAttempts(store.rows()))
      : result.scores;
  if (store !== null) {
    await store.writeSummary(scored);
    console.log(`artifacts: ${store.runDir} (manifest.json, results.jsonl, summary.json)`);
  }
  if (scored?.primary != null) {
    console.log(`primary score ${scored.primary.value.toFixed(4)}`);
  }

  const okCount = result.rows.filter((row) => row.status === "ok").length;
  const transportFailedCount = result.rows.length - okCount;
  const budgetLine =
    budget !== null
      ? `, spend $${budget.spentUsd.toFixed(4)} / cap $${args.maxSpendUsd?.toFixed(2)}`
      : "";
  console.log(
    `run ${result.runId} ${result.status}: ${result.rows.length} outcomes (ok: ${okCount}, transport-failed: ${transportFailedCount})${budgetLine}` +
      (result.skippedCompleted > 0 ? `, resumed: ${result.skippedCompleted} skipped` : "") +
      (result.budgetRefused > 0 ? `, budget-refused: ${result.budgetRefused}` : ""),
  );
  return result.status === "completed" ? 0 : 1;
}

const parsed = parseArgs(Bun.argv.slice(2));
if (!parsed.ok) {
  console.error(`${parsed.error}\n\n${USAGE}`);
  process.exit(2);
}

// Register the task benchmarks before any registry consumption: agentic loop
// budgets are CLI-overridable (ADR-0007), so registration carries the parsed
// overrides into the benchmarks' taskConfiguration (and therefore configHash).
const cliBudgetOverrides = {
  ...(parsed.args.turnCap !== undefined ? { turnCap: parsed.args.turnCap } : {}),
  ...(parsed.args.toolCallCap !== undefined ? { toolCallCap: parsed.args.toolCallCap } : {}),
  ...(parsed.args.toolTimeoutSeconds !== undefined
    ? { toolTimeoutMs: parsed.args.toolTimeoutSeconds * 1000 }
    : {}),
  ...(parsed.args.epochCapSeconds !== undefined
    ? { epochCapMs: parsed.args.epochCapSeconds * 1000 }
    : {}),
};
// The spend guard is runtime state, not configuration (it never enters the
// configHash), and it is created before registration so the agent loop can
// consult it between turns (ADR-0006: in-flight attempts finish, new work is
// refused).
const runBudget =
  parsed.args.maxSpendUsd !== undefined
    ? new RunBudget({ maxSpendUsd: parsed.args.maxSpendUsd })
    : null;
registerAgenticBenchmarks({
  ...(runBudget !== null ? { budget: runBudget } : {}),
  ...(Object.keys(cliBudgetOverrides).length > 0 ? { budgets: cliBudgetOverrides } : {}),
});
// The model layer's benchmarks (Token Economics) register alongside them, so
// `--list` shows all of v1's benchmarks in one place.
registerModelBenchmarks();
// The MBPP code-generation benchmark (ticket #23): the first single-shot task
// type. Its verifier runs Docker at verification time only, so registration is
// side-effect-free; tests inject the in-memory code-test runner.
registerCodegenBenchmark();
// The structured-extraction benchmark (ticket #24): both vendored seeds, one
// id. Its verifier (golden_fields_exact) is pure and in-process, so
// registration is side-effect-free and no preflight is needed.
registerExtractionBenchmark();
// The corpus Q&A benchmark (ticket #25): the frozen DROP stratified sample.
// Its verifier (drop_em_f1) is pure and in-process, so registration is
// side-effect-free and no preflight is needed.
registerCorpusQaBenchmark();

if (parsed.args.list) {
  printList();
  process.exit(0);
}

run(parsed.args, runBudget)
  .then((exitCode) => process.exit(exitCode))
  .catch((error: unknown) => {
    console.error(`run failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
