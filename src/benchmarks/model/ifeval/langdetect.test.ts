import { describe, expect, test } from "bun:test";
import { LANGDETECT_FIXTURE } from "./fixtures/langdetect-fixture";
import { detectLanguage } from "./langdetect/detect";

describe("langdetect port vs oracle (seed 0)", () => {
  test("the canonical instructions_test.py cases detect exactly", () => {
    expect(detectLanguage("The response is English")).toBe("en");
    expect(detectLanguage("Desayunamos en McDonald's hoy")).toBe("es");
    expect(detectLanguage("Today we visit the Louvre")).toBe("en");
  });

  test("every clear-language passage in the frozen corpus detects exactly", () => {
    // The fixture's multilingual section (its first 66 entries) is the part the
    // oracle validated against the intended language; the port must match it
    // exactly — these are the responses the frozen prompts actually ask for.
    const multilingual = LANGDETECT_FIXTURE.slice(0, 66);
    const mismatches = multilingual.filter((entry) => {
      try {
        return detectLanguage(entry.text) !== entry.lang;
      } catch {
        return entry.lang !== null;
      }
    });
    expect(mismatches).toEqual([]);
  });

  test("feature-less text throws where Python raises LangDetectException", () => {
    expect(() => detectLanguage("42")).toThrow();
    expect(() => detectLanguage("")).toThrow();
  });

  test("overall agreement with the frozen oracle stays at or above 95%", () => {
    let agree = 0;
    let oracleNull = 0;
    for (const entry of LANGDETECT_FIXTURE) {
      if (entry.lang === null) {
        oracleNull++;
        try {
          detectLanguage(entry.text);
          // port detected something where the oracle raised — count as disagreement
        } catch {
          agree++;
        }
        continue;
      }
      try {
        if (detectLanguage(entry.text) === entry.lang) agree++;
      } catch {
        // port raised where the oracle detected — disagreement
      }
    }
    const total = LANGDETECT_FIXTURE.length;
    const rate = agree / total;
    expect(rate).toBeGreaterThanOrEqual(0.95);
    expect(`${agree}/${total} agree (${oracleNull} oracle-null)`).toMatch(/^\d+\/\d+/);
  });
});
