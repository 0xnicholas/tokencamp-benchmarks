import {
  instanceFiles,
  loadPins,
  modelInstanceFiles,
  validateDatasetTree,
  validateInstanceFile,
  validateModelInstanceFile,
} from "../src/core/datasets";

/**
 * CI gate for the frozen datasets — task layer and model layer. Validates every
 * `instances.jsonl` file against its envelope and `datasets/pins.json` against
 * the files on disk (sha256, instance counts, licenses, verifier pointers,
 * model-dataset pins and assets).
 *
 *   bun run datasets:validate
 */

const root = "datasets";
const files = instanceFiles(root);

if (files.length === 0) {
  console.error(`✗ ${root}: no instances.jsonl files found`);
  process.exit(1);
}

let pins: ReturnType<typeof loadPins> | null = null;
try {
  pins = loadPins(root);
} catch (error) {
  console.error(`✗ ${root}/pins.json: ${(error as Error).message}`);
}

for (const file of files) {
  const report = validateInstanceFile(file, root);
  const pin = pins?.datasets.find((entry) => entry.path === `${root}/${report.path}`);
  const ok = report.errors.length === 0 && pin?.sha256 === report.sha256;
  const marker = ok ? "✓" : "✗";
  console.log(
    `${marker} ${report.path.padEnd(66)} ${String(report.instances).padStart(4)} instances  sha256:${report.sha256.slice(0, 12)}`,
  );
  for (const error of report.errors) console.log(`    ${error}`);
}

// The model layer: vendored files are checked against their pins; fetched
// datasets (GPQA) are checked only when their cached file is present.
for (const file of modelInstanceFiles(root)) {
  const report = validateModelInstanceFile(file, root);
  const pin = pins?.model_datasets.find((entry) => entry.path === `${root}/${report.path}`);
  const ok = report.errors.length === 0 && pin?.sha256 === report.sha256;
  console.log(
    `${ok ? "✓" : "✗"} ${report.path.padEnd(66)} ${String(report.instances).padStart(4)} instances  sha256:${report.sha256.slice(0, 12)}`,
  );
  for (const error of report.errors) console.log(`    ${error}`);
}
for (const pin of pins?.model_datasets.filter((entry) => !entry.vendored) ?? []) {
  console.log(`· ${pin.path} (fetched, not vendored — ${pin.instances} instances pinned)`);
}

const errors = validateDatasetTree(root);
if (errors.length > 0) {
  console.error(`\n✗ ${errors.length} dataset validation error(s):`);
  for (const error of errors) console.error(`  ${error}`);
  process.exit(1);
}

console.log(`\n✓ ${files.length} dataset files validated against their envelopes and pins.json`);
