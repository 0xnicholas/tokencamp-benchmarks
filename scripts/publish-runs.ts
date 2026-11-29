import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { assertRunId } from "../src/core/run-id";
import { readRunIndex, RunIndexError } from "../src/core/report/runs-index";

/**
 * Publishes finished runs into the Benchmarks API tree (ADR-0008).
 *
 *   bun scripts/publish-runs.ts --artifact-dir artifacts --publish-dir pages
 *
 * One command performs the CI ordering ADR-0008 requires — **copy evidence →
 * then assemble** — for every run a dispatch produced:
 *
 *  1. skip a run the index already lists (a retried publish job re-presents the
 *     same artifacts; a published run is never rewritten),
 *  2. copy the run's evidence files into `<publish-dir>/runs/<runId>/`, refusing
 *     to overwrite bytes that differ from the source (published evidence is
 *     append-only),
 *  3. invoke the report assembler, which verifies the copy byte-for-byte and
 *     writes `report.json` + the `runs.json` append atomically.
 *
 * Exit codes: 0 when every discovered run is published (or already was), 2 when
 * any run could not be published — the others are still published, so a single
 * broken run does not block the runs that are fine, but the job goes red.
 */

const USAGE = `Usage: bun scripts/publish-runs.ts --artifact-dir <dir> --publish-dir <dir> [--run-id <id>]...

Options:
  --artifact-dir <path>  Directory holding finished run directories (each with manifest.json,
                         summary.json, results.jsonl[, verifications.jsonl])
  --publish-dir <path>   Benchmarks API root: receives runs/<runId>/ and runs.json
  --run-id <id>          Publish only this run (repeatable); default: every run in --artifact-dir
`;

/** The files a published run exposes (ADR-0008) — the assembler verifies these. */
const EVIDENCE_REQUIRED = ["manifest.json", "summary.json", "results.jsonl"] as const;
const EVIDENCE_OPTIONAL = ["verifications.jsonl"] as const;

interface Args {
  artifactDir?: string;
  publishDir?: string;
  runIds: string[];
}

class PublishRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishRefusal";
  }
}

function parseArgs(argv: readonly string[]): Args | string {
  const args: Args = { runIds: [] };
  let index = 0;
  while (index < argv.length) {
    const flag = argv[index]!;
    const value = argv[index + 1];
    if (value === undefined) {
      return `${flag} expects a value`;
    }
    switch (flag) {
      case "--artifact-dir":
        args.artifactDir = value;
        break;
      case "--publish-dir":
        args.publishDir = value;
        break;
      case "--run-id":
        args.runIds.push(value);
        break;
      default:
        return `unknown flag "${flag}"`;
    }
    index += 2;
  }
  return args;
}

/** Run directories under the artifact dir (a run directory holds a manifest). */
function discoverRuns(artifactDir: string): string[] {
  return readdirSync(artifactDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(path.join(artifactDir, name, "manifest.json")))
    .sort();
}

function sameBytes(a: string, b: string): boolean {
  return readFileSync(a).equals(readFileSync(b));
}

/**
 * Copies one run's evidence into the publish tree. Existing files are only
 * accepted when byte-identical: a published run's evidence is immutable, and a
 * half-finished copy from an interrupted publish is completed, not trusted.
 */
/**
 * Copies one run's evidence into the publish tree. Existing files are only
 * accepted when byte-identical: a published run's evidence is immutable, and a
 * half-finished copy from an interrupted publish is completed, not trusted.
 *
 * A refusal leaves the tree as it found it: a run directory this call created
 * is removed, so a tree that never assembled a report holds no stranded
 * evidence either.
 */
function copyEvidence(artifactRunDir: string, publishRunDir: string): void {
  const optional = EVIDENCE_OPTIONAL.filter((file) => existsSync(path.join(artifactRunDir, file)));
  const existedBefore = existsSync(publishRunDir);
  mkdirSync(publishRunDir, { recursive: true });
  try {
    for (const file of [...EVIDENCE_REQUIRED, ...optional]) {
      const source = path.join(artifactRunDir, file);
      const target = path.join(publishRunDir, file);
      if (!existsSync(source)) {
        throw new PublishRefusal(
          `run directory is missing ${file} — a run publishes from finished artifacts`,
        );
      }
      if (existsSync(target)) {
        if (!sameBytes(source, target)) {
          throw new PublishRefusal(
            `published runs/${path.basename(publishRunDir)}/${file} differs from the artifact source — published evidence is never rewritten`,
          );
        }
        continue;
      }
      copyFileSync(source, target);
    }
  } catch (error) {
    if (!existedBefore) {
      rmSync(publishRunDir, { recursive: true, force: true });
    }
    throw error;
  }
}

function assemble(
  artifactDir: string,
  publishDir: string,
  runId: string,
): { code: number; stderr: string } {
  const result = Bun.spawnSync(
    [
      "bun",
      path.join(import.meta.dir, "assemble-report.ts"),
      "--artifact-dir",
      artifactDir,
      "--publish-dir",
      publishDir,
      "--run-id",
      runId,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  return { code: result.exitCode, stderr: result.stderr.toString() };
}

type RunOutcome =
  | { readonly kind: "published"; readonly runId: string }
  | { readonly kind: "already-published"; readonly runId: string }
  | { readonly kind: "refused"; readonly runId: string; readonly reason: string };

function publishRun(opts: {
  artifactDir: string;
  publishDir: string;
  runId: string;
  indexed: ReadonlySet<string>;
}): RunOutcome {
  const { artifactDir, publishDir, runId, indexed } = opts;
  if (indexed.has(runId)) {
    return { kind: "already-published", runId };
  }
  const artifactRunDir = path.join(artifactDir, runId);
  if (!existsSync(artifactRunDir)) {
    return { kind: "refused", runId, reason: `no artifact directory at ${artifactRunDir}` };
  }
  try {
    copyEvidence(artifactRunDir, path.join(publishDir, "runs", runId));
  } catch (error) {
    return {
      kind: "refused",
      runId,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const assembled = assemble(artifactDir, publishDir, runId);
  if (assembled.code !== 0) {
    return {
      kind: "refused",
      runId,
      reason: assembled.stderr.trim() || `assembler exited ${assembled.code}`,
    };
  }
  return { kind: "published", runId };
}

function main(args: Args): number {
  const { artifactDir, publishDir } = args;
  if (artifactDir === undefined || publishDir === undefined) {
    console.error(USAGE);
    return 2;
  }
  const artifactRoot = path.resolve(artifactDir);
  const publishRoot = path.resolve(publishDir);
  if (!existsSync(artifactRoot)) {
    console.error(`✗ artifact dir ${artifactDir} does not exist`);
    return 2;
  }

  let runIds: string[];
  try {
    if (args.runIds.length > 0) {
      runIds = [...new Set(args.runIds)].map((runId) => assertRunId(runId, "--run-id")).sort();
    } else {
      runIds = discoverRuns(artifactRoot).map((runId) => assertRunId(runId, "artifact directory"));
    }
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (runIds.length === 0) {
    console.error(`✗ no finished runs in ${artifactDir} (a run directory holds manifest.json)`);
    return 2;
  }

  let indexed: ReadonlySet<string>;
  try {
    indexed = new Set((readRunIndex(publishRoot)?.runs ?? []).map((entry) => entry.runId));
  } catch (error) {
    if (error instanceof RunIndexError) {
      console.error(`✗ ${error.message}`);
      return 2;
    }
    throw error;
  }

  const outcomes = runIds.map((runId) =>
    publishRun({ artifactDir: artifactRoot, publishDir: publishRoot, runId, indexed }),
  );

  let published = 0;
  let skipped = 0;
  const refused: Array<{ runId: string; reason: string }> = [];
  for (const outcome of outcomes) {
    switch (outcome.kind) {
      case "published":
        published++;
        break;
      case "already-published":
        skipped++;
        console.log(`· ${outcome.runId}: already published — skipped (a run publishes once)`);
        break;
      case "refused":
        refused.push({ runId: outcome.runId, reason: outcome.reason });
        break;
    }
  }

  const index = readRunIndex(publishRoot);
  if (index !== null) {
    console.log(
      `runs.json: ${index.runs.length} run(s), latest ${index.latest} — ${published} published, ${skipped} already published, ${refused.length} refused`,
    );
  }
  for (const failure of refused) {
    console.error(`✗ ${failure.runId}: ${failure.reason}`);
  }
  return refused.length === 0 ? 0 : 2;
}

const parsed = parseArgs(Bun.argv.slice(2));
if (typeof parsed === "string") {
  console.error(`${parsed}\n\n${USAGE}`);
  process.exit(2);
}
process.exit(main(parsed));
