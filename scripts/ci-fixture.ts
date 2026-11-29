import { matrixModelIds } from "../src/core/matrix";
import { writeFixtureRun } from "../src/core/ci/fixture";

/**
 * Writes the dry-run fixture runs into an artifact directory, so a dispatch can
 * prove the publish path (evidence copy → report assembly → runs index → Pages
 * tree) without spending a cent (ADR-0008 CI amendment).
 *
 *   bun scripts/ci-fixture.ts --out artifacts
 *
 * Two runs are written: a task-layer one (with verification evidence) and a
 * model-layer one (no verifications), so both report shapes are exercised.
 * Their run ids start with `fixture-`, and the workflow only ever publishes
 * them to the scratch branch — the public API never carries invented numbers.
 */

const USAGE = `Usage: bun scripts/ci-fixture.ts --out <artifact-dir> [options]

Options:
  --out <path>     Artifact directory to write the fixture runs into (required)
  --stamp <token>  Run id stamp (default: today, UTC YYYYMMDD)
  --model <id>     Matrix model to name in the fixtures (default: first in the matrix)
`;

interface Args {
  out?: string;
  stamp?: string;
  model?: string;
}

function parseArgs(argv: readonly string[]): Args | string {
  const args: Args = {};
  let index = 0;
  while (index < argv.length) {
    const flag = argv[index]!;
    const value = argv[index + 1];
    if (value === undefined) {
      return `${flag} expects a value`;
    }
    switch (flag) {
      case "--out":
        args.out = value;
        break;
      case "--stamp":
        args.stamp = value;
        break;
      case "--model":
        args.model = value;
        break;
      default:
        return `unknown flag "${flag}"`;
    }
    index += 2;
  }
  return args;
}

function todayStamp(now = new Date()): string {
  return now.toISOString().slice(0, 10).replace(/-/g, "");
}

const parsed = parseArgs(Bun.argv.slice(2));
if (typeof parsed === "string") {
  console.error(`${parsed}\n\n${USAGE}`);
  process.exit(2);
}
if (parsed.out === undefined) {
  console.error(USAGE);
  process.exit(2);
}

const model = parsed.model ?? matrixModelIds()[0];
if (model === undefined) {
  console.error("✗ the pinned matrix is empty — nothing to name in a fixture run");
  process.exit(2);
}
if (!matrixModelIds().includes(model)) {
  console.error(
    `✗ model "${model}" is not in the pinned matrix (models/matrix.json) — a model-layer report refuses outside it (ADR-0004)`,
  );
  process.exit(2);
}

const stamp = parsed.stamp ?? todayStamp();
for (const layer of ["task", "model"] as const) {
  const { runDir } = writeFixtureRun({
    artifactDir: parsed.out,
    runId: `fixture-${stamp}-${layer}`,
    layer,
    model,
  });
  console.log(`✓ fixture ${layer}-layer run → ${runDir}`);
}
