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

const instanceLine = (id: string, overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    id,
    task_type: "corpus_qa",
    seed: { name: "drop" },
    initial_state: {},
    expected_outcome: {},
    verifier: { name: "drop_em_f1", params: {} },
    difficulty: null,
    contamination: { disclosed: false },
    ...overrides,
  });

const INSTANCE_A = instanceLine("drop-a");
const INSTANCE_B = instanceLine("drop-b");

function sha256(bytes: string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** One calibrated epoch: its gate verdict and what the gateway did with the try. */
interface AttemptSpec {
  readonly id: string;
  readonly epoch: number;
  readonly gate: boolean;
  /** The attempt row's status — `transport-failed` is "the model never answered". */
  readonly status?: "ok" | "transport-failed";
  /** The try was an upstream content-filter refusal (an instance outcome, ADR-0002). */
  readonly contentFiltered?: boolean;
}

interface FixtureFile {
  readonly rel: string;
  readonly instances: readonly string[];
}

interface FixtureOptions {
  readonly attempts: readonly AttemptSpec[];
  readonly benchmarkId?: string;
  readonly files?: readonly FixtureFile[];
  /** false writes an unfinished run (no summary.json). */
  readonly summary?: boolean;
}

const DEFAULT_FILES: readonly FixtureFile[] = [
  { rel: DATASET_REL, instances: [INSTANCE_A, INSTANCE_B] },
];

function writeFixture(options: FixtureOptions): void {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(path.join(RUNS, RUN_ID), { recursive: true });
  const files = options.files ?? DEFAULT_FILES;
  for (const file of files) {
    mkdirSync(path.dirname(path.join(DATASETS, file.rel)), { recursive: true });
    writeFileSync(path.join(DATASETS, file.rel), `${file.instances.join("\n")}\n`);
  }
  writeFileSync(
    path.join(DATASETS, "pins.json"),
    `${JSON.stringify(
      {
        format_version: 1,
        generated_at: "2026-11-27T13:44:29.636Z",
        fetch_script: "scripts/fetch-datasets.ts",
        verifier_params: {},
        datasets: files.map((file) => ({
          task_type: "corpus_qa",
          seed: file.rel,
          path: `datasets/${file.rel}`,
          instances: file.instances.length,
          sha256: sha256(`${file.instances.join("\n")}\n`),
          license: "Apache-2.0",
          attribution: "DROP",
          derivation: "test fixture",
          source: { url: "https://example.invalid", revision: "abc" },
        })),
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
        benchmarkId: options.benchmarkId ?? "corpus_qa",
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
  writeFileSync(
    path.join(RUNS, RUN_ID, "verifications.jsonl"),
    `${options.attempts
      .map((attempt) =>
        JSON.stringify({
          instanceId: attempt.id,
          epoch: attempt.epoch,
          attempt: 1,
          verification: {
            verifier: "drop_em_f1",
            gate: attempt.gate,
            score: attempt.gate ? 1 : 0.5,
            detail: {},
          },
        }),
      )
      .join("\n")}\n`,
  );
  writeFileSync(
    path.join(RUNS, RUN_ID, "results.jsonl"),
    `${options.attempts
      .map((attempt) =>
        JSON.stringify({
          instanceId: attempt.id,
          epoch: attempt.epoch,
          attempt: 1,
          status: attempt.status ?? "ok",
          stopReason: attempt.contentFiltered === true ? "content-filtered" : null,
          rawCalls: [
            {
              status:
                attempt.contentFiltered === true ? "content-filtered" : (attempt.status ?? "ok"),
            },
          ],
        }),
      )
      .join("\n")}\n`,
  );
  if (options.summary !== false) {
    writeFileSync(
      path.join(RUNS, RUN_ID, "summary.json"),
      JSON.stringify({ format_version: 1, runId: RUN_ID, money: { totalSpendUsd: 0.000123 } }),
    );
  }
}

const attempt = (
  id: string,
  epoch: number,
  gate: boolean,
  extra: Partial<AttemptSpec> = {},
): AttemptSpec => ({ id, epoch, gate, ...extra });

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

const readDataset = (rel = DATASET_REL): string => readFileSync(path.join(DATASETS, rel), "utf8");
const readPins = (): { datasets: Record<string, unknown>[] } =>
  JSON.parse(readFileSync(path.join(DATASETS, "pins.json"), "utf8"));

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("fetch-datasets --difficulty", () => {
  test("fills tiers from a complete calibration run and re-pins sha256s", async () => {
    // a: 2/3 gate passes → medium; b: 0/3 → hard.
    writeFixture({
      attempts: [
        attempt("drop-a", 1, true),
        attempt("drop-a", 2, true),
        attempt("drop-a", 3, false),
        attempt("drop-b", 1, false),
        attempt("drop-b", 2, false),
        attempt("drop-b", 3, false),
      ],
    });
    const { exitCode, stdout } = await runFill();
    expect(exitCode).toBe(0);

    const newText = readDataset();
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
    const pins = readPins();
    expect(pins.datasets[0]!.sha256).toBe(sha256(newText));
    expect(pins.datasets[0]!.difficulty_calibration).toEqual({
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
    writeFixture({ attempts: [attempt("drop-a", 1, true), attempt("drop-a", 2, true)] });
    const before = readDataset();
    const { exitCode } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(readDataset()).toBe(before);
    expect(readPins().datasets[0]!.difficulty_calibration).toBeUndefined();
  });

  test("an epoch the gateway never answered refuses the fill — a refusal is not a Baseline Pass Rate", async () => {
    // The #26 wrap-up's finding: 429/503/timeout epochs are scored gate-fail,
    // so filling them turns gateway congestion into Difficulty.
    writeFixture({
      attempts: [
        attempt("drop-a", 1, true),
        attempt("drop-a", 2, false, { status: "transport-failed" }),
        attempt("drop-a", 3, false, { status: "transport-failed" }),
        attempt("drop-b", 1, false),
        attempt("drop-b", 2, false),
        attempt("drop-b", 3, false),
      ],
    });
    const before = readDataset();
    const { exitCode, stdout } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain("never got a model answer");
    expect(stdout).toContain("drop-a epoch 2");
    expect(stdout).toContain("fresh run");
    expect(readDataset()).toBe(before);
    expect(readPins().datasets[0]!.difficulty_calibration).toBeUndefined();
  });

  test("a content-filtered instance is an admitted outcome, not an evidence gap", async () => {
    // Upstream moderates this instance's input deterministically (ADR-0002):
    // the configuration cannot serve it, so 0/3 tiers it hard rather than
    // blocking the whole calibration.
    writeFixture({
      attempts: [
        attempt("drop-a", 1, false, { status: "transport-failed", contentFiltered: true }),
        attempt("drop-a", 2, false, { status: "transport-failed", contentFiltered: true }),
        attempt("drop-a", 3, false, { status: "transport-failed", contentFiltered: true }),
        attempt("drop-b", 1, true),
        attempt("drop-b", 2, true),
        attempt("drop-b", 3, true),
      ],
    });
    const { exitCode } = await runFill();
    expect(exitCode).toBe(0);
    const lines = readDataset().split("\n");
    expect(JSON.parse(lines[0]!).difficulty).toEqual({
      tier: "hard",
      baseline_pass_rate: 0,
      calibrated_at: CALIBRATED_AT,
    });
    expect(JSON.parse(lines[1]!).difficulty.tier).toBe("easy");
  });

  test("an unfinished run (no summary.json) refuses — its attempts may be an arbitrary slice", async () => {
    writeFixture({
      attempts: [
        attempt("drop-a", 1, true),
        attempt("drop-a", 2, true),
        attempt("drop-a", 3, true),
      ],
      summary: false,
    });
    const before = readDataset();
    const { exitCode, stdout } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain("no summary.json");
    expect(readDataset()).toBe(before);
  });

  test("a model-layer run refuses: model instances carry no difficulty", async () => {
    writeFixture({
      attempts: [
        attempt("drop-a", 1, true),
        attempt("drop-a", 2, true),
        attempt("drop-a", 3, true),
      ],
    });
    const manifestPath = path.join(RUNS, RUN_ID, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.configSnapshot.benchmarkId = "gpqa_diamond";
    manifest.configSnapshot.layer = "model";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const before = readDataset();
    const { exitCode, stdout } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain("gpqa_diamond");
    expect(readDataset()).toBe(before);
  });

  test("an unknown run id refuses", async () => {
    writeFixture({
      attempts: [
        attempt("drop-a", 1, true),
        attempt("drop-a", 2, true),
        attempt("drop-a", 3, true),
      ],
    });
    rmSync(path.join(RUNS, RUN_ID), { recursive: true, force: true });
    const { exitCode, stdout } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain(RUN_ID);
  });
});

describe("fetch-datasets --difficulty — one benchmark over files that share instances", () => {
  // The agentic shape: the single-shot form loads the full 300 and the
  // first-report 50 are a subset, so one run fills both files (ADR-0003).
  const FULL_REL = "agentic_repo_task/swebench-lite/instances.jsonl";
  const FIRST_REL = "agentic_repo_task/swebench-lite-first-report/instances.jsonl";
  const agentic = (id: string, overrides: Record<string, unknown> = {}): string =>
    JSON.stringify({
      id,
      task_type: "agentic_repo_task",
      seed: { name: "swebench-lite" },
      initial_state: {},
      expected_outcome: {},
      verifier: { name: "swebench_test_suite", params: {} },
      difficulty: null,
      contamination: { disclosed: true },
      ...overrides,
    });

  const agenticFiles = (firstReportShared: string): readonly FixtureFile[] => [
    { rel: FULL_REL, instances: [agentic("sw-1"), agentic("sw-2")] },
    { rel: FIRST_REL, instances: [firstReportShared] },
  ];

  const attempts = (): readonly AttemptSpec[] => [
    attempt("sw-1", 1, true),
    attempt("sw-1", 2, true),
    attempt("sw-1", 3, true),
    attempt("sw-2", 1, false),
    attempt("sw-2", 2, false),
    attempt("sw-2", 3, false),
  ];

  test("a shared instance fills in both files and counts once", async () => {
    writeFixture({
      attempts: attempts(),
      benchmarkId: "agentic_repo_task_single_shot",
      files: agenticFiles(agentic("sw-1")),
    });
    const { exitCode, stdout } = await runFill();
    expect(exitCode).toBe(0);
    // distinct instances, not per-file lines: sw-1 and sw-2, both covered
    expect(stdout).toContain("filled 2 of 2 instance(s)");
    expect(stdout).not.toContain("stay unfilled");

    const full = readDataset(FULL_REL)
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const first = readDataset(FIRST_REL)
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const shared = full.find((instance) => instance.id === "sw-1");
    expect(shared.difficulty).toEqual({
      tier: "easy",
      baseline_pass_rate: 1,
      calibrated_at: CALIBRATED_AT,
    });
    expect(first[0].difficulty).toEqual(shared.difficulty);
    expect(full.find((instance) => instance.id === "sw-2").difficulty.tier).toBe("hard");
    // both files re-pinned, each with the run's provenance
    const pins = readPins();
    expect(pins.datasets).toHaveLength(2);
    expect(pins.datasets[0]!.sha256).toBe(sha256(readDataset(FULL_REL)));
    expect(pins.datasets[1]!.sha256).toBe(sha256(readDataset(FIRST_REL)));
    for (const pin of pins.datasets) {
      expect(pin.difficulty_calibration).toMatchObject({ run_id: RUN_ID });
    }
  });

  test("a shared id whose content differs outside difficulty refuses the fill", async () => {
    writeFixture({
      attempts: attempts(),
      benchmarkId: "agentic_repo_task_single_shot",
      files: agenticFiles(agentic("sw-1", { initial_state: { base_commit: "drifted" } })),
    });
    const before = readDataset(FULL_REL);
    const { exitCode, stdout } = await runFill();
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain("sw-1 differs from the same id");
    expect(readDataset(FULL_REL)).toBe(before);
  });
});
