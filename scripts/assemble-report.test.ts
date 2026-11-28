import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  copyFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

/* Fixture artifacts for one task-layer run (agentic, single config). The test
   plays CI: it copies the run's evidence into a publish tree, then invokes the
   assembler script exactly as the pipeline will. */

const ROOT = path.join(import.meta.dir, ".tmp-assemble-cli");
const ART = path.join(ROOT, "artifacts");
const RUN = "run_2026-11-27_agentic";
const ART_RUN = path.join(ART, RUN);

const MANIFEST = {
  format_version: 1,
  runId: RUN,
  createdAt: "2026-11-27T03:14:15.926Z",
  updatedAt: "2026-11-27T09:02:00.000Z",
  configHash: "9f3a",
  configSnapshot: {
    benchmarkId: "agentic_repo_task",
    layer: "task",
    model: "kimi/kimi-k3.1-pro",
    temperature: 0,
    gitSha: "0fee203",
    params: {
      epochs: 3,
      concurrency: 8,
      start: null,
      end: null,
      limit: null,
      artifactDir: null,
      resumeId: null,
    },
    priceTableRef: "prices/prices.json@sha256:abc",
    taskConfiguration: { budgets: { turnCap: 30 } },
  },
  tokencampVersion: "2026.11.1",
  catalogSnapshotSha256: "def",
};

const SUMMARY = {
  format_version: 1,
  runId: RUN,
  configHash: "9f3a",
  generatedAt: "2026-11-27T09:01:00.000Z",
  coverage: { attempts: 100, instances: 50, verifiedAttempts: 100, instancesWithVerification: 50 },
  quality: {
    verifiedAttempts: 100,
    taskSuccessRate: 0.42,
    meanQualityScore: 0.412,
    reliability: 0.42,
    instancesWithVerification: 50,
  },
  money: {
    attempts: 100,
    totalSpendUsd: 1392,
    effectiveTasks: 42,
    cpetUsd: 1392 / 42,
    wasteShare: 0.52,
    unverifiedSpendUsd: 0,
    tokenSpendUsd: { settled: 1360, computed: 1305.5 },
    toolSpendUsd: 32,
    settleCoverage: { settled: 100, missing: 0, unbilled: 0 },
  },
  configs: {
    "agentic_repo_task|kimi/kimi-k3.1-pro": {
      attempts: 100,
      quality: SUMMARY_QUALITY(),
      money: SUMMARY_MONEY(),
    },
  },
  byTaskType: {
    agentic_repo_task: { attempts: 100, quality: SUMMARY_QUALITY(), money: SUMMARY_MONEY() },
  },
  byDifficultyTier: {},
  ledger: {
    totalSpendUsd: 1392,
    tokenSpendUsd: { settled: 1360, computed: 1305.5 },
    toolSpendUsd: 32,
    settleCoverage: { settled: 100, missing: 0, unbilled: 0 },
    perType: {
      agentic_repo_task: {
        totalSpendUsd: 1392,
        effectiveTasks: 42,
        cpetUsd: 1392 / 42,
        wasteShare: 0.52,
      },
    },
  },
  harnessOverhead: { verifierExecutionUsd: 0, sandboxStartupUsd: 0, totalUsd: 0, note: "n/a" },
  scores: null,
};

function SUMMARY_QUALITY() {
  return {
    verifiedAttempts: 100,
    taskSuccessRate: 0.42,
    meanQualityScore: 0.412,
    reliability: 0.42,
    instancesWithVerification: 50,
  };
}
function SUMMARY_MONEY() {
  return {
    attempts: 100,
    totalSpendUsd: 1392,
    effectiveTasks: 42,
    cpetUsd: 1392 / 42,
    wasteShare: 0.52,
    unverifiedSpendUsd: 0,
    tokenSpendUsd: { settled: 1360, computed: 1305.5 },
    toolSpendUsd: 32,
    settleCoverage: { settled: 100, missing: 0, unbilled: 0 },
  };
}

/** Plays the CI transport: copy the run's evidence files into the publish tree. */
function copyEvidence(
  publishDir: string,
  files: string[] = ["manifest.json", "summary.json", "results.jsonl", "verifications.jsonl"],
): void {
  const runDir = path.join(publishDir, "runs", RUN);
  mkdirSync(runDir, { recursive: true });
  for (const file of files) {
    copyFileSync(path.join(ART_RUN, file), path.join(runDir, file));
  }
}

function runScript(args: string[]): { exitCode: number; stderr: string; stdout: string } {
  const result = Bun.spawnSync(["bun", "scripts/assemble-report.ts", ...args], {
    cwd: path.join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
  };
}

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

beforeAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ART_RUN, { recursive: true });
  writeFileSync(path.join(ART_RUN, "manifest.json"), JSON.stringify(MANIFEST, null, 2));
  writeFileSync(path.join(ART_RUN, "summary.json"), JSON.stringify(SUMMARY, null, 2));
  writeFileSync(path.join(ART_RUN, "results.jsonl"), '{"instanceId":"i1","epoch":1,"attempt":1}\n');
  writeFileSync(
    path.join(ART_RUN, "verifications.jsonl"),
    '{"instanceId":"i1","epoch":1,"attempt":1,"verification":{"verifier":"swebench_test_suite","gate":true,"score":1,"detail":{}}}\n',
  );
});

describe("assemble-report CLI", () => {
  test("happy path: report.json into the publish tree + runs.json appended", () => {
    const publish = path.join(ROOT, "pub-happy");
    copyEvidence(publish);
    const result = runScript(["--artifact-dir", ART, "--publish-dir", publish, "--run-id", RUN]);
    expect(result.exitCode).toBe(0);
    const reportPath = path.join(publish, "runs", RUN, "report.json");
    expect(existsSync(reportPath)).toBe(true);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;
    expect(report.format_version).toBe(1);
    expect(report.runId).toBe(RUN);
    expect(report.layer).toBe("task");
    const index = JSON.parse(readFileSync(path.join(publish, "runs.json"), "utf8")) as {
      latest: string;
      runs: Array<Record<string, unknown>>;
    };
    expect(index.latest).toBe(RUN);
    expect(index.runs[0]).toEqual({
      runId: RUN,
      date: "2026-11-27",
      gitSha: "0fee203",
      configHash: "9f3a",
      reportUrl: `runs/${RUN}/report.json`,
      layer: "task",
      benchmarkId: "agentic_repo_task",
    });
    // Atomic writes leave no temp litter in the publish tree.
    expect(readdirSync(path.join(publish, "runs", RUN)).sort()).toEqual([
      "manifest.json",
      "report.json",
      "results.jsonl",
      "summary.json",
      "verifications.jsonl",
    ]);
    expect(readdirSync(publish).sort()).toEqual(["runs", "runs.json"]);
  });

  test("evidence not copied into the publish tree: refuse with a precise message, write nothing", () => {
    const publish = path.join(ROOT, "pub-missing");
    copyEvidence(publish, ["manifest.json", "summary.json"]); // results.jsonl forgotten
    const result = runScript(["--artifact-dir", ART, "--publish-dir", publish, "--run-id", RUN]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("results.jsonl");
    expect(existsSync(path.join(publish, "runs", RUN, "report.json"))).toBe(false);
    expect(existsSync(path.join(publish, "runs.json"))).toBe(false);
  });

  test("truncated evidence copy (sha mismatch): refuse — the API would serve broken evidence", () => {
    const publish = path.join(ROOT, "pub-truncated");
    copyEvidence(publish);
    writeFileSync(path.join(publish, "runs", RUN, "summary.json"), '{"truncated": tr');
    const result = runScript(["--artifact-dir", ART, "--publish-dir", publish, "--run-id", RUN]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("summary.json");
    expect(existsSync(path.join(publish, "runs", RUN, "report.json"))).toBe(false);
  });

  test("publishing the same run twice: refused — a run publishes exactly once", () => {
    const publish = path.join(ROOT, "pub-twice");
    copyEvidence(publish);
    expect(
      runScript(["--artifact-dir", ART, "--publish-dir", publish, "--run-id", RUN]).exitCode,
    ).toBe(0);
    const reportPath = path.join(publish, "runs", RUN, "report.json");
    const firstReport = readFileSync(reportPath, "utf8");
    const firstInode = statSync(reportPath).ino;
    const second = runScript(["--artifact-dir", ART, "--publish-dir", publish, "--run-id", RUN]);
    expect(second.exitCode).toBe(2);
    const index = JSON.parse(readFileSync(path.join(publish, "runs.json"), "utf8"));
    expect(index.runs).toHaveLength(1);
    // The refusal happens before any write: report.json is byte-identical and
    // untouched (not even re-generated with a new generatedAt).
    expect(readFileSync(reportPath, "utf8")).toBe(firstReport);
    expect(statSync(reportPath).ino).toBe(firstInode);
  });

  test("artifact directory whose manifest names another run: refuse, nothing written", () => {
    // A copied/renamed run directory: the report would land at runs/<alias>/
    // while the payload and the index name the manifest's run — a 404.
    const publish = path.join(ROOT, "pub-alias");
    const alias = "run_alias";
    const aliasArt = path.join(ART, alias);
    mkdirSync(aliasArt, { recursive: true });
    for (const file of ["manifest.json", "summary.json", "results.jsonl", "verifications.jsonl"]) {
      copyFileSync(path.join(ART_RUN, file), path.join(aliasArt, file));
    }
    const aliasPublish = path.join(publish, "runs", alias);
    mkdirSync(aliasPublish, { recursive: true });
    for (const file of ["manifest.json", "summary.json", "results.jsonl", "verifications.jsonl"]) {
      copyFileSync(path.join(aliasArt, file), path.join(aliasPublish, file));
    }
    const result = runScript(["--artifact-dir", ART, "--publish-dir", publish, "--run-id", alias]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("manifest.json");
    expect(existsSync(path.join(aliasPublish, "report.json"))).toBe(false);
    expect(existsSync(path.join(publish, "runs.json"))).toBe(false);
  });

  test("a summary format_version the assembler was not built for: refuse, nothing written", () => {
    const publish = path.join(ROOT, "pub-summary-v2");
    const variant = "run_summary_v2";
    const variantArt = path.join(ART, variant);
    mkdirSync(variantArt, { recursive: true });
    writeFileSync(
      path.join(variantArt, "manifest.json"),
      JSON.stringify({ ...MANIFEST, runId: variant }, null, 2),
    );
    writeFileSync(
      path.join(variantArt, "summary.json"),
      JSON.stringify({ ...SUMMARY, runId: variant, format_version: 2 }, null, 2),
    );
    writeFileSync(path.join(variantArt, "results.jsonl"), '{"instanceId":"i1"}\n');
    const variantPublish = path.join(publish, "runs", variant);
    mkdirSync(variantPublish, { recursive: true });
    for (const file of ["manifest.json", "summary.json", "results.jsonl"]) {
      copyFileSync(path.join(variantArt, file), path.join(variantPublish, file));
    }
    const result = runScript([
      "--artifact-dir",
      ART,
      "--publish-dir",
      publish,
      "--run-id",
      variant,
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("format_version");
    expect(existsSync(path.join(variantPublish, "report.json"))).toBe(false);
    expect(existsSync(path.join(publish, "runs.json"))).toBe(false);
  });

  test("missing flags: usage error", () => {
    const result = runScript([]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Usage");
  });

  test("artifact run directory does not exist: refuse", () => {
    const result = runScript([
      "--artifact-dir",
      ART,
      "--publish-dir",
      path.join(ROOT, "pub-none"),
      "--run-id",
      "run_missing",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("run_missing");
  });

  test("evidence integrity: sha256 of the published copy equals the artifact source", () => {
    const publish = path.join(ROOT, "pub-sha");
    copyEvidence(publish);
    runScript(["--artifact-dir", ART, "--publish-dir", publish, "--run-id", RUN]);
    for (const file of ["manifest.json", "summary.json", "results.jsonl"]) {
      const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
      expect(sha(readFileSync(path.join(publish, "runs", RUN, file)))).toBe(
        sha(readFileSync(path.join(ART_RUN, file))),
      );
    }
  });
});
