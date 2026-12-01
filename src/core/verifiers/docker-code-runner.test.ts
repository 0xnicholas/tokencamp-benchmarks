import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  test("embeds submission, setup, and test as base64 — the submission first — without escaping hazards", () => {
    const setup = 'import math\nx = "tricky \\" quotes"';
    const submission = "def f(n):\n    return n * 2";
    const test = "assert f(2) == 4";
    const script = buildDriverScript(setup, submission, test);
    const b64 = [...script.matchAll(/b64decode\("([^"]+)"\)/g)].map((match) => match[1]!);
    expect(b64).toHaveLength(3);
    // The submission loads before the setup runs: the setup is fixture code
    // for the hidden tests and may name what the submission defines.
    expect(Buffer.from(b64[0]!, "base64").toString("utf8")).toBe(submission);
    expect(Buffer.from(b64[1]!, "base64").toString("utf8")).toBe(setup);
    expect(Buffer.from(b64[2]!, "base64").toString("utf8")).toBe(test);
    // verdict JSON + distinct AssertionError handling pinned by structure
    expect(script).toContain('"outcome": "passed"');
    expect(script).toContain('"outcome": "failed"');
    expect(script).toContain('"outcome": "error"');
    expect(script).toContain("except AssertionError");
  });
});

// The driver is pure Python, so its execution order is proven without Docker
// by running it under a local python3 — auto-skipped when none is present so
// `bun test` stays hermetic. Only test-authored code executes here.
const pythonBin = Bun.which("python3");

interface RawVerdict {
  readonly outcome: string;
  readonly message?: string;
  readonly phase?: string;
}

function runDriverLocally(script: string): RawVerdict {
  const result = Bun.spawnSync([pythonBin!, "-"], { stdin: Buffer.from(script, "utf8") });
  const lines = result.stdout
    .toString()
    .split("\n")
    .filter((line) => line.trim() !== "");
  return JSON.parse(lines[lines.length - 1]!) as RawVerdict;
}

describe("buildDriverScript (execution order, local python3)", () => {
  test.skipIf(pythonBin === null)(
    "the setup runs after the submission: fixture code naming what the submission defines passes (mbpp-test-367's shape)",
    () => {
      const submission = [
        "class Node:",
        "    def __init__(self, data):",
        "        self.data = data",
        "        self.left = None",
        "        self.right = None",
        "def is_tree_balanced(root):",
        "    def height(node):",
        "        return 0 if node is None else 1 + max(height(node.left), height(node.right))",
        "    return root is None or (",
        "        abs(height(root.left) - height(root.right)) <= 1",
        "        and is_tree_balanced(root.left)",
        "        and is_tree_balanced(root.right)",
        "    )",
      ].join("\n");
      // The frozen instance's setup, verbatim in shape: trees built from Node.
      const setup =
        "root = Node(1) \r\nroot.left = Node(2) \r\nroot.right = Node(3) \r\n" +
        "root.left.left = Node(4) \r\nroot.left.right = Node(5) \r\n" +
        "root.left.left.left = Node(8)\r\n";
      expect(
        runDriverLocally(
          buildDriverScript(setup, submission, "assert is_tree_balanced(root) == False"),
        ),
      ).toEqual({ outcome: "passed" });
      expect(
        runDriverLocally(
          buildDriverScript(setup, submission, "assert is_tree_balanced(root) == True"),
        ),
      ).toMatchObject({ outcome: "failed" });
    },
  );

  test.skipIf(pythonBin === null)(
    "a setup that errors on its own reports the setup phase, after the submission loaded",
    () => {
      const verdict = runDriverLocally(
        buildDriverScript(
          "import no_such_module_for_tokencamp_tests",
          "def f(n):\n    return n",
          "assert f(1) == 1",
        ),
      );
      expect(verdict.outcome).toBe("error");
      expect(verdict.phase).toBe("setup");
      expect(verdict.message).toContain("no_such_module_for_tokencamp_tests");
    },
  );

  test.skipIf(pythonBin === null)("a submission that fails to load never reaches the setup", () => {
    const verdict = runDriverLocally(
      buildDriverScript(
        "raise RuntimeError('setup must not run')",
        "raise RuntimeError('load failed')",
        "assert True",
      ),
    );
    expect(verdict.outcome).toBe("error");
    expect(verdict.phase).toBe("load");
    expect(verdict.message).toContain("load failed");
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

  test("the default verbatim path trims — MBPP completions are whole functions", () => {
    expect(extractCode("  def f(): pass  ").code).toBe("def f(): pass");
    expect(extractCode("    return 1").code).toBe("return 1");
  });

  test("preserveIndent keeps a body-only fragment's indentation (HumanEval's canonical form)", () => {
    // The upstream dataset's canonical_solution and example solutions are
    // body-only fragments appended under the prompt's open def; trimming the
    // first line's indent scored all 164 of them 0 (#29 wrap-up).
    const body = "    for i in range(2):\n        assert i < 2\n    return True";
    expect(extractCode(body, { preserveIndent: true })).toEqual({ code: body, mode: "verbatim" });
    // trailing whitespace still goes; a fenced body-only block keeps its indent either way
    expect(extractCode(`${body}\n\n`, { preserveIndent: true }).code).toBe(body);
    expect(extractCode(`\`\`\`python\n${body}\n\`\`\``, { preserveIndent: true })).toEqual({
      code: body,
      mode: "fenced",
    });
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

// Hermetic path — a fake `docker` binary exercises the process/pipe/timeout
// handling without Docker or a network.
let fakeDir = "";

beforeAll(async () => {
  fakeDir = await mkdtemp(join(tmpdir(), "fake-docker-"));
});

afterAll(async () => {
  if (fakeDir !== "") await rm(fakeDir, { recursive: true, force: true });
});

async function fakeDocker(
  name: string,
  body: (logPath: string) => string,
): Promise<{ bin: string; log: string }> {
  const bin = join(fakeDir, `${name}.sh`);
  const log = join(fakeDir, `${name}.log`);
  await writeFile(bin, `#!/bin/sh\n${body(log)}\n`, "utf8");
  await chmod(bin, 0o755);
  return { bin, log };
}

const callsOf = async (logPath: string): Promise<string[]> =>
  existsSync(logPath) ? (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean) : [];

describe("DockerCodeTestRunner (fake docker binary)", () => {
  test("prepare pulls a missing image and inspects a present one", async () => {
    const missing = await fakeDocker(
      "prepare-missing",
      (log) => `echo "$*" >> "${log}"\n[ "$1" = "image" ] && exit 1\nexit 0`,
    );
    await new DockerCodeTestRunner(missing.bin).prepare("python:3.12-slim");
    expect(await callsOf(missing.log)).toEqual([
      "image inspect python:3.12-slim",
      "pull python:3.12-slim",
    ]);

    const present = await fakeDocker("prepare-present", (log) => `echo "$*" >> "${log}"\nexit 0`);
    await new DockerCodeTestRunner(present.bin).prepare("python:3.12-slim");
    expect(await callsOf(present.log)).toEqual(["image inspect python:3.12-slim"]);
  });

  test("prepare refuses loudly when the image cannot be pulled", async () => {
    const broken = await fakeDocker(
      "prepare-broken",
      () => `[ "$1" = "image" ] && exit 1\necho "manifest unknown" >&2\nexit 1`,
    );
    await expect(new DockerCodeTestRunner(broken.bin).prepare("python:3.12-slim")).rejects.toThrow(
      /docker pull python:3\.12-slim failed.*manifest unknown/s,
    );
  });

  test("runTest never pulls: the prepared image is used as-is", async () => {
    const fake = await fakeDocker(
      "run-args",
      (log) =>
        `echo "$*" >> "${log}"\nif [ "$1" = "kill" ]; then exit 0; fi\necho '{"outcome": "passed"}'`,
    );
    const result = await new DockerCodeTestRunner(fake.bin).runTest({
      script: "print(1)",
      image: "python:3.12-slim",
      networkOff: true,
      timeoutMs: 5_000,
    });
    expect(result).toEqual({ outcome: "passed", message: null });
    const run = (await callsOf(fake.log)).find((line) => line.startsWith("run "));
    expect(run).toContain("--pull=never");
    expect(run).toContain("--network=none");
  });

  test("a timeout returns at the budget, not when the pipes finally close", async () => {
    // Reproduces the real hang: the client is killed at the budget, but a
    // descendant still holds stdout open (a killed `docker run` mid-pull did
    // exactly this — a 2s budget returned after 118s).
    const fake = await fakeDocker(
      "timeout-drain",
      () => `if [ "$1" = "kill" ]; then exit 0; fi\necho '{"outcome": "passed"}'\nsleep 5 &\nwait`,
    );
    const started = Date.now();
    const result = await new DockerCodeTestRunner(fake.bin).runTest({
      script: "print(1)",
      image: "python:3.12-slim",
      networkOff: false,
      timeoutMs: 300,
    });
    const elapsed = Date.now() - started;
    expect(result.outcome).toBe("timeout");
    expect(elapsed).toBeLessThan(3_000);
  });
});
