import type { CodeTestResult, CodeTestRunner, CodeTestRun } from "./mbpp-unit-tests";

/**
 * The in-image driver: setup, submission, and one test embedded as base64
 * (no escaping hazards), asserting inside the submission's namespace. A test
 * that throws AssertionError is a *failed test*; any other error is an
 * error. Both count as failed tests upstream.
 */
export function buildDriverScript(setup: string, submission: string, test: string): string {
  const embed = (code: string) => Buffer.from(code, "utf8").toString("base64");
  return `import base64, json, sys
ns = {}
try:
    exec(base64.b64decode("${embed(setup)}").decode(), ns)
except BaseException as e:
    print(json.dumps({"outcome": "error", "phase": "setup", "message": repr(e)}))
    sys.exit(0)
try:
    exec(base64.b64decode("${embed(submission)}").decode(), ns)
except BaseException as e:
    print(json.dumps({"outcome": "error", "phase": "load", "message": repr(e)}))
    sys.exit(0)
try:
    exec(base64.b64decode("${embed(test)}").decode(), ns)
except AssertionError as e:
    print(json.dumps({"outcome": "failed", "message": str(e) or "assertion failed"}))
    sys.exit(0)
except BaseException as e:
    print(json.dumps({"outcome": "error", "message": repr(e)}))
    sys.exit(0)
print(json.dumps({"outcome": "passed"}))
`;
}

/**
 * The default `CodeTestRunner`: one ephemeral `docker run` subprocess per test
 * (ADR-0005's pinned sandbox — python:3.12-slim, `--network=none`), the driver
 * script fed on stdin so no host mounts exist. A killed run is a timeout,
 * never a silent error.
 */
export class DockerCodeTestRunner implements CodeTestRunner {
  readonly #dockerBin: string;

  constructor(dockerBin = "docker") {
    this.#dockerBin = dockerBin;
  }

  async runTest(run: CodeTestRun): Promise<CodeTestResult> {
    // The container is named so a timeout can `docker kill` it — killing the
    // client alone hangs (docker tries a graceful container stop) and SIGKILL
    // on the client alone leaks the running container. With the name, kill
    // order is: docker kill (SIGKILL the container, --rm cleans up), then
    // SIGKILL the client.
    const containerName = `tokencamp-verify-${crypto.randomUUID()}`;
    const args = [this.#dockerBin, "run", "--rm", "--name", containerName, "-i"];
    if (run.networkOff) {
      args.push("--network=none");
    }
    args.push(run.image, "python", "-");

    const proc = Bun.spawn(args, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      Bun.spawnSync([this.#dockerBin, "kill", containerName]);
      proc.kill("SIGKILL");
    }, run.timeoutMs);

    try {
      proc.stdin.write(run.script);
      proc.stdin.end();
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      clearTimeout(timer);

      if (timedOut) {
        return { outcome: "timeout", message: `per-test timeout exceeded (${run.timeoutMs}ms)` };
      }
      if (exitCode !== 0) {
        return {
          outcome: "error",
          message: `driver exited ${exitCode}: ${tail(stderr || stdout)}`,
        };
      }
      const verdict = parseVerdict(stdout);
      if (verdict === null) {
        return { outcome: "error", message: `driver produced no verdict: ${tail(stdout)}` };
      }
      return verdict;
    } catch (error) {
      clearTimeout(timer);
      Bun.spawnSync([this.#dockerBin, "kill", containerName]);
      proc.kill("SIGKILL");
      return {
        outcome: "error",
        message: `code-test runner failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}

function parseVerdict(stdout: string): CodeTestResult | null {
  // The driver prints exactly one JSON line; stderr noise (warnings) may
  // precede it, so scan from the last non-blank line backwards.
  for (const line of stdout.split("\n").reverse()) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as { outcome?: string; message?: string };
      if (
        parsed.outcome === "passed" ||
        parsed.outcome === "failed" ||
        parsed.outcome === "error" ||
        parsed.outcome === "timeout"
      ) {
        return { outcome: parsed.outcome, message: parsed.message ?? null };
      }
      return { outcome: "error", message: `unknown driver verdict: ${tail(line)}` };
    } catch {
      return { outcome: "error", message: `driver output is not a verdict: ${tail(line)}` };
    }
  }
  return null;
}

function tail(text: string, max = 400): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(-max)}`;
}
