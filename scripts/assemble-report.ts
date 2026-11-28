import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { assembleReportPayload, ReportError } from "../src/core/report/payload";
import {
  appendRunIndex,
  readRunIndex,
  RunIndexError,
  type RunIndexEntry,
} from "../src/core/report/runs-index";
import { writeFileAtomic } from "../src/core/report/atomic-write";
import { matrixTierOf } from "../src/core/matrix";

/**
 * The report assembler CLI (ADR-0008): consumes one run's artifacts and emits
 * the two generated artifacts of the Benchmarks API — the per-run
 * `runs/<runId>/report.json` and the append-only `runs.json` index.
 *
 *   bun run report:assemble -- --artifact-dir artifacts --publish-dir pages --run-id <id>
 *
 * CI order matters: the run's evidence files (manifest.json, summary.json,
 * results.jsonl, verifications.jsonl) must already be copied into
 * `<publish-dir>/runs/<runId>/` — the assembler verifies them byte-identical
 * (sha256) against the artifact source before publishing, because a report
 * whose evidence links 404 or disagrees with the source violates the API's
 * every-score-links-to-evidence discipline.
 *
 * Every refusal happens before the first write (duplicate run, evidence
 * mismatch, run-id disagreement, malformed artifacts), and the two writes it
 * does make are atomic: a refused publish leaves the publish tree untouched,
 * and an interrupted one leaves a whole file, never a truncated contract.
 */

const USAGE = `Usage: bun run report:assemble -- --artifact-dir <dir> --publish-dir <dir> --run-id <id>

Options:
  --artifact-dir <path>  Directory holding the run's artifact directory (manifest.json,
                         summary.json, results.jsonl[, verifications.jsonl] under <dir>/<runId>/)
  --publish-dir <path>   Benchmarks API root: receives runs/<runId>/report.json and runs.json
  --run-id <id>          The run to assemble and publish
`;

interface CliArgs {
  artifactDir?: string;
  publishDir?: string;
  runId?: string;
}

function parseArgs(argv: readonly string[]): CliArgs | string {
  const args: CliArgs = {};
  let index = 0;
  while (index < argv.length) {
    const flag = argv[index]!;
    switch (flag) {
      case "--artifact-dir":
      case "--publish-dir":
      case "--run-id": {
        const value = argv[index + 1];
        if (value === undefined) return `${flag} expects a value`;
        args[
          flag.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()) as keyof CliArgs
        ] = value;
        index += 2;
        break;
      }
      default:
        return `unknown flag "${flag}"`;
    }
  }
  return args;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

const EVIDENCE_REQUIRED = ["manifest.json", "summary.json", "results.jsonl"] as const;
const EVIDENCE_OPTIONAL = ["verifications.jsonl"] as const;

function assemble(args: CliArgs): number {
  const { artifactDir, publishDir, runId } = args;
  if (artifactDir === undefined || publishDir === undefined || runId === undefined) {
    console.error(USAGE);
    return 2;
  }

  // A run publishes exactly once. The duplicate check runs before anything is
  // written, so a refused publish cannot rewrite the already-published
  // report.json (appendRunIndex re-checks and stays the authority; this is
  // about ordering, not about trusting the early read).
  try {
    const existing = readRunIndex(publishDir);
    if (existing?.runs.some((entry) => entry.runId === runId)) {
      console.error(
        `✗ run ${runId} is already in the runs index — a run publishes once; nothing written`,
      );
      return 2;
    }
  } catch (error) {
    if (error instanceof RunIndexError) {
      console.error(`✗ ${error.message}`);
      return 2;
    }
    throw error;
  }

  const artifactRunDir = path.join(artifactDir, runId);
  const manifestPath = path.join(artifactRunDir, "manifest.json");
  const summaryPath = path.join(artifactRunDir, "summary.json");
  for (const file of [manifestPath, summaryPath]) {
    if (!existsSync(file)) {
      console.error(
        `✗ ${file} not found — run ${runId}'s artifacts are incomplete (a run publishes from finished artifacts)`,
      );
      return 2;
    }
  }

  // The evidence must already sit in the publish tree (CI copies it before
  // assembling) and match the artifact source byte-for-byte: the published
  // report links these files, so a missing or divergent copy is refused.
  const publishRunDir = path.join(publishDir, "runs", runId);
  const evidenceFiles = [
    ...EVIDENCE_REQUIRED,
    ...EVIDENCE_OPTIONAL.filter((file) => existsSync(path.join(artifactRunDir, file))),
  ];
  for (const file of evidenceFiles) {
    const published = path.join(publishRunDir, file);
    if (!existsSync(published)) {
      console.error(
        `✗ ${published} not found — copy run ${runId}'s evidence into the publish tree before assembling (report refs would 404)`,
      );
      return 2;
    }
    if (sha256File(published) !== sha256File(path.join(artifactRunDir, file))) {
      console.error(
        `✗ published ${file} does not match the artifact source (sha256 mismatch) — refusing to publish a report over broken evidence`,
      );
      return 2;
    }
  }

  let manifest: unknown;
  let summary: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  } catch (error) {
    console.error(
      `✗ run ${runId} artifacts are not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }

  // The run identity is the artifact directory, the manifest, the report URL
  // and the index entry at once. A copied/renamed run directory would publish
  // the report under one id while the index (and the payload) name another —
  // a 404 from the API. Refuse rather than publish a stranded report.
  const manifestRunId = (manifest as { runId?: unknown } | null)?.runId;
  if (typeof manifestRunId === "string" && manifestRunId !== runId) {
    console.error(
      `✗ run ${runId}: the artifact directory holds run ${manifestRunId}'s manifest.json — the run id, its manifest and its URL must agree; nothing written`,
    );
    return 2;
  }

  try {
    const payload = assembleReportPayload({
      manifest,
      summary,
      tierOf: matrixTierOf,
      generatedAt: new Date().toISOString(),
      hasVerifications: evidenceFiles.includes("verifications.jsonl"),
    });
    mkdirSync(publishRunDir, { recursive: true });
    // Atomic: a half-written report.json would be served as the API contract.
    writeFileAtomic(
      path.join(publishRunDir, "report.json"),
      `${JSON.stringify(payload, null, 2)}\n`,
    );

    const entry: RunIndexEntry = {
      runId: payload.runId,
      date: payload.date,
      gitSha: payload.gitSha,
      configHash: payload.configHash,
      reportUrl: `runs/${payload.runId}/report.json`,
      layer: payload.layer,
      benchmarkId: payload.benchmarkId,
    };
    appendRunIndex(publishDir, entry);
    console.log(
      `✓ ${payload.runId}: runs/${payload.runId}/report.json (${payload.layer} layer) + runs.json appended`,
    );
    return 0;
  } catch (error) {
    if (error instanceof ReportError || error instanceof RunIndexError) {
      console.error(`✗ run ${runId}: ${error.message}`);
      return 2;
    }
    throw error;
  }
}

const parsed = parseArgs(Bun.argv.slice(2));
if (typeof parsed === "string") {
  console.error(`${parsed}\n\n${USAGE}`);
  process.exit(2);
}
process.exit(assemble(parsed));
