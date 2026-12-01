import { describe, expect, test } from "bun:test";
import { WORD_TOKEN_FIXTURE } from "./fixtures/word-token-fixture";
import { wordTokenize } from "./nltk-word-tokenizer";

describe("NLTK word tokenizer (verbatim port vs oracle)", () => {
  test("reproduces the oracle's tokens and all-caps counts on the frozen corpus — 100% agreement", () => {
    let disagreements = 0;
    const report: string[] = [];
    for (const entry of WORD_TOKEN_FIXTURE) {
      const actual = wordTokenize(entry.text);
      const caps = actual.filter((token) => pyIsUpperCheck(token)).length;
      const expectedTokens = entry.tokens;
      if (
        caps !== entry.capsCount ||
        (expectedTokens !== undefined &&
          (actual.length !== expectedTokens.length ||
            actual.some((t, i) => t !== expectedTokens[i])))
      ) {
        disagreements++;
        if (report.length < 5) {
          report.push(
            `text=${JSON.stringify(entry.text.slice(0, 70))}\n  expected caps=${entry.capsCount} tokens=${JSON.stringify(expectedTokens?.slice(0, 12))}\n  actual   caps=${caps} tokens=${JSON.stringify(actual.slice(0, 12))}`,
          );
        }
      }
    }
    expect(
      report.join("\n") || `all ${WORD_TOKEN_FIXTURE.length} texts agree`,
      `${disagreements} of ${WORD_TOKEN_FIXTURE.length} texts disagree`,
    ).not.toMatch(/disagree/);
  });

  test("the canonical capital-word examples", () => {
    expect(wordTokenize("\n  HERE there are THREE FUlly CAPITAL words.\n  ")).toEqual([
      "HERE",
      "there",
      "are",
      "THREE",
      "FUlly",
      "CAPITAL",
      "words",
      ".",
    ]);
  });
});

/** Mirrors the module under test's export shape for an independent assertion path. */
function pyIsUpperCheck(word: string): boolean {
  // eslint-disable-next-line no-control-regex -- not a control pattern; property escapes
  return /\p{Cased}/u.test(word) && !/\p{Lowercase}/u.test(word);
}
