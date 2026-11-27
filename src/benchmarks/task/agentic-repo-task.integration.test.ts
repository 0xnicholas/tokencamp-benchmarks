/**
 * The agentic benchmark end to end (ticket #19) — real Docker, auto-skipped
 * when docker or the pre-pulled `alpine/git` image is absent, so `bun test`
 * stays hermetic (the #16/#18 gate). A scripted fake resolver drives the fixed
 * loop against a real container whose keepalive bakes a deterministic git repo
 * into /testbed — the fixture stands in for the eval image exactly the way
 * ADR-0007 means it ("the image IS the repo snapshot"): pinned author/committer
 * dates give every container the same base_commit, so the loop's diff-extraction
 * base exists in the verification container too.
 *
 * `envActivation: ""` — alpine has no conda (see #18's integration notes).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { AttemptLedger } from "../../core/attempts";
import { DockerCli } from "../../core/sandbox/docker";
import { createAgenticRepoTaskBenchmark, type AgenticSandboxHost } from "./agentic-repo-task";
import type { AgenticInstance } from "../../core/datasets";
import type {
  AttemptRawCall,
  AttemptRecord,
  AttemptScope,
  ChatMessage,
  GenerateCall,
  GenerateResult,
  InstanceContext,
  ToolCallRequest,
  Usage,
} from "../../core/types";

const dockerBin = Bun.which("docker");
const imagePresent = (ref: string): boolean =>
  dockerBin !== null &&
  Bun.spawnSync([dockerBin, "images", "-q", ref]).stdout.toString().trim() !== "";
const alpineGitReady = imagePresent("alpine/git");

const BASE_DATE = "2026-01-01T00:00:00+0000";

/** Deterministic repo setup: identical tree + dates ⇒ identical base_commit everywhere.
 *  The bash shim stands in for eval images' real bash — alpine ships only busybox sh,
 *  and `run_command` runs the model's bash verbatim (ADR-0007). */
const REPO_KEEPALIVE = {
  entrypoint: "sh",
  keepalive: [
    "-c",
    [
      "mkdir -p /testbed/tests /usr/local/bin",
      "printf '#!/bin/sh\\nexec sh \"$@\"\\n' > /usr/local/bin/bash",
      "chmod +x /usr/local/bin/bash",
      "cd /testbed",
      "git init -q",
      "git config user.email harness@example.com",
      "git config user.name harness",
      "echo 'old' > tests/test_helper.py",
      "printf '#!/bin/sh\\ntest -f /testbed/base.py\\n' > tests/runtests.py",
      "printf 'base = True\\n' > base.py",
      "chmod +x tests/runtests.py",
      `GIT_AUTHOR_DATE='${BASE_DATE}' GIT_COMMITTER_DATE='${BASE_DATE}' git add -A`,
      `GIT_AUTHOR_DATE='${BASE_DATE}' GIT_COMMITTER_DATE='${BASE_DATE}' git commit -qm base`,
      "sleep 3600",
    ].join(" && "),
  ],
} as const;

const containers: string[] = [];

afterAll(async () => {
  for (const name of containers.splice(0)) {
    Bun.spawnSync([dockerBin!, "kill", name], { stdout: "ignore", stderr: "ignore" });
  }
});

const tracked = (c: { name: string }) => {
  containers.push(c.name);
  return c;
};

/** Real DockerCli, but every container it creates bakes in the repo snapshot. */
function repoHost(): AgenticSandboxHost & { inner: DockerCli } {
  const inner = new DockerCli();
  return {
    inner,
    imageRef: (image) => image.tags.x86_64!,
    prepareImage: (ref) => inner.prepareImage(ref),
    createContainer: async (name, ref) =>
      tracked(await inner.createContainer(name, ref, REPO_KEEPALIVE)),
    destroy: (name) => inner.destroy(name),
    exec: (containerName, argv, options) => inner.exec(containerName, argv, options),
  };
}

const ZERO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  reasoningTokens: 0,
};

interface ScriptedTurn {
  content?: string;
  toolCalls?: readonly ToolCallRequest[];
}

class ScriptedResolver {
  readonly messagesSeen: ChatMessage[][] = [];
  readonly #ledger: AttemptLedger;
  readonly #turns: readonly ScriptedTurn[];
  readonly #openScopes = new Map<
    string,
    AttemptScope & { recordCall: (rawCall: AttemptRawCall) => void }
  >();

  constructor(ledger: AttemptLedger, turns: readonly ScriptedTurn[]) {
    this.#ledger = ledger;
    this.#turns = turns;
  }

  providerFor(): string {
    return "scripted";
  }

  beginAttempt(key: {
    runId: string;
    benchmarkId: string;
    model: string;
    instanceId: string;
    epoch: number;
  }): AttemptScope {
    const scope = this.#ledger.beginAttempt(key);
    this.#openScopes.set(`${key.instanceId}\u0000${key.epoch}`, scope);
    return scope;
  }

  async generate(call: GenerateCall): Promise<GenerateResult> {
    this.messagesSeen.push([...call.messages]);
    const index = this.messagesSeen.length - 1;
    const turn = this.#turns[index];
    if (turn === undefined) throw new Error("scripted turns exhausted");
    this.#openScopes.get(`${call.instanceId}\u0000${call.epoch}`)?.recordCall({
      traceId: `trace-${index}`,
      status: "ok",
      generationId: `gen-${index}`,
      usage: ZERO_USAGE,
      latencyMs: 1,
      cfRay: null,
      xRequestId: null,
      settledGeneration: null,
      error: null,
    });
    return {
      content: turn.content ?? "",
      usage: ZERO_USAGE,
      finishReason: (turn.toolCalls?.length ?? 0) > 0 ? "tool_calls" : "stop",
      latencyMs: 1,
      providerResponseId: `gen-${index}`,
      traceId: `trace-${index}`,
      taskId: null,
      costAttribution: null,
      toolCalls: turn.toolCalls ?? [],
    };
  }
}

const fixtureInstance = (baseCommit: string): AgenticInstance => ({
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
    problem_statement: "make base.py carry the fix",
  },
  expected_outcome: {
    test_patch:
      "diff --git a/tests/test_helper.py b/tests/test_helper.py\nindex 83db48f..bfec9a6 100644\n--- a/tests/test_helper.py\n+++ b/tests/test_helper.py\n@@ -1 +1 @@\n-old\n+new\n",
    fail_to_pass: ["test_feature (tests.test_x.FeatureTests)"],
    pass_to_pass: ["test_base (tests.test_x.BaseTests)"],
  },
  verifier: { name: "swebench_test_suite", params: {} },
  difficulty: null,
  contamination: { disclosed: true, notes: "" },
});

describe("agentic benchmark end to end (integration, alpine/git)", () => {
  test.skipIf(dockerBin === null || !alpineGitReady)(
    "loop executes real tools, extracts the real diff, verification applies and grades it",
    async () => {
      const host = repoHost();
      const benchmark = createAgenticRepoTaskBenchmark({ host, envActivation: "" });

      // Probe container: its deterministic base sha pins the fixture's base_commit.
      const probe = tracked(
        await host.inner.createContainer("tokencamp-agent-e2e-probe", "alpine/git", REPO_KEEPALIVE),
      );
      const sha = await host.inner.exec(
        probe.name,
        ["sh", "-c", "cd /testbed && git rev-parse HEAD"],
        {
          timeoutMs: 15_000,
        },
      );
      await host.destroy(probe.name);
      const baseCommit = sha.stdout.trim();
      expect(baseCommit).toMatch(/^[0-9a-f]{40}$/);

      const instance = fixtureInstance(baseCommit);
      const rows: AttemptRecord[] = [];
      const ledger = new AttemptLedger({ onAttempt: (record) => rows.push(record) });
      const resolver = new ScriptedResolver(ledger, [
        {
          toolCalls: [
            {
              id: "call-1",
              name: "write_file",
              arguments: '{"path": "base.py", "content": "base = True\\nfixed = 1\\n"}',
            },
          ],
        },
        { content: "done", toolCalls: [] },
      ]);
      const ctx: InstanceContext = {
        runId: "run-e2e",
        epoch: 1,
        model: "scripted/model",
        temperature: 0,
        resolver: resolver as never,
        signal: new AbortController().signal,
      };

      const outcome = await benchmark.runInstance(instance, ctx);

      // The outcome is the real working-tree diff vs base_commit.
      expect(outcome.status).toBe("ok");
      expect(outcome.content).toContain("diff --git a/base.py b/base.py");
      expect(outcome.content).toContain("+fixed = 1");

      // The tool call really executed in the container: billed wall-clock > 0.
      expect(rows).toHaveLength(1);
      expect(rows[0]!.toolCalls).toHaveLength(1);
      expect(rows[0]!.toolCalls[0]!.toolName).toBe("write_file");
      expect(rows[0]!.toolCalls[0]!.exitCode).toBe(0);
      expect(rows[0]!.toolCalls[0]!.wallClockMs).toBeGreaterThan(0);
      expect(rows[0]!.stopReason).toBe("model-stopped");
      expect(rows[0]!.sandboxSpec).toBe("docker:4cpu:16gb");

      // Verification: fresh container, patch applies, per-test commands run.
      const verification = (await benchmark.verifyOutcome?.(instance, outcome)) ?? null;
      expect(verification).not.toBeNull();
      expect(verification!.gate).toBe(true);
      expect(verification!.score).toBe(1);
    },
    120_000,
  );

  test.skipIf(dockerBin === null || !alpineGitReady)(
    "run_command really runs in the testbed env (exit codes and output come back)",
    async () => {
      const host = repoHost();
      const benchmark = createAgenticRepoTaskBenchmark({ host, envActivation: "" });

      const probe = tracked(
        await host.inner.createContainer("tokencamp-agent-e2e-cmd", "alpine/git", REPO_KEEPALIVE),
      );
      const sha = await host.inner.exec(
        probe.name,
        ["sh", "-c", "cd /testbed && git rev-parse HEAD"],
        {
          timeoutMs: 15_000,
        },
      );
      await host.destroy(probe.name);

      const instance = fixtureInstance(sha.stdout.trim());
      const ledger = new AttemptLedger();
      const resolver = new ScriptedResolver(ledger, [
        {
          toolCalls: [
            { id: "call-1", name: "run_command", arguments: '{"command": "echo ran-in-testbed"}' },
            { id: "call-2", name: "run_command", arguments: '{"command": "exit 7"}' },
          ],
        },
        { content: "done", toolCalls: [] },
      ]);
      const ctx: InstanceContext = {
        runId: "run-e2e",
        epoch: 1,
        model: "scripted/model",
        temperature: 0,
        resolver: resolver as never,
        signal: new AbortController().signal,
      };

      const outcome = await benchmark.runInstance(instance, ctx);
      expect(outcome.status).toBe("ok");

      // The model saw the command's output, then the failure code surfaced.
      const toolResults = resolver.messagesSeen[1]!.filter((m) => m.role === "tool");
      expect(toolResults[0]!.content).toContain("ran-in-testbed");
      expect(toolResults[1]!.content).toContain("exited with code 7");

      // Extracted patch is null — the commands changed nothing in the tree.
      expect(outcome.content).toBeNull();
    },
    120_000,
  );
});
