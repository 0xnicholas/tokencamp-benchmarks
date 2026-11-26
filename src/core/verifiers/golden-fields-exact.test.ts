import { describe, expect, test } from "bun:test";
import { VERIFIER_PARAMS, type ExtractionInstance } from "../datasets";
import { runVerifier } from "./index";

const instance = (fields: Record<string, string>): ExtractionInstance => ({
  id: "test-extraction-1",
  task_type: "structured_extraction",
  seed: {
    name: "test-seed",
    version: "v0",
    license: "MIT",
    source_url: "https://example.com/seed",
  },
  initial_state: {
    document: "the document text",
    keys: Object.keys(fields),
  },
  expected_outcome: { fields },
  verifier: { name: "golden_fields_exact", params: VERIFIER_PARAMS.golden_fields_exact },
  difficulty: null,
  contamination: { disclosed: true, notes: "in-house synthetic, none" },
});

describe("runVerifier: golden_fields_exact", () => {
  test("perfect extraction passes the gate with score 1.0", async () => {
    const verdict = await runVerifier(
      instance({ invoice_number: "INV-2026-3175", total_due: "13,542.65" }),
      '{"invoice_number": "INV-2026-3175", "total_due": "13,542.65"}',
    );
    expect(verdict.verifier).toBe("golden_fields_exact");
    expect(verdict.gate).toBe(true);
    expect(verdict.score).toBe(1.0);
  });

  test("values compare trimmed and case-sensitive (ADR-0005)", async () => {
    const fields = { currency: "USD" };
    const trimmed = await runVerifier(instance(fields), '{"currency": "  USD  "}');
    expect(trimmed.gate).toBe(true);
    const caseMismatch = await runVerifier(instance(fields), '{"currency": "usd"}');
    expect(caseMismatch.gate).toBe(false);
    expect(caseMismatch.score).toBe(0);
  });

  test("numbers compare as strings", async () => {
    const fields = { quantity: "35" };
    const verdict = await runVerifier(instance(fields), '{"quantity": 35}');
    expect(verdict.gate).toBe(true);
    const decimal = await runVerifier(instance(fields), '{"quantity": 35.0}');
    expect(decimal.gate).toBe(true);
    const padded = await runVerifier(instance(fields), '{"quantity": "035"}');
    expect(padded.gate).toBe(false);
  });

  test("missing and null values count as wrong; extra keys are ignored", async () => {
    const fields = { invoice_number: "INV-1", tax: "1,006.20" };
    const verdict = await runVerifier(
      instance(fields),
      '{"invoice_number": "INV-1", "tax": null, "extra_key": "ignored"}',
    );
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBe(0.5);
    const detail = verdict.detail as {
      perKey: { key: string; actual: string | null; matched: boolean }[];
    };
    expect(detail.perKey).toHaveLength(2);
    expect(detail.perKey.find((entry) => entry.key === "tax")?.actual).toBeNull();
    expect(detail.perKey.find((entry) => entry.key === "tax")?.matched).toBe(false);
  });

  test("malformed, empty, or non-object output scores 0 and fails the gate", async () => {
    const fields = { invoice_number: "INV-1" };
    for (const output of [null, "", "not json at all", '["an","array"]', '"a bare string"']) {
      const verdict = await runVerifier(instance(fields), output);
      expect(verdict.gate).toBe(false);
      expect(verdict.score).toBe(0);
      expect((verdict.detail as { outcome: string }).outcome).toBe("invalid-output");
    }
  });

  test("gate ⟺ score === 1.0 on every verdict", async () => {
    const fields = { a: "1", b: "2", c: "3" };
    for (const output of [
      '{"a":"1","b":"2","c":"3"}',
      '{"a":"1","b":"2","c":"X"}',
      '{"a":"1"}',
      "broken",
    ]) {
      const verdict = await runVerifier(instance(fields), output);
      expect(verdict.gate).toBe(verdict.score === 1.0);
    }
  });
});
