/**
 * Difficulty derivation (ADR-0003): a Task Instance's Difficulty is derived
 * post-hoc from its Baseline Pass Rate in a Calibration Run — the Calibration
 * Configuration's gate-passing attempts over its attempts per instance — and
 * binned into three tiers per Task Type: hard < ⅓ ≤ medium ≤ ⅔ < easy.
 *
 * Pure core, shared by the freeze script's `--difficulty <run-id>` fill mode
 * (the only writer of the frozen dataset's difficulty records) and by any
 * reader that wants to restate the rule. GLOSSARY: Difficulty, Baseline Pass
 * Rate, Calibration Run, Calibration Configuration.
 */

import type { DifficultyRecord, DifficultyTier } from "./datasets";

export type { DifficultyRecord, DifficultyTier };

/**
 * The ADR-0003 thresholds. Compared as the exact doubles `1/3` and `2/3` so a
 * rate computed as `passing/attempts` (same expression, same double) lands
 * deterministically on the inclusive side: 1/3 is medium, 2/3 is medium.
 */
export function tierForBaselinePassRate(baselinePassRate: number): DifficultyTier {
  if (!Number.isFinite(baselinePassRate) || baselinePassRate < 0 || baselinePassRate > 1) {
    throw new RangeError(
      `baseline pass rate must be within [0, 1], got ${baselinePassRate} — a miscalibrated denominator must refuse, not tier silently`,
    );
  }
  if (baselinePassRate < 1 / 3) return "hard";
  if (baselinePassRate <= 2 / 3) return "medium";
  return "easy";
}

/** The frozen dataset's difficulty record for one Baseline Pass Rate (ADR-0003). */
export function difficultyRecord(baselinePassRate: number, calibratedAt: string): DifficultyRecord {
  return {
    tier: tierForBaselinePassRate(baselinePassRate),
    baseline_pass_rate: baselinePassRate,
    calibrated_at: calibratedAt,
  };
}

/**
 * Fills `difficulty` into a frozen `instances.jsonl` text for the covered
 * instance ids. Only covered lines are rewritten — an uncovered line keeps its
 * exact bytes, so the fill is byte-identical outside the difficulty field and
 * `pins.json`'s sha256 moves only when a file's difficulty actually changes.
 * Serialization matches the freeze (`toLines` in scripts/fetch-datasets.ts):
 * compact JSON, one instance per line, trailing newline preserved.
 */
export function applyDifficultyToInstancesText(
  text: string,
  records: ReadonlyMap<string, DifficultyRecord>,
): { text: string; changedCount: number } {
  const hadTrailingNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (hadTrailingNewline) lines.pop();
  let changedCount = 0;
  const rewritten = lines.map((line) => {
    if (line.length === 0) return line;
    let instance: { readonly id: string; difficulty: unknown };
    try {
      instance = JSON.parse(line);
    } catch (error) {
      throw new Error(
        `instances.jsonl line is not JSON — refusing to fill a file the freeze did not write: ${(error as Error).message}`,
      );
    }
    const record = records.get(instance.id);
    if (record === undefined) return line;
    instance.difficulty = record;
    changedCount++;
    return JSON.stringify(instance);
  });
  return { text: `${rewritten.join("\n")}${hadTrailingNewline ? "\n" : ""}`, changedCount };
}

/** One verified Calibration Run attempt: the instance it ran and its gate verdict. */
export interface CalibrationAttempt {
  readonly instanceId: string;
  /** null when the run recorded the attempt without a verdict — never tierable. */
  readonly gate: boolean | null;
}

/**
 * Baseline Pass Rates from a Calibration Run's verifications (ADR-0003):
 * gate-passing attempts ÷ attempts per instance, per instance. The fill
 * refuses — loudly, for the whole run — when an instance's verification rows
 * don't add up (a crashed or partial verification must not tier silently);
 * instances the run never touched simply aren't in the map, which the caller
 * reports as left-unfilled rather than an error (a loop-form run covers only
 * its own subset).
 */
export function baselineRatesFromVerifications(
  attempts: readonly CalibrationAttempt[],
  attemptsPerInstance: number,
): ReadonlyMap<string, number> {
  if (!Number.isInteger(attemptsPerInstance) || attemptsPerInstance < 1) {
    throw new RangeError(
      `attempts per instance must be a positive integer, got ${attemptsPerInstance}`,
    );
  }
  const gates = new Map<string, Array<boolean | null>>();
  for (const attempt of attempts) {
    const list = gates.get(attempt.instanceId) ?? [];
    list.push(attempt.gate);
    gates.set(attempt.instanceId, list);
  }
  const rates = new Map<string, number>();
  for (const [instanceId, list] of gates) {
    if (list.length !== attemptsPerInstance) {
      throw new Error(
        `instance ${instanceId} has ${list.length} verification row(s), expected ${attemptsPerInstance} — refusing the fill: a partial calibration must not derive difficulty`,
      );
    }
    if (list.some((gate) => gate === null)) {
      throw new Error(
        `instance ${instanceId} has an attempt without a verdict — refusing the fill`,
      );
    }
    const passing = list.filter((gate) => gate === true).length;
    rates.set(instanceId, passing / attemptsPerInstance);
  }
  return rates;
}
