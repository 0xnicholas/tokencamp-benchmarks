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
