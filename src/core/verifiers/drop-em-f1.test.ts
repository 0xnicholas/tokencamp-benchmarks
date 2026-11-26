import { describe, expect, test } from "bun:test";
import { VERIFIER_PARAMS, type CorpusQaInstance } from "../datasets";
import { runVerifier } from "./index";

const instance = (
  answers: readonly string[],
  validatedAnswers: readonly (readonly string[])[],
): CorpusQaInstance => ({
  id: "drop-test-1",
  task_type: "corpus_qa",
  seed: {
    name: "drop",
    version: "test",
    license: "CC BY-SA 4.0",
    source_url: "https://example.com/drop",
  },
  initial_state: { passage: "the passage", question: "the question?" },
  expected_outcome: { answers, validated_answers: validatedAnswers, answer_types: ["span"] },
  verifier: { name: "drop_em_f1", params: VERIFIER_PARAMS.drop_em_f1 },
  difficulty: null,
  contamination: { disclosed: true, notes: "public dataset" },
});

describe("runVerifier: drop_em_f1", () => {
  test("exact answer passes the gate with F1 1.0", async () => {
    const verdict = await runVerifier(instance(["8"], [["8"]]), "8");
    expect(verdict.verifier).toBe("drop_em_f1");
    expect(verdict.gate).toBe(true);
    expect(verdict.score).toBe(1.0);
  });

  test("canonical number normalization: 8 ≡ 8.0", async () => {
    const verdict = await runVerifier(instance(["8"], []), "8.0");
    expect(verdict.gate).toBe(true);
    expect(verdict.score).toBe(1.0);
  });

  test("max over gold answers and validated answers", async () => {
    const verdict = await runVerifier(instance(["2"], [["3"], ["5"]]), "5");
    expect(verdict.gate).toBe(true);
    expect(verdict.score).toBe(1.0);
    const miss = await runVerifier(instance(["2"], [["3"]]), "9");
    expect(miss.gate).toBe(false);
    expect(miss.score).toBe(0);
  });

  test("multi-span gold candidates score via canonical span alignment", async () => {
    // predicted "Tom and Jerry" (verbatim, one span) vs gold spans [Tom, Jerry]:
    // canonical alignment is per span, never pooled into one bag — the single
    // prediction aligns to one gold span (F1 0.5) and the macro-average over
    // max(1, 2) slots halves it; the same 0.5 comes from the single-span golds.
    const verdict = await runVerifier(
      instance(["Tom", "Jerry"], [["Tom", "Jerry"]]),
      "Tom and Jerry",
    );
    expect(verdict.gate).toBe(false); // EM is span-set equality — "tom and jerry" ≠ "tom"/"jerry"
    expect(verdict.score).toBe(0.5);
  });

  test("output scored verbatim after whitespace trim only", async () => {
    const verdict = await runVerifier(instance(["Kris Brown"], []), "  Kris Brown\n");
    expect(verdict.gate).toBe(true);
    const article = await runVerifier(instance(["Kris Brown"], []), "the Kris Brown");
    expect(article.gate).toBe(true); // DROP normalization ignores articles
    expect(article.score).toBe(1.0);
  });

  test("empty or missing prediction scores 0 (canonical missing-prediction rule)", async () => {
    for (const output of [null, "", "   "]) {
      const verdict = await runVerifier(instance(["8"], []), output);
      expect(verdict.gate).toBe(false);
      expect(verdict.score).toBe(0);
    }
  });

  test("gold candidates with an empty first span are skipped (canonical rule)", async () => {
    // canonical evaluate_json: candidates whose first span is blank never score
    const verdict = await runVerifier(instance([""], [["  "]]), "anything");
    expect(verdict.gate).toBe(false);
    expect(verdict.score).toBe(0);
  });

  test("detail discloses the candidate count and scored prediction", async () => {
    const verdict = await runVerifier(instance(["8"], [["9"], ["10"]]), "8");
    const detail = verdict.detail as { outcome: string; candidates: number; predicted: string };
    expect(detail.outcome).toBe("scored");
    expect(detail.candidates).toBe(3);
    expect(detail.predicted).toBe("8");
  });
});
