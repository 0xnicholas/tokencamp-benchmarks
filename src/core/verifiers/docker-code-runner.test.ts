import { describe, expect, test } from "bun:test";
import { VERIFIER_PARAMS, type CodegenInstance } from "../datasets";
import { buildDriverScript, DockerCodeTestRunner } from "./docker-code-runner";
import { extractCode } from "./mbpp-unit-tests";
import { runVerifier } from "./index";

const TESTS = [
  'assert remove_Occ("hello","l") == "heo"',
  'assert remove_Occ("abcda","a") == "bcd"',
  'assert remove_Occ("PHP","P") == "H"',
];

const instance = (): CodegenInstance => ({
  id: "mbpp-test-11",
  task_type: "code_generation",
  seed: {
    name: "mbpp",
    version: "test",
    license: "Apache-2.0",
    source_url: "https://example.com/mbpp",
  },
  initial_state: {
    prompt: "write a function",
    entry_point: "remove_Occ",
    function_signature: "def remove_Occ(s,ch)",
    test_setup_code: "",
  },
  expected_outcome: { tests: TESTS, entry_point: "remove_Occ" },
  verifier: { name: "mbpp_unit_tests", params: VERIFIER_PARAMS.mbpp_unit_tests },
  difficulty: null,
  contamination: { disclosed: true, notes: "public dataset" },
});

describe("buildDriverScript", () => {
  test("embeds setup, submission, and test as base64 without escaping hazards", () => {
    const setup = 'import math\nx = "tricky \\" quotes"';
    const submission = "def f(n):\n    return n * 2";
    const test = "assert f(2) == 4";
    const script = buildDriverScript(setup, submission, test);
    const b64 = [...script.matchAll(/b64decode\("([^"]+)"\)/g)].map((match) => match[1]!);
    expect(b64).toHaveLength(3);
    expect(Buffer.from(b64[0]!, "base64").toString("utf8")).toBe(setup);
    expect(Buffer.from(b64[1]!, "base64").toString("utf8")).toBe(submission);
    expect(Buffer.from(b64[2]!, "base64").toString("utf8")).toBe(test);
    // verdict JSON + distinct AssertionError handling pinned by structure
    expect(script).toContain('"outcome": "passed"');
    expect(script).toContain('"outcome": "failed"');
    expect(script).toContain('"outcome": "error"');
    expect(script).toContain("except AssertionError");
  });
});

describe("extractCode", () => {
  test("strips one leading fence with a language tag", () => {
    const { code, mode } = extractCode("```python\ndef f(): pass\n```");
    expect(mode).toBe("fenced");
    expect(code).toBe("def f(): pass");
  });

  test("strips a bare fence and drops trailing prose after it", () => {
    const { code, mode } = extractCode("```\ndef f(): pass\n```\n\nExplanation follows.");
    expect(mode).toBe("fenced");
    expect(code).toBe("def f(): pass");
  });

  test("unfenced output runs verbatim", () => {
    const { code, mode } = extractCode("def f(): pass");
    expect(mode).toBe("verbatim");
    expect(code).toBe("def f(): pass");
  });

  test("an unterminated fence still strips the opening line", () => {
    const { code, mode } = extractCode("```python\ndef f(): pass");
    expect(mode).toBe("fenced");
    expect(code).toBe("def f(): pass");
  });
});

// Real Docker path — auto-skipped when docker or the pinned image is absent
// so `bun test` stays hermetic (operator decision on ticket #16).
const dockerBin = Bun.which("docker");
const imageReady =
  dockerBin !== null &&
  Bun.spawnSync([dockerBin, "images", "-q", "python:3.12-slim"]).stdout.toString().trim() !== "";

describe("DockerCodeTestRunner (integration)", () => {
  test.skipIf(dockerBin === null || !imageReady)(
    "a correct submission passes all 3 hidden tests end-to-end",
    async () => {
      const verdict = await runVerifier(
        instance(),
        "def remove_Occ(s,ch):\n    first = s.find(ch)\n    last = s.rfind(ch)\n    return s[:first] + s[first+1:last] + s[last+1:]",
      );
      expect(verdict.gate).toBe(true);
      expect(verdict.score).toBe(1.0);
    },
    60_000,
  );

  test.skipIf(dockerBin === null || !imageReady)(
    "a wrong assertion counts as a failed test",
    async () => {
      const verdict = await runVerifier(instance(), "def remove_Occ(s,ch):\n    return s");
      expect(verdict.gate).toBe(false);
      const detail = verdict.detail as { passed: number; perTest: { outcome: string }[] };
      expect(detail.passed).toBe(0);
      expect(detail.perTest.every((entry) => entry.outcome === "failed")).toBe(true);
    },
    60_000,
  );

  test.skipIf(dockerBin === null || !imageReady)(
    "a load error (missing function) counts as failed tests, not skipped",
    async () => {
      const verdict = await runVerifier(instance(), "pass");
      expect(verdict.gate).toBe(false);
      expect(verdict.score).toBe(0);
      const detail = verdict.detail as { perTest: { outcome: string; message: string | null }[] };
      expect(detail.perTest.every((entry) => entry.outcome === "error")).toBe(true);
      expect(detail.perTest[0]!.message).toContain("remove_Occ");
    },
    60_000,
  );

  test.skipIf(dockerBin === null || !imageReady)(
    "runaway code is killed as a timeout",
    async () => {
      const runner = new DockerCodeTestRunner();
      const result = await runner.runTest({
        script: buildDriverScript("", "while True:\n    pass", "assert True"),
        image: "python:3.12-slim",
        networkOff: true,
        timeoutMs: 2_000,
      });
      expect(result.outcome).toBe("timeout");
    },
    30_000,
  );

  test.skipIf(dockerBin === null || !imageReady)(
    "the container has no network",
    async () => {
      const runner = new DockerCodeTestRunner();
      const result = await runner.runTest({
        script: buildDriverScript(
          "",
          "import urllib.request\nurllib.request.urlopen('https://example.com', timeout=5)",
          "assert True",
        ),
        image: "python:3.12-slim",
        networkOff: true,
        timeoutMs: 15_000,
      });
      // network-off must make the fetch fail — the test asserts an error outcome
      expect(result.outcome).toBe("error");
    },
    30_000,
  );
});
