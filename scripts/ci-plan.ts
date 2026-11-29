import { readFileSync, writeFileSync } from "node:fs";
import { matrixModelIds } from "../src/core/matrix";
import { expandRunPlan, parseRunPlan, PlanError } from "../src/core/ci/plan";
import { allBenchmarks } from "../src/core/registry";
import { registerAgenticBenchmarks } from "../src/benchmarks/task/agentic-repo-task";
import { registerModelBenchmarks } from "../src/benchmarks/model/register";

/**
 * Expands the CI run plan (`ci/plan.json`) into the GitHub Actions matrix the
 * benchmark workflow fans out (ADR-0008 CI amendment).
 *
 *   bun scripts/ci-plan.ts --stamp 20261129-19543728112 >> "$GITHUB_OUTPUT"
 *
 * Writes `matrix` (the `include:` list, one job per benchmark × model) and
 * `count` as GitHub output lines on stdout; the human-readable plan goes to
 * stderr so it shows in the job log without corrupting the outputs.
 *
 * The expansion is validated against the real registry and the pinned matrix,
 * so a typo in the plan fails the dispatch before a runner spends anything.
 */

const DEFAULT_PLAN = "ci/plan.json";

const USAGE = `Usage: bun scripts/ci-plan.ts [options]

Options:
  --plan <path>          Run plan to expand (default: ${DEFAULT_PLAN})
  --stamp <token>        Dispatch stamp for the run ids (default: today, UTC YYYYMMDD)
  --artifact-dir <path>  Where each benchmark job writes artifacts (default: artifacts)
  --benchmark <id>       Only this benchmark's plan entries
  --model <id>           Only this model
  --limit <n>            Override every run's instance limit (smoke dispatches)
  --max-spend-usd <n>    Override every run's spend cap
  --matrix-out <path>    Also write the matrix JSON here (pretty-printed, for review)
`;

interface Args {
  plan: string;
  stamp?: string;
  artifactDir?: string;
  benchmark?: string;
  model?: string;
  limit?: number;
  maxSpendUsd?: number;
  matrixOut?: string;
}

function parseArgs(argv: readonly string[]): Args | string {
  const args: Args = { plan: DEFAULT_PLAN };
  let index = 0;
  while (index < argv.length) {
    const flag = argv[index]!;
    const value = argv[index + 1];
    if (value === undefined) {
      return `${flag} expects a value`;
    }
    switch (flag) {
      case "--plan":
        args.plan = value;
        break;
      case "--stamp":
        args.stamp = value;
        break;
      case "--artifact-dir":
        args.artifactDir = value;
        break;
      case "--benchmark":
        args.benchmark = value;
        break;
      case "--model":
        args.model = value;
        break;
      case "--limit":
      case "--max-spend-usd": {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return `${flag} expects a positive number, got "${value}"`;
        }
        if (flag === "--limit") {
          args.limit = parsed;
        } else {
          args.maxSpendUsd = parsed;
        }
        break;
      }
      case "--matrix-out":
        args.matrixOut = value;
        break;
      default:
        return `unknown flag "${flag}"`;
    }
    index += 2;
  }
  return args;
}

/** The dispatch's date, UTC — legible in the run id and stable across a dispatch. */
function todayStamp(now = new Date()): string {
  return now.toISOString().slice(0, 10).replace(/-/g, "");
}

function main(args: Args): number {
  // Registration is lazy (datasets load on first use), so the plan expands
  // without touching the frozen datasets.
  registerAgenticBenchmarks();
  registerModelBenchmarks();

  const defaults = new Map(allBenchmarks().map((benchmark) => [benchmark.meta.id, benchmark]));
  const deps = {
    benchmarkIds: [...defaults.keys()],
    matrixModels: matrixModelIds(),
    defaultEpochsOf: (benchmarkId: string) => {
      const benchmark = defaults.get(benchmarkId);
      if (benchmark === undefined) {
        // parseRunPlan refuses the id first; this is unreachable defence.
        throw new PlanError(`benchmark "${benchmarkId}" is not registered`);
      }
      return benchmark.meta.defaultEpochs;
    },
  };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(args.plan, "utf8"));
  } catch (error) {
    console.error(`✗ ${args.plan}: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  let runs;
  try {
    const plan = parseRunPlan(raw, deps);
    runs = expandRunPlan(plan, {
      runStamp: args.stamp ?? todayStamp(),
      ...(args.artifactDir !== undefined ? { artifactDir: args.artifactDir } : {}),
      ...(args.benchmark !== undefined || args.model !== undefined
        ? {
            only: {
              ...(args.benchmark !== undefined ? { benchmark: args.benchmark } : {}),
              ...(args.model !== undefined ? { model: args.model } : {}),
            },
          }
        : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
      ...(args.maxSpendUsd !== undefined ? { maxSpendUsd: args.maxSpendUsd } : {}),
    });
  } catch (error) {
    if (error instanceof PlanError) {
      console.error(`✗ ${args.plan}: ${error.message}`);
      return 2;
    }
    throw error;
  }

  const matrix = {
    include: runs.map((run) => ({
      planId: run.planId,
      runId: run.runId,
      benchmark: run.benchmark,
      model: run.model,
      label: run.label,
      args: run.args.join(" "),
      // Strings, not booleans: a workflow compares them to 'true', which is
      // unambiguous whatever GitHub does to JSON matrix values.
      requiresDocker: String(run.requiresDocker),
      fetchModelDatasets: String(run.fetchModelDatasets),
    })),
  };

  console.error(`plan: ${args.plan} → ${runs.length} run(s)`);
  for (const run of runs) {
    const needs = [
      run.requiresDocker ? "docker" : null,
      run.fetchModelDatasets ? "model-datasets" : null,
    ].filter((part): part is string => part !== null);
    console.error(`  ${run.runId}${needs.length === 0 ? "" : `  [${needs.join(", ")}]`}`);
  }

  if (args.matrixOut !== undefined) {
    writeFileSync(args.matrixOut, `${JSON.stringify(matrix, null, 2)}\n`);
  }

  // GitHub Actions outputs: one line each, values on a single line by
  // construction (JSON.stringify never emits a raw newline).
  console.log(`matrix=${JSON.stringify(matrix)}`);
  console.log(`count=${runs.length}`);
  return 0;
}

const parsed = parseArgs(Bun.argv.slice(2));
if (typeof parsed === "string") {
  console.error(`${parsed}\n\n${USAGE}`);
  process.exit(2);
}
process.exit(main(parsed));
