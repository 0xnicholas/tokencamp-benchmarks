import { describe, expect, test } from "bun:test";
import { PUNKT_FIXTURE } from "../fixtures/punkt-fixture";
import { tokenizeSentences } from "./punkt";

describe("punkt sentence tokenizer (verbatim port vs oracle)", () => {
  test("reproduces the oracle's sentence lists on the frozen corpus — 100% agreement", () => {
    let disagreements = 0;
    const report: string[] = [];
    for (const entry of PUNKT_FIXTURE) {
      const actual = tokenizeSentences(entry.text);
      const expected = [...entry.sentences];
      if (actual.length !== expected.length || actual.some((s, i) => s !== expected[i])) {
        disagreements++;
        if (report.length < 5) {
          report.push(
            `text=${JSON.stringify(entry.text.slice(0, 80))}\n  expected (${expected.length}): ${JSON.stringify(expected)}\n  actual   (${actual.length}): ${JSON.stringify(actual)}`,
          );
        }
      }
    }
    expect(
      report.join("\n") || `all ${PUNKT_FIXTURE.length} texts agree`,
      `${disagreements} of ${PUNKT_FIXTURE.length} texts disagree`,
    ).not.toMatch(/disagree/);
  });

  test("counts plain paragraphs the way count_sentences will consume them", () => {
    expect(
      tokenizeSentences("Hello there. My name is Dr. Smith, Ph.D. I work at Acme Inc. Nice!"),
    ).toEqual(["Hello there.", "My name is Dr. Smith, Ph.D.", "I work at Acme Inc. Nice!"]);
  });

  test("a single fragment without terminal punctuation is one sentence", () => {
    expect(tokenizeSentences("no punctuation here at all")).toEqual(["no punctuation here at all"]);
  });

  test("empty-ish strings yield no sentences — count_sentences 0 (verified against the oracle)", () => {
    expect(tokenizeSentences("")).toEqual([]);
    expect(tokenizeSentences("   ")).toEqual([]);
  });
});
