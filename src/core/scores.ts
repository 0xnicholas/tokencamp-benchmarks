import type { Benchmark, ScoredRow, RunScores } from "./types";

/**
 * The run-level score seam (model layer, Token Economics): after the units
 * finish, the benchmark turns its rows into a primary score plus run-level
 * metrics. It is deliberately *not* the Evaluation Engine's per-attempt verdict
 * path (ADR-0005): a model benchmark has no Quality Gate, no Effective Task and
 * no CPET — those are task-layer terms (GLOSSARY). Returns null when the
 * benchmark declares neither hook, so task benchmarks keep their
 * verification-driven quality untouched.
 *
 * One function, two row sources: the runner scores the rows it just ran, and
 * the artifact store rescores everything on disk before writing `summary.json`
 * (a resumed run's summary must cover the attempts it resumed from).
 */
export async function computeRunScores(
  benchmark: Benchmark,
  rows: readonly ScoredRow[],
): Promise<RunScores | null> {
  // Execution-backed benchmarks (HumanEval, ticket #29) produce the whole
  // block async; the sync pair serves the pure-function benchmarks (MCQ).
  if (benchmark.runScoresAsync !== undefined) {
    return benchmark.runScoresAsync(rows);
  }
  if (benchmark.runLevelScores === undefined && benchmark.primaryScore === undefined) {
    return null;
  }
  return {
    primary: benchmark.primaryScore?.(rows) ?? null,
    runLevel: benchmark.runLevelScores?.(rows) ?? [],
  };
}

/** Adapts stored attempt rows to the scoring row view (`output` → `content`). */
export function scoredRowsFromAttempts(
  rows: readonly {
    readonly instanceId: string;
    readonly epoch: number;
    readonly output: string | null;
  }[],
): ScoredRow[] {
  return rows.map((row) => ({
    instanceId: row.instanceId,
    epoch: row.epoch,
    content: row.output,
  }));
}
