/**
 * Sandbox driver integration (ticket #18) — real Docker, auto-skipped when
 * docker or the local images are absent, so `bun test` stays hermetic
 * (operator decision on ticket #16, same gate as the MBPP runner). The git
 * pipeline e2e uses a pre-pulled alpine/git image (a few MB); the real
 * SWE-bench eval-image path is exercised the same way in CI (map fog: CI
 * runners must support Docker with a configurable registry mirror).
 *
 * `envActivation: ""` throughout: alpine has no `/opt/miniconda3`, so the
 * fixture opts out of the eval-image conda activation the real images need
 * (see `SWEBENCH_ENV_ACTIVATION`); the activation itself is asserted in
 * `swebench-verify.test.ts`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { DockerCli } from "./docker";
import { extractOutcomePatch } from "./outcome";
import { runSwebenchVerification, type VerifyHost } from "./swebench-verify";
import type { AgenticInstance } from "../datasets";

const dockerBin = Bun.which("docker");
const imagePresent = (ref: string): boolean =>
  dockerBin !== null &&
  Bun.spawnSync([dockerBin, "images", "-q", ref]).stdout.toString().trim() !== "";
const pythonReady = imagePresent("python:3.12-slim");
// Pre-pull `alpine/git` (a few MB) to run the pipeline e2e; it never pulls at
// test time — hermetic `bun test` (operator decision on ticket #16).
const alpineGitReady = imagePresent("alpine/git");

let cli: DockerCli | null = null;
const containers: string[] = [];

afterAll(async () => {
  // belt and braces: nothing leaks between test runs (already-removed
  // containers surface as kill errors — ignore them)
  for (const name of containers.splice(0)) {
    Bun.spawnSync([dockerBin!, "kill", name], { stdout: "ignore", stderr: "ignore" });
  }
});

const tracked = (c: { name: string }) => {
  containers.push(c.name);
  return c;
};

/** Plain images have no /testbed — the keepalive creates the ADR-0007 workspace. */
const PYTHON_KEEPALIVE = ["sh", "-c", "mkdir -p /testbed && sleep infinity"];
const GIT_KEEPALIVE = {
  entrypoint: "sh",
  keepalive: ["-c", "mkdir -p /testbed && sleep 3600"],
} as const;

const gitInstance = (baseCommit: string, f2p: string[], p2p: string[]): AgenticInstance => ({
  id: "swebench-lite-django__django-11039",
  task_type: "agentic_repo_task",
  seed: { name: "swebench-lite", version: "test", license: "MIT", source_url: "x" },
  initial_state: {
    image: {
      tags: { x86_64: "alpine/git", arm64: "alpine/git" },
      digests: { x86_64: null, arm64: null },
      digest_status: "unpinned",
    },
    repo: "django/django",
    base_commit: baseCommit,
    problem_statement: "integration fixture",
  },
  expected_outcome: {
    test_patch:
      "diff --git a/tests/test_helper.py b/tests/test_helper.py\nindex 83db48f..bfec9a6 100644\n--- a/tests/test_helper.py\n+++ b/tests/test_helper.py\n@@ -1 +1 @@\n-old\n+new\n",
    fail_to_pass: f2p,
    pass_to_pass: p2p,
  },
  verifier: { name: "swebench_test_suite", params: {} },
  difficulty: null,
  contamination: { disclosed: true, notes: "" },
});

describe("DockerCli (integration)", () => {
  test.skipIf(dockerBin === null || !pythonReady)(
    "exec captures stdout, stderr, and exit codes; state persists across execs in one container",
    async () => {
      cli = new DockerCli();
      const container = tracked(
        await cli.createContainer("tokencamp-int-echo", "python:3.12-slim", {
          keepalive: PYTHON_KEEPALIVE,
        }),
      );
      const wrote = await cli.exec(container.name, ["bash", "-c", "cat > /testbed/persist.txt"], {
        timeoutMs: 10_000,
        stdin: "hello from the harness\n",
      });
      expect(wrote.exitCode).toBe(0);
      const read = await cli.exec(container.name, ["bash", "-c", "cat /testbed/persist.txt"], {
        timeoutMs: 10_000,
      });
      expect(read.stdout).toBe("hello from the harness\n");
      const failing = await cli.exec(container.name, ["bash", "-c", "echo err >&2; exit 3"], {
        timeoutMs: 10_000,
      });
      expect(failing.exitCode).toBe(3);
      expect(failing.stderr).toBe("err\n");
    },
    30_000,
  );

  test.skipIf(dockerBin === null || !pythonReady)(
    "the inner timeout ends a hung command at the budget with exit 124",
    async () => {
      cli = new DockerCli();
      const container = tracked(
        await cli.createContainer("tokencamp-int-timeout", "python:3.12-slim", {
          keepalive: PYTHON_KEEPALIVE,
        }),
      );
      const started = Date.now();
      const result = await cli.exec(container.name, ["bash", "-c", "sleep 30"], {
        timeoutMs: 2_000,
      });
      const elapsed = Date.now() - started;
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(124);
      expect(elapsed).toBeGreaterThanOrEqual(2_000);
      expect(elapsed).toBeLessThan(15_000);
    },
    30_000,
  );

  test.skipIf(dockerBin === null || !pythonReady)(
    "destroy removes the ephemeral container",
    async () => {
      cli = new DockerCli();
      const container = tracked(
        await cli.createContainer("tokencamp-int-destroy", "python:3.12-slim", {
          keepalive: PYTHON_KEEPALIVE,
        }),
      );
      await cli.destroy(container.name);
      const ps = Bun.spawnSync([
        dockerBin!,
        "ps",
        "-a",
        "--filter",
        `name=${container.name}`,
        "--format",
        "{{.Names}}",
      ]);
      expect(ps.stdout.toString().trim()).toBe("");
    },
    30_000,
  );
});

describe("SWE-bench verification pipeline (integration, alpine/git)", () => {
  /** Set up a real git repo inside a container and return its base commit. */
  async function setupRepo(git: DockerCli, container: { name: string }): Promise<string> {
    const exec = (command: string, stdin?: string) =>
      git.exec(container.name, ["sh", "-c", command], { timeoutMs: 30_000, stdin: stdin ?? null });
    await exec(
      [
        "git config --global user.email harness@example.com",
        "git config --global user.name harness",
        "mkdir -p /testbed/tests",
        "echo 'old' > /testbed/tests/test_helper.py",
        "printf '#!/bin/sh\\ntest -f /testbed/base.py\\n' > /testbed/tests/runtests.py",
        "printf 'base = True\\n' > /testbed/base.py",
        "chmod +x /testbed/tests/runtests.py",
        "cd /testbed && git init -q && git add -A && git commit -qm base",
      ].join(" && "),
    );
    const sha = await exec("cd /testbed && git rev-parse HEAD");
    return sha.stdout.trim();
  }

  test.skipIf(!alpineGitReady)(
    "a passing model patch verifies FAIL_TO_PASS and PASS_TO_PASS individually",
    async () => {
      const git = new DockerCli();
      const container = tracked(
        await git.createContainer("tokencamp-int-verify", "alpine/git", GIT_KEEPALIVE),
      );
      const baseCommit = await setupRepo(git, container);
      // The pre-setup container plays the SWE-bench eval image: ADR-0007 says
      // the image IS the repo snapshot, so verification's fresh container
      // already contains the repo at base_commit.
      const host: VerifyHost = {
        createContainer: async () => ({ name: container.name }),
        destroy: async () => {}, // kept for the suite's afterAll cleanup
        exec: (name, argv, options) => git.exec(name, argv, options),
      };
      const modelPatch =
        "diff --git a/feature.py b/feature.py\nnew file mode 100644\n--- /dev/null\n+++ b/feature.py\n@@ -0,0 +1 @@\n+ok = True\n";
      const outcome = await runSwebenchVerification(
        host,
        "alpine/git",
        gitInstance(
          baseCommit,
          ["test_feature (tests.test_x.FeatureTests)"],
          ["test_base (tests.test_x.BaseTests)"],
        ),
        modelPatch,
        { perTestTimeoutMs: 30_000, suiteTimeoutMs: 120_000 },
        { envActivation: "" },
      );
      expect(outcome.patchApplied).toBe(true);
      expect(outcome.results.failToPass).toEqual({
        "test_feature (tests.test_x.FeatureTests)": "PASSED",
      });
      expect(outcome.results.passToPass).toEqual({
        "test_base (tests.test_x.BaseTests)": "PASSED",
      });
    },
    60_000,
  );

  test.skipIf(!alpineGitReady)(
    "the loop's outcome extraction returns the working-tree diff vs base_commit",
    async () => {
      const git = new DockerCli();
      const container = tracked(
        await git.createContainer("tokencamp-int-outcome", "alpine/git", GIT_KEEPALIVE),
      );
      const baseCommit = await setupRepo(git, container);
      const sandbox = {
        exec: async (command: string, options?: { timeoutMs: number }) =>
          git.exec(container.name, ["sh", "-c", command], {
            timeoutMs: options?.timeoutMs ?? 60_000,
          }),
      };
      const before = await extractOutcomePatch(sandbox, baseCommit);
      expect(before).toBeNull(); // untouched tree → no diff, not an empty patch
      await git.exec(container.name, ["sh", "-c", "echo 'extra = 1' > /testbed/untracked.py"], {
        timeoutMs: 10_000,
      });
      const patch = await extractOutcomePatch(sandbox, baseCommit);
      expect(patch).toContain("diff --git a/untracked.py b/untracked.py");
      expect(patch).toContain("+extra = 1");
    },
    60_000,
  );

  test.skipIf(!alpineGitReady)(
    "a patch that cannot apply errors every listed test without running any",
    async () => {
      const git = new DockerCli();
      const container = tracked(
        await git.createContainer("tokencamp-int-broken", "alpine/git", GIT_KEEPALIVE),
      );
      const baseCommit = await setupRepo(git, container);
      const host: VerifyHost = {
        createContainer: async () => ({ name: container.name }),
        destroy: async () => {},
        exec: (name, argv, options) => git.exec(name, argv, options),
      };
      const outcome = await runSwebenchVerification(
        host,
        "alpine/git",
        gitInstance(baseCommit, ["test_feature (tests.test_x.FeatureTests)"], []),
        "this is not a valid patch",
        { perTestTimeoutMs: 30_000, suiteTimeoutMs: 120_000 },
        { envActivation: "" },
      );
      expect(outcome.patchApplied).toBe(false);
      expect(outcome.applyError).not.toBeNull();
      expect(outcome.results.failToPass).toEqual({
        "test_feature (tests.test_x.FeatureTests)": "ERROR",
      });
    },
    60_000,
  );
});
