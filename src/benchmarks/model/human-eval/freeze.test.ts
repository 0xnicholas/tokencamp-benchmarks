import { describe, expect, test } from "bun:test";
import { buildHumanEvalInstance, parseHumanEvalTest } from "./freeze";

/** Real upstream `test` fields (openai/human-eval @ b9453e8f…), verbatim. */
const SIMPLE =
  "\n\nMETADATA = {\n    'author': 'jt',\n    'dataset': 'test'\n}\n\n\ndef check(candidate):\n    assert candidate([1.0, 2.0, 3.9, 4.0, 5.0, 2.2], 0.3) == True\n    assert candidate([1.0, 2.0, 3.9, 4.0, 5.0, 2.2], 0.05) == False\n\n";

const EMPTY_METADATA =
  '\n\nMETADATA = {}\n\n\ndef check(candidate):\n    assert candidate(8, 3) == "22"\n    for x in range(2, 8):\n        assert candidate(x, x + 1) == str(x)\n\n';

const BODY_IMPORTS =
  "\n\nMETADATA = {}\n\n\ndef check(candidate):\n    import math\n    import random\n    rng = random.Random(42)\n    assert abs(poly([1.0, 2.0], 0.0) - 1.0) < 1e-4\n\n";

const MULTI_LINE =
  '\n\ndef check(candidate):\n\n    # Check some simple cases\n    assert candidate("abcde") == 2, "Test 1"\n    assert candidate("a b c") == [\n        "a",\n        "b",\n        "c",\n    ]\n';

const NO_PREAMBLE = "def check(candidate):\n    assert candidate(1) == 1\n";

describe("HumanEval freeze parser", () => {
  test("a plain assert body: imports empty, body dedented, METADATA dropped", () => {
    const parsed = parseHumanEvalTest(SIMPLE);
    expect(parsed.imports).toBe("");
    expect(parsed.checkBody).toBe(
      "assert candidate([1.0, 2.0, 3.9, 4.0, 5.0, 2.2], 0.3) == True\nassert candidate([1.0, 2.0, 3.9, 4.0, 5.0, 2.2], 0.05) == False",
    );
  });

  test("procedural bodies stay whole: for-loops and comments keep their structure", () => {
    const parsed = parseHumanEvalTest(EMPTY_METADATA);
    expect(parsed.imports).toBe("");
    expect(parsed.checkBody).toBe(
      'assert candidate(8, 3) == "22"\nfor x in range(2, 8):\n    assert candidate(x, x + 1) == str(x)',
    );
  });

  test("body-level imports hoist into the imports field, in first-appearance order", () => {
    expect(parseHumanEvalTest(BODY_IMPORTS).imports).toBe("import math\nimport random");
    expect(parseHumanEvalTest(BODY_IMPORTS).checkBody).toBe(
      "rng = random.Random(42)\nassert abs(poly([1.0, 2.0], 0.0) - 1.0) < 1e-4",
    );
  });

  test("module-level imports, comments, and multi-line statements freeze verbatim", () => {
    const withModuleImport = "import math\n\n\n" + MULTI_LINE;
    const parsed = parseHumanEvalTest(withModuleImport);
    expect(parsed.imports).toBe("import math");
    expect(parsed.checkBody).toContain("# Check some simple cases");
    expect(parsed.checkBody).toContain('assert candidate("a b c") == [');
    expect(parsed.checkBody.split("\n").length).toBe(7);
  });

  test("a preamble-less test field parses the same way", () => {
    expect(parseHumanEvalTest(NO_PREAMBLE)).toEqual({
      imports: "",
      checkBody: "assert candidate(1) == 1",
    });
  });

  test("structural violations refuse loudly instead of mis-freezing grading material", () => {
    expect(() => parseHumanEvalTest("assert candidate(1) == 1\n")).toThrow("def check");
    expect(() => parseHumanEvalTest("def check(candidate):\nassert candidate(1) == 1\n")).toThrow(
      "4-space-indented",
    );
    expect(() => parseHumanEvalTest("def check(candidate):\n    x = 1\n")).toThrow("assert");
    expect(() =>
      parseHumanEvalTest("def check(candidate):\n    assert candidate(1) == 1\n\nimport os\n"),
    ).not.toThrow(); // body-level imports are legal anywhere in the body
    expect(() => parseHumanEvalTest("garbage\n\ndef check(candidate):\n    assert True\n")).toThrow(
      "unexpected line",
    );
  });

  test("buildHumanEvalInstance freezes the row shape and checks its invariants", () => {
    const seed = {
      name: "human-eval",
      version: "openai/human-eval@b9453e8f1865df0a0057a1383767caa400acfbcf",
      license: "MIT",
      source_url: "https://github.com/openai/human-eval",
    };
    const contamination = { disclosed: true as const, notes: "fixture" };
    const instance = buildHumanEvalInstance(
      {
        task_id: "HumanEval/7",
        prompt: "def beforespace(s: str) -> str:\n",
        entry_point: "beforespace",
        test: NO_PREAMBLE,
      },
      7,
      seed,
      contamination,
    );
    expect(instance).toEqual({
      id: "human_eval-7",
      benchmark: "human_eval",
      seed,
      input: { prompt: "def beforespace(s: str) -> str:\n" },
      target: { entry_point: "beforespace", imports: "", check_body: "assert candidate(1) == 1" },
      contamination,
    });

    expect(() =>
      buildHumanEvalInstance(
        { task_id: "HumanEval/8", prompt: "def f():\n", entry_point: "f", test: NO_PREAMBLE },
        7,
        seed,
        contamination,
      ),
    ).toThrow("HumanEval/8");
    expect(() =>
      buildHumanEvalInstance(
        { task_id: "HumanEval/7", prompt: "def g():\n", entry_point: "zz", test: NO_PREAMBLE },
        7,
        seed,
        contamination,
      ),
    ).toThrow("entry_point");
    expect(() =>
      buildHumanEvalInstance(
        { task_id: "HumanEval/7", prompt: "def f():", entry_point: "f", test: NO_PREAMBLE },
        7,
        seed,
        contamination,
      ),
    ).toThrow("newline");
  });
});
