import { describe, expect, test } from "bun:test";
import { extractMcqAnswer, normalizeMcqAnswer, stripMdLatex } from "./extract";

describe("MCQ answer extraction (ported reference table)", () => {
  test("reads the canonical Answer: $LETTER closer", () => {
    expect(extractMcqAnswer("Some reasoning...\n\nAnswer: C")).toBe("C");
    expect(extractMcqAnswer("Answer: b")).toBe("B");
    expect(extractMcqAnswer("**Answer: D**")).toBe("D");
  });

  test("reads parenthesised and boxed letters", () => {
    expect(extractMcqAnswer("The final choice is (B).")).toBe("B");
    expect(extractMcqAnswer("$\\boxed{A}$")).toBe("A");
    expect(extractMcqAnswer("Therefore, \\boxed{\\text{D}}.")).toBe("D");
  });

  test("a bare letter on its own line answers the question", () => {
    expect(extractMcqAnswer("reasoning\n\nC")).toBe("C");
    // No marker, no answer: the reference reads only lettered corners, so a
    // leading option-style "B)" prose line is not an answer.
    expect(extractMcqAnswer("B) option two")).toBeNull();
  });

  test("a named answer beats a stray parenthesised letter", () => {
    // "B" appears in prose as an option reference, but the closer wins.
    expect(extractMcqAnswer("Option (B) is tempting, but the correct one is:\nAnswer: A")).toBe(
      "A",
    );
  });

  test("multilingual answer markers resolve to ASCII letters", () => {
    expect(extractMcqAnswer("Respuesta: C")).toBe("C");
    expect(extractMcqAnswer("Réponse: D")).toBe("D");
    expect(extractMcqAnswer("答案：B")).toBe("B");
  });

  test("no letter in the completion yields null", () => {
    expect(extractMcqAnswer("")).toBeNull();
    expect(extractMcqAnswer("I cannot determine the answer.")).toBeNull();
  });

  test("latex and markdown dressing is stripped", () => {
    expect(stripMdLatex("$\\text{A}$")).toBe("A");
    expect(normalizeMcqAnswer("Ａ")).toBe("A");
  });
});
