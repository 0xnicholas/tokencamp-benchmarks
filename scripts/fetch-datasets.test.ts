import { describe, expect, test, afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/* The `--difficulty <run-id>` fill mode (ticket #26, ADR-0003): the test plays
   the operator — a calibration run's artifacts sit in a runs dir, the frozen
   dataset is on disk, and the script rewrites difficulty in place. Spawned
   exactly as the operator runs it, with a fixture cwd. */

const ROOT = path.join(import.meta.dir, ".tmp-fill-difficulty");
const DATASETS = path.join(ROOT, "datasets");
const RUNS = path.join(ROOT, "runs");
const RUN_ID = "calibration.test-run";
const CALIBRATED_AT = "2026-12-01T10:00:00.000Z";
const DATASET_REL = "corpus_qa/drop-dev-stratified/instances.jsonl";
const DATASET_PATH = `datasets/${DATASET_REL}`;

const INSTANCE_A =
  '{"id":"drop-a","task_type":"corpus_qa","seed":{"name":"drop"},"initial_state":{},"expected_outcome":{},"verifier":{"name":"drop_em_f1","params":{}},"difficulty":null,"contamination":{"disclosed":false}}';
const INSTANCE_B =
  '{"id":"drop-b","task_type":"corpus_qa","seed":{"name":"drop"},"initial_state":{},"expected_outcome":{},"verifier":{"name":"drop_em_f1","params":{}},"difficulty":null,"contamination":{"disclosed":false}}';

function sha256(bytes: string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeFixture(rows: string[]): void {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(path.join(DATASETS, "corpus_qa/drop-dev-stratified"), { recursive: true });
  mkdirSync(path.join(RUNS, RUN_ID), { recursive: true });
  const datasetText = `${INSTANCE_A}\n${INSTANCE_B}\n`;
  writeFileSync(path.join(DATASETS, DATASET_REL), datasetText);
  writeFileSync(
    path.join(DATASETS, "pins.json"),
    `${JSON.stringify(
      {
        format_version: 1,
        generated_at: "2026-11-27T13:44:29.636Z",
        fetch_script: "scripts/fetch-datasets.ts",
        verifier_params: {},
        datasets: [
          {
            task_type: "corpus_qa",
            seed: "drop-dev-stratified",
            path: DATASET_PATH,
            instances: 2,
            sha256: sha256(datasetText),
            license: "Apache-2.0",
            attribution: "DROP",
            derivation: "test fixture",
            source: { url: "https://example.invalid", revision: "abc" },
          },
        ],
        model_datasets: [],
        model_assets: [],
        agentic_images: {},
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    path.join(RUNS, RUN_ID, "manifest.json"),
    JSON.stringify({
      format_version: 1,
      runId: RUN_ID,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: CALIBRATED_AT,
      configHash: "cafe",
      configSnapshot: {
        benchmarkId: "corpus_qa",
        layer: "task",
        model: "zhipu/glm-5.3-flash",
        temperature: 0,
        gitSha: null,
        params: { epochs: 3, concurrency: 8, start: null, end: null, limit: null },
        priceTableRef: "prices/prices.json@sha256:beef",
        taskConfiguration: null,
      },
      tokencampVersion: null,
      catalogSnapshotSha256: "beef",
    }),
  );
  writeFileSync(path.join(RUNS, RUN_ID, "verifications.jsonl"), `${rows.join("\n")}\n`);
  writeFileSync(
    path.join(RUNS, RUN_ID, "summary.json"),
    JSON.stringify({ format_version: 1, runId: RUN_ID, money: { totalSpendUsd: 0.000123 } }),
  );
}

const vrow = (instanceId: string, epoch: number, gate: boolean) =>
  JSON.stringify({
    instanceId,
    epoch,
    attempt: 1,
    verification: { verifier: "drop_em_f1", gate, score: gate ? 1 : 0.5, detail: {} },
  });

async function runFill(extraArgs: string[] = []): Promise<{ exitCode: number; stdout: string }> {
  const script = path.resolve(import.meta.dir, "fetch-datasets.ts");
  const proc = Bun.spawnSync(
    ["bun", script, "--difficulty", RUN_ID, "--runs-dir", RUNS, ...extraArgs],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode: proc.exitCode,
    stdout: `${proc.stdout.toString()}${proc.stderr.toString()}`,
  };
}

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("fetch-datasets --difficulty", () => {
  test("fills tiers from a complete calibration run and re-pins sha256s", async () => {
    // a: 2/3 gate passes → medium; b: 0/3 → hard.
    writeFixture([
      vrow("drop-a", 1, true),
      vrow("drop-a", 2, true),
      vrow("drop-a", 3, false),
      vrow("drop-b", 1, false),
      vrow("drop-b", 2, false),
      vrow("drop-b", 3, false),
    ]);
    const { exitCode, stdout } = await runFill();
    expect(exitCode).toBe(0);

    const newText = readFileSync(path.join(DATASETS, DATASET_REL), "utf8");
    const lines = newText.split("\n");
    const a = JSON.parse(lines[0]!);
    expect(a.difficulty).toEqual({
      tier: "medium",
      baseline_pass_rate: 2 / 3,
      calibrated_at: CALIBRATED_AT,
    });
    expect(JSON.parse(lines[1]!).difficulty).toEqual({
      tier: "hard",
      baseline_pass_rate: 0,
      calibrated_at: CALIBRATED_AT,
    });
    // pins moved with the bytes: sha256 matches the new file, provenance recorded
    const pins = JSON.parse(readFileSync(path.join(DATASETS, "pins.json"), "utf8"));
    expect(pins.datasets[0].sha256).toBe(sha256(newText));
    expect(pins.datasets[0].difficulty_calibration).toEqual({
      run_id: RUN_ID,
      calibrated_at: CALIBRATED_AT,
      model: "zhipu/glm-5.3-flash",
      attempts_per_instance: 3,
    });
    // the report names the tier counts and the run's spend
    expect(stdout).toContain("medium");
    expect(stdout).toContain("hard");
    expect(stdout).toContain("0.000123");
  });

  test("a partial verification stream refuses the whole fill and touches nothing", async () => {
    writeFixture([vrow("drop-a", 1, true), vrow("drop-a", 2, true)]); // drop-a missing epoch 3
    const before = readFileSync(path.join(DATASETS, DATASET_REL), "utf8");
    const { exitCode } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(readFileSync(path.join(DATASETS, DATASET_REL), "utf8")).toBe(before);
    const pins = JSON.parse(readFileSync(path.join(DATASETS, "pins.json"), "utf8"));
    expect(pins.datasets[0].difficulty_calibration).toBeUndefined();
  });

  test("a model-layer run refuses: model instances carry no difficulty", async () => {
    writeFixture([vrow("drop-a", 1, true), vrow("drop-a", 2, true), vrow("drop-a", 3, true)]);
    const manifestPath = path.join(RUNS, RUN_ID, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.configSnapshot.benchmarkId = "gpqa_diamond";
    manifest.configSnapshot.layer = "model";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const before = readFileSync(path.join(DATASETS, DATASET_REL), "utf8");
    const { exitCode, stdout } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain("gpqa_diamond");
    expect(readFileSync(path.join(DATASETS, DATASET_REL), "utf8")).toBe(before);
  });

  test("an unknown run id refuses", async () => {
    writeFixture([vrow("drop-a", 1, true), vrow("drop-a", 2, true), vrow("drop-a", 3, true)]);
    rmSync(path.join(RUNS, RUN_ID), { recursive: true, force: true });
    const { exitCode, stdout } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain(RUN_ID);
  });
});
