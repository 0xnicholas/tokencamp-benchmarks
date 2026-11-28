import { describe, expect, test, afterAll } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import path from "node:path";
import { appendRunIndex, RunIndexError, type RunIndexEntry } from "./runs-index";

const DIR = path.join(import.meta.dir, ".tmp-runs-index-test");

function entry(runId: string, overrides: Partial<RunIndexEntry> = {}): RunIndexEntry {
  return {
    runId,
    date: "2026-11-27",
    gitSha: "0fee203",
    configHash: "9f3a",
    reportUrl: `runs/${runId}/report.json`,
    layer: "task",
    benchmarkId: "agentic_repo_task",
    ...overrides,
  };
}

function reset(): void {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
}

describe("appendRunIndex", () => {
  afterAll(() => rmSync(DIR, { recursive: true, force: true }));

  test("first append creates the index with the entry and the latest pointer", () => {
    reset();
    appendRunIndex(DIR, entry("run_a"));
    const index = JSON.parse(readFileSync(path.join(DIR, "runs.json"), "utf8")) as {
      format_version: number;
      latest: string;
      runs: RunIndexEntry[];
    };
    expect(index.format_version).toBe(1);
    expect(index.latest).toBe("run_a");
    expect(index.runs).toEqual([entry("run_a")]);
  });

  test("append-only: existing entries never change, latest advances, newest last", () => {
    reset();
    appendRunIndex(DIR, entry("run_a"));
    const first = readFileSync(path.join(DIR, "runs.json"), "utf8");
    appendRunIndex(DIR, entry("run_b", { layer: "model", benchmarkId: "gpqa_diamond" }));
    const second = JSON.parse(readFileSync(path.join(DIR, "runs.json"), "utf8"));
    expect(second.runs).toHaveLength(2);
    expect(second.runs[0]).toEqual(entry("run_a"));
    expect(second.runs[1]).toEqual(entry("run_b", { layer: "model", benchmarkId: "gpqa_diamond" }));
    expect(second.latest).toBe("run_b");
    // the first run's entry must be byte-identical after the append
    expect(JSON.parse(first).runs[0]).toEqual(second.runs[0]);
  });

  test("rewrites the index by rename, never truncating it in place", () => {
    reset();
    appendRunIndex(DIR, entry("run_a"));
    const indexPath = path.join(DIR, "runs.json");
    const before = statSync(indexPath).ino;
    appendRunIndex(DIR, entry("run_b"));
    // In-place writeFileSync would keep the inode; the rename is what keeps a
    // crashed append from leaving a malformed index that bricks every later one.
    expect(statSync(indexPath).ino).not.toBe(before);
    expect(readdirSync(DIR)).toEqual(["runs.json"]);
  });

  test("refuses a duplicate runId — the index never lists a run twice", () => {
    reset();
    appendRunIndex(DIR, entry("run_a"));
    expect(() => appendRunIndex(DIR, entry("run_a"))).toThrow(RunIndexError);
    const index = JSON.parse(readFileSync(path.join(DIR, "runs.json"), "utf8"));
    expect(index.runs).toHaveLength(1);
  });

  test("refuses an unsupported format_version", () => {
    reset();
    writeFileSync(
      path.join(DIR, "runs.json"),
      JSON.stringify({ format_version: 99, latest: "x", runs: [] }),
    );
    expect(() => appendRunIndex(DIR, entry("run_a"))).toThrow(RunIndexError);
  });

  test("refuses a malformed index rather than clobbering it", () => {
    reset();
    writeFileSync(path.join(DIR, "runs.json"), "{ not json");
    expect(() => appendRunIndex(DIR, entry("run_a"))).toThrow(RunIndexError);
    // the malformed file is untouched
    expect(readFileSync(path.join(DIR, "runs.json"), "utf8")).toBe("{ not json");
  });

  test("missing publish dir is created", () => {
    reset();
    const nested = path.join(DIR, "api-root");
    appendRunIndex(nested, entry("run_a"));
    expect(existsSync(path.join(nested, "runs.json"))).toBe(true);
  });
});
