import type { CodeTestResult, CodeTestRunner, CodeTestRun } from "./mbpp-unit-tests";

/**
 * The in-image driver: submission, setup, and one test embedded as base64
 * (no escaping hazards), asserting inside the submission's namespace. A test
 * that throws AssertionError is a *failed test*; any other error is an
 * error. Both count as failed tests upstream.
 *
 * The order is the dataset's: `test_setup_code` is fixture code the *hidden
 * tests* depend on (MBPP's own field description — "necessary code to execute
 * tests"), so it runs after the submission and before the test, and may name
 * what the submission defines. mbpp-test-367 builds its trees from a `Node`
 * the solution must class-define; with the setup run first, every solution —
 * the upstream reference included — died on a setup NameError and scored 0/3
 * (the #23 wrap-up). Invisible on the other 499 instances, whose setup is
 * empty.
 */
export function buildDriverScript(setup: string, submission: string, test: string): string {
  const embed = (code: string) => Buffer.from(code, "utf8").toString("base64");
  return `import base64, json, sys
ns = {}
try:
    exec(base64.b64decode("${embed(submission)}").decode(), ns)
except BaseException as e:
    print(json.dumps({"outcome": "error", "phase": "load", "message": repr(e)}))
    sys.exit(0)
try:
    exec(base64.b64decode("${embed(setup)}").decode(), ns)
except BaseException as e:
    print(json.dumps({"outcome": "error", "phase": "setup", "message": repr(e)}))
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
  readonly #pullTimeoutMs: number;

  constructor(dockerBin = "docker", pullTimeoutMs = 600_000) {
    this.#dockerBin = dockerBin;
    this.#pullTimeoutMs = pullTimeoutMs;
  }

  /**
   * Make the pinned image local, once, outside any timed budget. A cold
   * `docker run` would otherwise spend the per-test timeout pulling;
   * `runTest` passes `--pull=never` so that can never masquerade as a test
   * failure. A pull that fails or times out refuses loudly: an unusable image
   * is an infrastructure failure, not a score-0 verdict for every attempt.
   */
  async prepare(image: string): Promise<void> {
    const inspect = Bun.spawn([this.#dockerBin, "image", "inspect", image], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if ((await inspect.exited) === 0) return;

    const pull = Bun.spawn([this.#dockerBin, "pull", image], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderrText = new Response(pull.stderr).text().catch(() => "");
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      pull.kill("SIGKILL");
    }, this.#pullTimeoutMs);
    const exitCode = await pull.exited;
    clearTimeout(timer);
    if (timedOut) {
      throw new Error(
        `docker pull ${image} exceeded ${this.#pullTimeoutMs}ms — pre-pull the pinned verifier image (ADR-0005) and retry`,
      );
    }
    if (exitCode !== 0) {
      throw new Error(`docker pull ${image} failed (exit ${exitCode}): ${tail(await stderrText)}`);
    }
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
    // The image is prepared up front — see `prepare`. Pulling here would eat
    // the per-test budget and hide a missing image behind test failures.
    args.push("--pull=never", run.image, "python", "-");

    const proc = Bun.spawn(args, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    // Drain both pipes from the start: reading only after exit can block on a
    // pipe still held open by a killed client's descendants.
    const stdoutText = new Response(proc.stdout).text().catch(() => "");
    const stderrText = new Response(proc.stderr).text().catch(() => "");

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
      clearTimeout(timer);
      if (timedOut) {
        // Do not await the stream reads: a killed `docker run` can leave its
        // pipes open for the rest of an in-flight image pull (observed: a 2s
        // budget returning after 118s). The verdict is already decided.
        return { outcome: "timeout", message: `per-test timeout exceeded (${run.timeoutMs}ms)` };
      }
      const [stdout, stderr] = await Promise.all([stdoutText, stderrText]);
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
