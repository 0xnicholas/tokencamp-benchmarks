import { describe, expect, test } from "bun:test";
import path from "node:path";

/* The CLI is a process, so its argument contract is tested as a process: every
   case below is refused before registration spends or writes anything. */

const CLI = path.join(import.meta.dir, "cli.ts");

function runCli(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["bun", CLI, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe("bench CLI: run identity", () => {
  test("--run-id accepts a CI-shaped id (parsed, then refused on the unknown benchmark)", () => {
    const result = runCli([
      "--run-id",
      "20261129-19543728112-gpqa-diamond-deepseek-deepseek-v4-pro",
      "--benchmark",
      "not-a-benchmark",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("unknown benchmark");
    expect(result.stderr).not.toContain("unknown flag");
  });

  test("--run-id that could escape the artifact directory is refused before anything runs", () => {
    const result = runCli(["--run-id", "../../escape", "--benchmark", "gpqa_diamond"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("not a legal run id");
  });

  test("--run-id and --resume-id are one identity: both is a usage error", () => {
    const result = runCli(["--run-id", "a-run", "--resume-id", "b-run"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--run-id and --resume-id");
  });

  test("--resume-id is the same run-id seam: an escaping id is refused before anything runs", () => {
    const result = runCli(["--resume-id", "../escape", "--artifact-dir", "artifacts"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("not a legal run id");
  });

  test("--resume-id accepts a legal id (parsed, then refused on the unknown benchmark)", () => {
    const result = runCli([
      "--resume-id",
      "20261129-19543728112-gpqa",
      "--artifact-dir",
      "artifacts",
      "--benchmark",
      "not-a-benchmark",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("unknown benchmark");
    expect(result.stderr).not.toContain("not a legal run id");
  });
});
