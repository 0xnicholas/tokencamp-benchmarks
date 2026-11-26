import { describe, expect, test } from "bun:test";
import { extractOutcomePatch, type PatchSandbox } from "./outcome";

function fakePatchSandbox(scripted: (command: string) => { stdout: string; exitCode: number }): {
  sandbox: PatchSandbox;
  commands: string[];
} {
  const commands: string[] = [];
  return {
    commands,
    sandbox: {
      async exec(command: string) {
        commands.push(command);
        return { ...scripted(command), stderr: "", timedOut: false, wallClockMs: 10 };
      },
    },
  };
}

describe("extractOutcomePatch", () => {
  test("stages everything and diffs the working tree against base_commit (untracked included)", async () => {
    const { sandbox, commands } = fakePatchSandbox(() => ({
      stdout: "diff --git a/x b/x\n",
      exitCode: 0,
    }));
    const patch = await extractOutcomePatch(sandbox, "abc123");
    expect(patch).toBe("diff --git a/x b/x\n");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("git add -A");
    expect(commands[0]).toContain("git diff --cached --binary abc123");
  });

  test("an empty working tree yields null — no diff, not an empty-string patch", async () => {
    const { sandbox } = fakePatchSandbox(() => ({ stdout: "", exitCode: 0 }));
    expect(await extractOutcomePatch(sandbox, "abc123")).toBeNull();
  });

  test("a git failure surfaces loudly — the epoch's outcome cannot be silently lost", async () => {
    const { sandbox } = fakePatchSandbox(() => ({ stdout: "", exitCode: 128 }));
    await expect(extractOutcomePatch(sandbox, "abc123")).rejects.toThrow(/git diff/);
  });
});
