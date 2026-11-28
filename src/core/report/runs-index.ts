import { mkdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write";

/** Runs-index problems that must refuse the append loudly (never clobber). */
export class RunIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunIndexError";
  }
}

/** The runs index format version (Benchmarks API, ADR-0008). */
export const RUNS_INDEX_FORMAT_VERSION = 1;

/**
 * One entry of `/runs.json` — the append-only index over every published run
 * (ADR-0008). `layer`/`benchmarkId` are additive fields so consumers route a
 * report into the right leaderboard tab without fetching every report.json.
 */
export interface RunIndexEntry {
  readonly runId: string;
  readonly date: string;
  readonly gitSha: string | null;
  readonly configHash: string;
  /** Relative to runs.json: `runs/<runId>/report.json` — survives the origin swap. */
  readonly reportUrl: string;
  readonly layer: "model" | "task";
  readonly benchmarkId: string;
}

export interface RunIndex {
  readonly format_version: number;
  /** The most recently appended run. */
  readonly latest: string;
  readonly runs: readonly RunIndexEntry[];
}

/**
 * Reads and validates `/runs.json`; null when the index does not exist yet.
 * Exported so a publisher can refuse a duplicate run *before* writing anything
 * (appendRunIndex re-reads and stays the authority). Throws RunIndexError on a
 * malformed or unsupported index — never repairs, never clobbers.
 */
export function readRunIndex(publishDir: string): RunIndex | null {
  const indexPath = path.join(publishDir, "runs.json");
  if (!existsSync(indexPath)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(indexPath, "utf8"));
  } catch (error) {
    throw new RunIndexError(
      `existing runs.json is malformed (${error instanceof Error ? error.message : String(error)}) — refusing to touch it`,
    );
  }
  const index = parsed as RunIndex;
  if (index.format_version !== RUNS_INDEX_FORMAT_VERSION) {
    throw new RunIndexError(
      `runs.json format_version ${String(index.format_version)} is not supported (expected ${RUNS_INDEX_FORMAT_VERSION})`,
    );
  }
  if (!Array.isArray(index.runs)) {
    throw new RunIndexError("runs.json holds no runs array — refusing to touch it");
  }
  return index;
}

/**
 * Appends one run to `/runs.json` (ADR-0008): the index is append-only —
 * existing entries are never rewritten or removed, a duplicate runId refuses,
 * and `latest` advances to the appended run. Creates the index on first append.
 */
export function appendRunIndex(publishDir: string, newEntry: RunIndexEntry): RunIndex {
  const index = readRunIndex(publishDir);
  const runs = index === null ? [] : [...index.runs];
  if (runs.some((existing) => existing.runId === newEntry.runId)) {
    throw new RunIndexError(
      `run ${newEntry.runId} is already in the runs index — a run publishes exactly once`,
    );
  }
  runs.push(newEntry);
  const updated: RunIndex = {
    format_version: RUNS_INDEX_FORMAT_VERSION,
    latest: newEntry.runId,
    runs,
  };
  mkdirSync(publishDir, { recursive: true });
  // Atomic: a crash mid-write must not leave a truncated index — the next
  // append would refuse the malformed body forever (no repair path).
  writeFileAtomic(path.join(publishDir, "runs.json"), `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}
