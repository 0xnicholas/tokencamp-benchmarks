import type { ExtractionInstance, VerifierName } from "../datasets";
import type { AttemptVerification } from "../types";
import { invalidOutput, type InvalidOutputDetail } from "./index";

/**
 * One golden key's comparison evidence (ADR-0005: per-unit detail).
 * `actual` is the model's value rendered to string (numbers as strings);
 * null when the key is missing or null.
 */
export interface GoldenFieldMatch {
  readonly key: string;
  readonly expected: string;
  readonly actual: string | null;
  readonly matched: boolean;
}

export interface GoldenFieldsDetail {
  readonly outcome: "scored";
  readonly total: number;
  readonly matched: number;
  readonly perKey: readonly GoldenFieldMatch[];
}

/**
 * `golden_fields_exact` (ADR-0005): each golden key's value compared as a
 * trimmed, case-sensitive string — numbers as strings; a missing or null
 * value counts as wrong; extra keys the model emits are ignored. Score =
 * matched keys / total keys; gate = every key matched.
 *
 * Non-string JSON values render deterministically before comparing:
 * number → `String(n)`, boolean → `String(b)`, objects/arrays → compact
 * JSON. A model value that is an object or array compares as that JSON
 * string — matching it exactly is possible but practically means the golden
 * value was a JSON literal.
 */
export function verifyGoldenFieldsExact(
  instance: ExtractionInstance,
  output: string | null,
): AttemptVerification {
  const verifier: VerifierName = "golden_fields_exact";
  if (output === null || output.trim() === "") {
    return invalidOutput(verifier, "attempt output is empty");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    return invalidOutput(verifier, `attempt output is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalidOutput(verifier, "attempt output is not a JSON object");
  }

  const fields = instance.expected_outcome.fields;
  const perKey: GoldenFieldMatch[] = [];
  for (const [key, expected] of Object.entries(fields)) {
    const raw = (parsed as Record<string, unknown>)[key];
    const actual = renderValue(raw);
    const matched = actual !== null && actual.trim() === expected.trim();
    perKey.push({ key, expected, actual, matched });
  }
  const matched = perKey.filter((entry) => entry.matched).length;
  return {
    verifier,
    gate: matched === perKey.length,
    score: matched / perKey.length,
    detail: {
      outcome: "scored",
      total: perKey.length,
      matched,
      perKey,
    } satisfies GoldenFieldsDetail,
  };
}

function renderValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export type { InvalidOutputDetail };
