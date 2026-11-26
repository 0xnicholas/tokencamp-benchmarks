/**
 * The canonical DROP eval test cases, vendored from
 * allenai/allennlp@b8fdc9c9 `allennlp/tests/tools/drop_eval_test.py` (the
 * script's final revision) — independent source-of-truth literals, not
 * recomputed expectations.
 */
import { describe, expect, test } from "bun:test";
import { getMetrics, normalizeAnswer } from "./drop-eval";

describe("DROP eval: normalizeAnswer (canonical TestDropEvalNormalize)", () => {
  test("number parse", () => {
    expect(normalizeAnswer("12.0")).toBe(normalizeAnswer("12.0  "));
    expect(normalizeAnswer("12.0")).toBe(normalizeAnswer("12.000"));
    expect(normalizeAnswer("12.0")).toBe(normalizeAnswer("12"));
    expect(normalizeAnswer("12.0")).toBe(normalizeAnswer("  1.2e1  "));
  });

  test("punctuations", () => {
    expect(normalizeAnswer("12.0 persons")).toBe("12.0 persons");
    expect(normalizeAnswer("S.K. Singh")).toBe("sk singh");
  });
});

describe("DROP eval: getMetrics (canonical TestDropEvalGetMetrics)", () => {
  test("float numbers", () => {
    expect(getMetrics(["78"], ["78.0"])).toEqual([1.0, 1.0]);
  });

  test("metric is length aware", () => {
    expect(getMetrics(["td"], ["td", "td"])).toEqual([0.0, 0.5]);
    expect(getMetrics("td", ["td", "td"])).toEqual([0.0, 0.5]);
    expect(getMetrics(["td", "td"], ["td"])).toEqual([0.0, 0.5]);
    expect(getMetrics(["td", "td"], "td")).toEqual([0.0, 0.5]);
    expect(getMetrics(["the", "fat", "cat", "the fat", "fat cat", "the fat cat"], ["cat"])).toEqual(
      [0.0, 0.17],
    );
    expect(getMetrics(["cat"], ["the", "fat", "cat", "the fat", "fat cat", "the fat cat"])).toEqual(
      [0.0, 0.17],
    );
    expect(
      getMetrics(["the", "fat", "cat", "the fat", "fat cat", "the fat cat"], ["cat", "cat dog"]),
    ).toEqual([0.0, 0.25]);
  });

  test("articles are ignored", () => {
    expect(getMetrics(["td"], ["the td"])).toEqual([1.0, 1.0]);
    expect(getMetrics(["the a NOT an ARTICLE the an a"], ["NOT ARTICLE"])).toEqual([1.0, 1.0]);
  });

  test("f1 ignores word order", () => {
    expect(getMetrics(["John Elton"], ["Elton John"])).toEqual([0.0, 1.0]);
    expect(getMetrics(["50 yard"], ["yard 50"])).toEqual([0.0, 1.0]);
    expect(getMetrics(["order word right"], ["right word order"])).toEqual([0.0, 1.0]);
  });

  test("periods commas and spaces are ignored", () => {
    expect(getMetrics(["Per.i.o.d...."], [".P....e.r,,i;;;o...d,,"])).toEqual([1.0, 1.0]);
    expect(getMetrics(["Spa     c  e   s     "], ["    Spa c     e s"])).toEqual([1.0, 1.0]);
  });

  test("splitting on hyphens", () => {
    expect(getMetrics(["78-yard"], ["78 yard"])).toEqual([1.0, 1.0]);
    expect(getMetrics(["78 yard"], ["78-yard"])).toEqual([1.0, 1.0]);
    expect(getMetrics(["78"], ["78-yard"])).toEqual([0.0, 0.67]);
    expect(getMetrics(["78-yard"], ["78"])).toEqual([0.0, 0.67]);
  });

  test("casing is ignored", () => {
    expect(getMetrics(["This was a triumph"], ["tHIS Was A TRIUMPH"])).toEqual([1.0, 1.0]);
  });

  test("overlap in correct cases", () => {
    expect(getMetrics(["Green bay packers"], ["Green bay packers"])).toEqual([1.0, 1.0]);
    expect(getMetrics(["Green bay", "packers"], ["Green bay", "packers"])).toEqual([1.0, 1.0]);
    expect(getMetrics(["Green", "bay", "packers"], ["Green", "bay", "packers"])).toEqual([
      1.0, 1.0,
    ]);
  });

  test("simple overlap in incorrect cases", () => {
    expect(getMetrics([""], ["army"])).toEqual([0.0, 0.0]);
    expect(getMetrics(["packers"], ["Green bay packers"])).toEqual([0.0, 0.5]);
    expect(getMetrics(["packers"], ["Green bay"])).toEqual([0.0, 0.0]);
    // if the numbers in the span don't match f1 is 0
    expect(getMetrics(["yard"], ["36 yard td"])).toEqual([0.0, 0.0]);
    expect(getMetrics(["23 yards"], ["43 yards"])).toEqual([0.0, 0.0]);
    // however, if number matches its not given extra weight over the non-functional words
    expect(getMetrics(["56 yards"], ["56 yd"])).toEqual([0.0, 0.5]);
    expect(getMetrics(["26"], ["26 yard td"])).toEqual([0.0, 0.5]);
  });

  test("multi-span overlap in incorrect cases", () => {
    // only consider bags with matching numbers if they are present
    expect(
      getMetrics(
        ["78-yard", "56", "28", "40", "44", "touchdown"],
        ["78-yard", "56 yard", "1 yard touchdown"],
      ),
    ).toEqual([0.0, 0.28]);

    // two copies of same value will account for only one match (optimal 1-1 alignment)
    expect(getMetrics(["23", "23 yard"], ["23-yard", "56 yards"])).toEqual([0.0, 0.5]);

    // matching done at individual span level and not pooled into one global bag
    expect(getMetrics(["John Karman", "Joe Hardy"], ["Joe Karman", "John Hardy"])).toEqual([
      0.0, 0.5,
    ]);

    // macro-averaging F1 over spans
    expect(
      getMetrics(["ottoman", "Kantakouzenous"], ["ottoman", "army of Kantakouzenous"]),
    ).toEqual([0.0, 0.75]);
  });

  test("order invariance", () => {
    expect(getMetrics(["a"], ["a", "b"])).toEqual([0, 0.5]);
    expect(getMetrics(["b"], ["a", "b"])).toEqual([0, 0.5]);
    expect(getMetrics(["b"], ["b", "a"])).toEqual([0, 0.5]);
  });
});

/**
 * Python semantics that JS gets subtly wrong by default — every expectation
 * below was produced by executing the canonical script, and the whole port is
 * differential-tested against it (dataset-derived + adversarial fuzz, 90k+
 * cases exact). Each case failed on an earlier ASCII-assuming port.
 */
describe("DROP eval: Python parity beyond ASCII", () => {
  test("article boundaries are Unicode-aware (Python \\b), not ASCII (JS \\b)", () => {
    // Python's \w includes non-ASCII letters, so there is no boundary in "aé";
    // a JS \b would strip the leading article out of these words.
    expect(normalizeAnswer("aérophobie")).toBe("aérophobie");
    expect(normalizeAnswer("caféthe")).toBe("caféthe");
    expect(normalizeAnswer("anémone")).toBe("anémone");
    // a real separator still exposes the article, as in the canonical script
    expect(normalizeAnswer("a érophobie")).toBe("érophobie");
    expect(normalizeAnswer("an\u00a0émone")).toBe("émone");
  });

  test("every Unicode decimal digit is a number (float() accepts all Nd blocks)", () => {
    for (const digit of ["٥", "۵", "५", "৫", "𝟝", "５"]) {
      expect(normalizeAnswer(digit)).toBe("5.0");
    }
    expect(getMetrics("٥", "5")).toEqual([1, 1]);
  });

  test("U+FEFF is not whitespace to Python (JS trim/split would drop it)", () => {
    expect(normalizeAnswer("\ufeff5")).toBe("\ufeff5");
    expect(getMetrics("\ufeff5", "5")).toEqual([0, 0]);
  });

  test("str.isspace() drives split (U+001C–U+001F count, U+FEFF does not)", () => {
    expect(normalizeAnswer("a\u001cb")).toBe("b"); // U+001C separates; the article is then a bare token
    expect(normalizeAnswer("a\ufeffb")).toBe("\ufeffb"); // no split, but the article still sits at a boundary
    expect(normalizeAnswer("5\u00a0")).toBe("5.0"); // float() trims U+00A0
  });

  test("float() grammar: underscores between digits, no hex/bin/octal literals", () => {
    expect(normalizeAnswer("1_0")).toBe("10.0");
    expect(normalizeAnswer("1_0_0_0")).toBe("1000.0");
    expect(normalizeAnswer("1e1_0")).toBe("10000000000.0");
    // punctuation removal happens only after the float() attempt fails, and
    // "_" is ASCII punctuation — so a malformed underscore form degrades to
    // its digits (canonical) rather than staying text or throwing.
    expect(normalizeAnswer("1__0")).toBe("10.0");
    expect(normalizeAnswer("1_")).toBe("1.0");
    for (const literal of ["0x1f", "0b11", "0o17"]) {
      expect(normalizeAnswer(literal)).toBe(literal); // not a number, left as text
    }
  });

  test("sign separated from its digits is not a float", () => {
    // "+\u00a05": float("+\xa05") raises; remove_punc then strips the "+"
    // first, so the canonical result is still 5.0 — the parser must not read
    // the sign-with-space form as a number directly.
    expect(normalizeAnswer("+\u00a05")).toBe("5.0");
    expect(normalizeAnswer("1e400")).toBe("inf");
  });
});
