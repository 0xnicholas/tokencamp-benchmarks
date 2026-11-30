import { describe, expect, test } from "bun:test";
import { fillAll } from "./template";

describe("fillAll", () => {
  test("fills every token in one pass", () => {
    expect(fillAll("a={a} b={b}", { "{a}": "1", "{b}": "2" })).toBe("a=1 b=2");
  });

  test("inserted values are never rescanned — a value containing a token renders verbatim", () => {
    // Sequential String.replace chains re-scan the result and would
    // substitute inside earlier insertions; single-pass filling must not.
    expect(
      fillAll("{doc}\n\nKeys:\n{keys}", {
        "{doc}": "memo {keys} and {doc} are literals",
        "{keys}": "- k",
      }),
    ).toBe("memo {keys} and {doc} are literals\n\nKeys:\n- k");
  });

  test("unknown tokens pass through unchanged", () => {
    expect(fillAll("keep {unknown} and {}", { "{a}": "1" })).toBe("keep {unknown} and {}");
  });
});
