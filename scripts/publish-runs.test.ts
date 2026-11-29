import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { writeFixtureRun } from "../src/core/ci/fixture";

/* The publish path as CI drives it: fixture artifacts → publish-runs → the
   Benchmarks API tree. The assembler's own refusals are covered by
   scripts/assemble-report.test.ts; this file covers what publish-runs adds —
   evidence copying, immutability, retries, and append ordering. */

const ROOT = path.join(import.meta.dir, ".tmp-publish-runs");
const STAMP = "20261129-7";
const MODEL = "deepseek/deepseek-v4-pro";
const TASK_RUN = `fixture-${STAMP}-task`;
const MODEL_RUN = `fixture-${STAMP}-model`;
const NOW = new Date("2026-11-29T08:00:00.000Z");

function artifactsDir(name: string): string {
  return path.join(ROOT, name, "artifacts");
}

function publishDir(name: string): string {
  return path.join(ROOT, name, "pages");
}

function publish(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["bun", path.join(import.meta.dir, "publish-runs.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function runsIndex(pages: string): {
  format_version: number;
  latest: string;
  runs: Array<{ runId: string; layer: string; reportUrl: string }>;
} {
  return JSON.parse(readFileSync(path.join(pages, "runs.json"), "utf8"));
}

beforeAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  writeFixtureRun({
    artifactDir: artifactsDir("main"),
    runId: TASK_RUN,
    layer: "task",
    model: MODEL,
    now: NOW,
  });
  writeFixtureRun({
    artifactDir: artifactsDir("main"),
    runId: MODEL_RUN,
    layer: "model",
    model: MODEL,
    now: NOW,
  });
});

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("publish-runs", () => {
  test("publishes every finished run: evidence copied byte-identical, report + index written", () => {
    const artifacts = artifactsDir("main");
    const pages = publishDir("main");
    const result = publish(["--artifact-dir", artifacts, "--publish-dir", pages]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("2 published");

    const index = runsIndex(pages);
    expect(index.format_version).toBe(1);
    expect(index.runs.map((run) => run.runId)).toEqual([MODEL_RUN, TASK_RUN]);
    expect(index.runs.map((run) => run.layer)).toEqual(["model", "task"]);
    expect(index.latest).toBe(TASK_RUN);
    expect(index.runs[0]!.reportUrl).toBe(`runs/${MODEL_RUN}/report.json`);

    for (const runId of [MODEL_RUN, TASK_RUN]) {
      for (const file of ["manifest.json", "summary.json", "results.jsonl"]) {
        expect(
          readFileSync(path.join(pages, "runs", runId, file)).equals(
            readFileSync(path.join(artifacts, runId, file)),
          ),
        ).toBe(true);
      }
      expect(existsSync(path.join(pages, "runs", runId, "report.json"))).toBe(true);
      const report = JSON.parse(
        readFileSync(path.join(pages, "runs", runId, "report.json"), "utf8"),
      );
      expect(report.runId).toBe(runId);
    }
    // Task-layer evidence keeps its verification stream; a model-layer run has none.
    expect(existsSync(path.join(pages, "runs", TASK_RUN, "verifications.jsonl"))).toBe(true);
    expect(existsSync(path.join(pages, "runs", MODEL_RUN, "verifications.jsonl"))).toBe(false);
  });

  test("a retried publish job re-presents the same runs: skip, never rewrite", () => {
    const pages = publishDir("main");
    const reportPath = path.join(pages, "runs", TASK_RUN, "report.json");
    const evidencePath = path.join(pages, "runs", TASK_RUN, "results.jsonl");
    const before = {
      index: readFileSync(path.join(pages, "runs.json"), "utf8"),
      report: readFileSync(reportPath, "utf8"),
      reportInode: statSync(reportPath).ino,
      evidence: readFileSync(evidencePath, "utf8"),
      evidenceInode: statSync(evidencePath).ino,
    };

    const result = publish(["--artifact-dir", artifactsDir("main"), "--publish-dir", pages]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("2 already published");
    expect(readFileSync(path.join(pages, "runs.json"), "utf8")).toBe(before.index);
    expect(readFileSync(reportPath, "utf8")).toBe(before.report);
    expect(statSync(reportPath).ino).toBe(before.reportInode);
    expect(readFileSync(evidencePath, "utf8")).toBe(before.evidence);
    expect(statSync(evidencePath).ino).toBe(before.evidenceInode);
  });

  test("artifacts that changed after publishing cannot rewrite the published run", () => {
    const artifacts = artifactsDir("main");
    const pages = publishDir("main");
    writeFileSync(path.join(artifacts, TASK_RUN, "results.jsonl"), '{"tampered":true}\n');
    const published = readFileSync(path.join(pages, "runs", TASK_RUN, "results.jsonl"), "utf8");
    const result = publish(["--artifact-dir", artifacts, "--publish-dir", pages]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("already published");
    expect(readFileSync(path.join(pages, "runs", TASK_RUN, "results.jsonl"), "utf8")).toBe(
      published,
    );
  });

  test("an unfinished run refuses, and the runs that are finished still publish", () => {
    const artifacts = artifactsDir("partial");
    const pages = publishDir("partial");
    writeFixtureRun({
      artifactDir: artifacts,
      runId: `${TASK_RUN}-ok`,
      layer: "task",
      model: MODEL,
      now: NOW,
    });
    writeFixtureRun({
      artifactDir: artifacts,
      runId: `${TASK_RUN}-cut`,
      layer: "model",
      model: MODEL,
      now: NOW,
    });
    rmSync(path.join(artifacts, `${TASK_RUN}-cut`, "summary.json"));

    const result = publish(["--artifact-dir", artifacts, "--publish-dir", pages]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("summary.json");
    expect(existsSync(path.join(pages, "runs", `${TASK_RUN}-cut`, "report.json"))).toBe(false);
    // A refusal leaves the tree as it found it: no stranded evidence directory.
    expect(existsSync(path.join(pages, "runs", `${TASK_RUN}-cut`))).toBe(false);
    const index = runsIndex(pages);
    expect(index.runs.map((run) => run.runId)).toEqual([`${TASK_RUN}-ok`]);
  });

  test("published evidence that disagrees with the source refuses (a corrupted copy is not trusted)", () => {
    const artifacts = artifactsDir("corrupt");
    const pages = publishDir("corrupt");
    writeFixtureRun({
      artifactDir: artifacts,
      runId: TASK_RUN,
      layer: "task",
      model: MODEL,
      now: NOW,
    });
    const publishedRun = path.join(pages, "runs", TASK_RUN);
    mkdirSync(publishedRun, { recursive: true });
    writeFileSync(path.join(publishedRun, "manifest.json"), '{"truncated": tr');

    const result = publish(["--artifact-dir", artifacts, "--publish-dir", pages]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("never rewritten");
    // The corrupted copy that was already there is left exactly as it was: the
    // publisher refuses to repair it and refuses to publish over it.
    expect(existsSync(path.join(publishedRun, "report.json"))).toBe(false);
    expect(readFileSync(path.join(publishedRun, "manifest.json"), "utf8")).toBe('{"truncated": tr');
    expect(existsSync(path.join(pages, "runs.json"))).toBe(false);
  });

  test("a run id that could escape the publish tree is refused", () => {
    const result = publish([
      "--artifact-dir",
      artifactsDir("main"),
      "--publish-dir",
      publishDir("main"),
      "--run-id",
      "../../evil",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("not a legal run id");
  });

  test("a missing run and an empty artifact dir both refuse loudly", () => {
    const missing = publish([
      "--artifact-dir",
      artifactsDir("main"),
      "--publish-dir",
      publishDir("main"),
      "--run-id",
      "fixture-not-here",
    ]);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain("no artifact directory");

    mkdirSync(artifactsDir("empty"), { recursive: true });
    const empty = publish([
      "--artifact-dir",
      artifactsDir("empty"),
      "--publish-dir",
      publishDir("empty"),
    ]);
    expect(empty.exitCode).toBe(2);
    expect(empty.stderr).toContain("no finished runs");

    const usage = publish([]);
    expect(usage.exitCode).toBe(2);
    expect(usage.stderr).toContain("Usage");
  });
});
