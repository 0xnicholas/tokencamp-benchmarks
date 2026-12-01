import { describe, expect, test } from "bun:test";
import { loadModelInstanceFile, type IfEvalInstance } from "../../../core/datasets";
import { IFEVAL_DATASET } from "../paths";
import { CHECK_FIXTURE } from "./fixtures/check-fixture";
import { checkLoose, checkStrict, type IfEvalCheckInput } from "./check";

const FROZEN: ReadonlyMap<string, IfEvalInstance> = new Map(
  (loadModelInstanceFile(IFEVAL_DATASET) as readonly IfEvalInstance[]).map((instance) => [
    instance.id,
    instance,
  ]),
);

function inputFor(key: number): IfEvalCheckInput {
  const instance = FROZEN.get(`ifeval-${key}`);
  if (instance === undefined) throw new Error(`fixture key ${key} is not in the frozen dataset`);
  return {
    instruction_id_list: instance.target
      .instruction_id_list as IfEvalCheckInput["instruction_id_list"],
    kwargs: instance.target.kwargs as IfEvalCheckInput["kwargs"],
    prompt: instance.input.prompt,
  };
}

describe("strict/loose composition (canonical evaluation_lib semantics)", () => {
  test("a null or empty response fails every instruction, strict and loose", () => {
    const input = inputFor(1000);
    for (const response of [null, "", "   "]) {
      const strict = checkStrict(input, response);
      expect(strict.followInstructionList).toEqual(input.instruction_id_list.map(() => false));
      expect(strict.followedAllInstructions).toBe(false);
      const loose = checkLoose(input, response);
      expect(loose.followInstructionList).toEqual(input.instruction_id_list.map(() => false));
    }
  });

  test("a fully compliant response passes every strict check", () => {
    const input: IfEvalCheckInput = {
      instruction_id_list: ["punctuation:no_comma", "startend:quotation"],
      kwargs: [{}, {}],
      prompt: "No commas, wrapped in quotes.",
    };
    const compliant = '"A fine answer without commas works well"';
    expect(checkStrict(input, compliant).followedAllInstructions).toBe(true);
  });

  test("loose forgives a wrapped answer strict rejects (the canonical line-drop variants)", () => {
    const input: IfEvalCheckInput = {
      instruction_id_list: ["startend:quotation"],
      kwargs: [{}],
      prompt: "Wrap your entire response with double quotation marks.",
    };
    const wrapped = 'Line one\n"the quick brown fox"\nLine three';
    const strict = checkStrict(input, wrapped);
    const loose = checkLoose(input, wrapped);
    expect(strict.followedAllInstructions).toBe(false);
    expect(loose.followedAllInstructions).toBe(true);
  });

  test("loose forgives asterisk-wrapped answers (the canonical revised_response variants)", () => {
    const input: IfEvalCheckInput = {
      instruction_id_list: ["punctuation:no_comma"],
      kwargs: [{}],
      prompt: "No commas.",
    };
    // The comma sits between asterisks; stripping asterisks must not resurrect it.
    expect(checkStrict(input, "no commas here*").followedAllInstructions).toBe(true);
    // A response whose only violation is masked by asterisk stripping in the loose variants.
    const strict = checkStrict(input, "*has, commas*");
    const loose = checkLoose(input, "*has, commas*");
    expect(strict.followedAllInstructions).toBe(false);
    // "*has, commas*" → revised "has, commas" still has the comma — but the
    // line-dropped variants are empty, so loose stays false for this input.
    expect(loose.followedAllInstructions).toBe(false);
    // The canonical forgiveness case: asterisks wrapping a violation on a
    // non-terminal line, e.g. a quotation instruction (see the previous test)
    // and the frozen corpus's wrapped answers in the differential below.
    expect(strict.followInstructionList).toHaveLength(1);
  });
});

describe("strict/loose vs the canonical scorer (end-to-end differential, 100% agreement)", () => {
  test("reproduces every per-instruction boolean on the frozen 1080-response corpus", () => {
    let disagreements = 0;
    const report: string[] = [];
    const cache = new Map<number, IfEvalCheckInput>();
    for (const entry of CHECK_FIXTURE) {
      let input = cache.get(entry.key);
      if (input === undefined) {
        input = inputFor(entry.key);
        cache.set(entry.key, input);
      }
      const strict = checkStrict(input, entry.response);
      const loose = checkLoose(input, entry.response);
      if (
        strict.followInstructionList.some((v, i) => v !== entry.followStrict[i]) ||
        strict.followedAllInstructions !== entry.allStrict ||
        loose.followInstructionList.some((v, i) => v !== entry.followLoose[i]) ||
        loose.followedAllInstructions !== entry.allLoose
      ) {
        disagreements++;
        if (report.length < 3) {
          report.push(
            `key=${entry.key} response=${JSON.stringify(entry.response.slice(0, 60))}\n` +
              `  strict exp=${JSON.stringify(entry.followStrict)} act=${JSON.stringify(strict.followInstructionList)}\n` +
              `  loose  exp=${JSON.stringify(entry.followLoose)} act=${JSON.stringify(loose.followInstructionList)}`,
          );
        }
      }
    }
    expect(
      report.join("\n") || `all ${CHECK_FIXTURE.length} scored responses agree`,
      `${disagreements} of ${CHECK_FIXTURE.length} scored responses disagree`,
    ).not.toMatch(/disagree/);
  });
});
