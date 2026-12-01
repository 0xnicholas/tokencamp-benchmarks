import { describe, expect, test } from "bun:test";
import {
  applyDifficultyToInstancesText,
  baselineRatesFromVerifications,
  tierForBaselinePassRate,
  type DifficultyRecord,
} from "./difficulty";

describe("tierForBaselinePassRate", () => {
  test("ADR-0003 thresholds: hard < 1/3 ≤ medium ≤ 2/3 < easy", () => {
    // The Calibration Run's rates are k/attempts; at the default 3 attempts
    // the reachable rates are 0, 1/3, 2/3, 1 — the boundaries are the rule.
    expect(tierForBaselinePassRate(0)).toBe("hard");
    expect(tierForBaselinePassRate(1 / 3)).toBe("medium");
    expect(tierForBaselinePassRate(2 / 3)).toBe("medium");
    expect(tierForBaselinePassRate(1)).toBe("easy");
  });

  test("rates between the thresholds land on the nearer side", () => {
    expect(tierForBaselinePassRate(0.2)).toBe("hard");
    expect(tierForBaselinePassRate(0.5)).toBe("medium");
    expect(tierForBaselinePassRate(0.9)).toBe("easy");
  });

  test("rates outside [0, 1] refuse (a miscalibrated denominator must not tier silently)", () => {
    expect(() => tierForBaselinePassRate(-0.1)).toThrow(RangeError);
    expect(() => tierForBaselinePassRate(1.1)).toThrow(RangeError);
    expect(() => tierForBaselinePassRate(Number.NaN)).toThrow(RangeError);
    expect(() => tierForBaselinePassRate(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("applyDifficultyToInstancesText", () => {
  // Two frozen instances as the freeze writes them: compact JSON.stringify,
  // one line each, difficulty null pre-calibration.
  const LINE_A =
    '{"id":"mbpp-test-11","task_type":"code_generation","difficulty":null,"contamination":{"disclosed":true}}';
  const LINE_B =
    '{"id":"mbpp-test-12","task_type":"code_generation","difficulty":null,"contamination":{"disclosed":false}}';
  const TEXT = `${LINE_A}\n${LINE_B}\n`;

  test("fills difficulty on covered instances and leaves every other byte identical", () => {
    const result = applyDifficultyToInstancesText(
      TEXT,
      new Map([
        [
          "mbpp-test-11",
          { tier: "hard", baseline_pass_rate: 0, calibrated_at: "2026-12-01T00:00:00.000Z" },
        ],
      ]),
    );
    expect(result.changedCount).toBe(1);
    const lines = result.text.split("\n");
    expect(lines[1]).toBe(LINE_B); // untouched line keeps its exact bytes
    expect(lines[2]).toBe(""); // trailing newline preserved
    const filled = JSON.parse(lines[0]!);
    expect(filled.difficulty).toEqual({
      tier: "hard",
      baseline_pass_rate: 0,
      calibrated_at: "2026-12-01T00:00:00.000Z",
    });
    // The envelope's key order is untouched: difficulty stays in its place.
    expect(Object.keys(filled)).toEqual(["id", "task_type", "difficulty", "contamination"]);
    expect(filled.contamination).toEqual({ disclosed: true });
  });

  test("leaves instances the run did not cover exactly as they were", () => {
    const result = applyDifficultyToInstancesText(
      TEXT,
      new Map([["mbpp-test-99", { tier: "easy", baseline_pass_rate: 1, calibrated_at: "x" }]]),
    );
    expect(result.changedCount).toBe(0);
    expect(result.text).toBe(TEXT);
  });

  test("a fully covered multi-file benchmark rewrites each file independently", () => {
    // The extraction shape: one benchmark id over two seed files. Files are
    // filled independently; the fill's unfilled accounting counts the union
    // of instances once (fetch-datasets.ts), so both files fully covered →
    // nothing left unfilled.
    const records = new Map<string, DifficultyRecord>([
      ["syn-1", { tier: "easy", baseline_pass_rate: 1, calibrated_at: "x" }],
      ["syn-2", { tier: "hard", baseline_pass_rate: 0, calibrated_at: "x" }],
    ]);
    const a = applyDifficultyToInstancesText('{"id":"syn-1","difficulty":null}\n', records);
    const b = applyDifficultyToInstancesText('{"id":"syn-2","difficulty":null}\n', records);
    expect(a.changedCount).toBe(1);
    expect(b.changedCount).toBe(1);
  });
});

describe("baselineRatesFromVerifications", () => {
  const attempt = (instanceId: string, gate: boolean | null) => ({ instanceId, gate });

  test("rates are gate-passing attempts over the run's attempts per instance", () => {
    const rates = baselineRatesFromVerifications(
      [
        attempt("a", true),
        attempt("a", true),
        attempt("a", false), // 2/3
        attempt("b", false),
        attempt("b", false),
        attempt("b", false), // 0
        attempt("c", true),
        attempt("c", true),
        attempt("c", true), // 1
      ],
      3,
    );
    expect(rates.get("a")).toBe(2 / 3);
    expect(rates.get("b")).toBe(0);
    expect(rates.get("c")).toBe(1);
  });

  test("an instance with the wrong number of verification rows refuses the fill", () => {
    expect(() =>
      baselineRatesFromVerifications([attempt("a", true), attempt("a", true)], 3),
    ).toThrow(/a/); // 2 rows ≠ 3 attempts — a crashed verification must not tier silently
  });

  test("a null gate (missing verdict) refuses the fill", () => {
    expect(() =>
      baselineRatesFromVerifications(
        [attempt("a", true), attempt("a", null), attempt("a", false)],
        3,
      ),
    ).toThrow(/a/);
  });

  test("an empty verification stream produces an empty map (nothing covered, nothing filled)", () => {
    expect(baselineRatesFromVerifications([], 3).size).toBe(0);
  });
});
