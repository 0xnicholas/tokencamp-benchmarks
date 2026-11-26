/**
 * The loop's outcome artifact (ADR-0007): the working-tree diff of /testbed
 * vs base_commit, including untracked files. One normalized patch — the same
 * shape a single-shot model emits — feeds exactly one verifier.
 */

import type { ExecOptions, ExecResult } from "./docker";

/** What patch extraction needs: exec with a single shell command (cwd /testbed). */
export interface PatchSandbox {
  readonly exec: (command: string, options?: ExecOptions) => Promise<ExecResult>;
}

/**
 * Extract the model's outcome as one patch. `git add -A` stages modifications
 * and untracked files alike (deletions included), then `git diff --cached
 * --binary <base>` renders the full working-tree delta against base_commit —
 * --binary so renamed/binary changes survive re-application. The container is
 * ephemeral, so leaving the index staged costs nothing.
 *
 * Returns null when the tree is unchanged — an outcomeless epoch, verified as
 *-is (every FAIL_TO_PASS test fails), never an empty-string patch.
 */
export async function extractOutcomePatch(
  sandbox: PatchSandbox,
  baseCommit: string,
): Promise<string | null> {
  const result = await sandbox.exec(
    `cd /testbed && git config --global --add safe.directory /testbed && git add -A && git diff --cached --binary ${baseCommit}`,
    { timeoutMs: 120_000 },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `outcome patch extraction failed (git diff exited ${result.exitCode}): ${(result.stderr || result.stdout).slice(0, 2000)}`,
    );
  }
  const patch = result.stdout.trim() === "" ? null : result.stdout;
  return patch;
}
