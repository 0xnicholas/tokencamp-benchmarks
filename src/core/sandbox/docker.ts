/**
 * The Docker CLI wrapper (ADR-0007 "Sandbox"): every agentic phase runs on
 * ephemeral `docker` CLI subprocesses — no SDK, podman-compatible surface.
 * Containers are `--rm`, `--cpus`/`--memory` limited, non-privileged, and
 * never mount host volumes: the harness talks to the sandbox only through
 * exec and stdin/stdout.
 */

import type { AgenticImageRef } from "../datasets";

/** The one pinned machine spec in v1 (ADR-0007, prices.json sandbox_rates). */
export const SANDBOX_SPEC_V1 = "docker:4cpu:16gb";

/** Registry-prefix env var: prepended to image refs for Docker Hub mirrors. */
export const REGISTRY_PREFIX_ENV = "SWEBENCH_IMAGE_PREFIX";

/**
 * The eval image's `testbed` conda env, activated the way official
 * `eval.sh` does it (SWE-bench harness 2.1.8 `test_spec.make_eval_script_list`):
 * `source /opt/miniconda3/bin/activate && conda activate testbed`.
 *
 * The images put **base** conda on PATH (`ENV PATH=/opt/miniconda3/bin:$PATH`,
 * `dockerfiles.py`) and only activate `testbed` from `/root/.bashrc` — a file no
 * `docker exec sh -c` or `bash -c` ever reads. Without this prefix `pytest` is
 * absent (exit 127) and `./tests/runtests.py` / `bin/test` run under base python
 * (import errors): every listed test fails, silently, for every attempt.
 *
 * Sourced via `.` (POSIX) rather than `source` (bash-only) so the prefix works
 * under the `sh -c` the verification phase uses. Fixtures without conda opt out
 * with an empty prefix.
 */
export const SWEBENCH_ENV_ACTIVATION =
  ". /opt/miniconda3/etc/profile.d/conda.sh && conda activate testbed && ";

/** Grace period the in-container `timeout -k` gets before the SIGKILL. */
const KILL_AFTER_SECONDS = 10;

/** The result of one exec: everything the metering block and verifiers consume. */
export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** True when the per-command budget was exceeded (timeout exit 124 or client kill). */
  readonly timedOut: boolean;
  readonly wallClockMs: number;
}

export interface SandboxContainer {
  readonly name: string;
}

export interface DockerCliOptions {
  /** Overridable for tests (fake binary) and nonstandard installs. */
  readonly dockerBin?: string;
  /** Registry prefixes for Docker Hub mirrors; last one wins (ADR-0007). */
  readonly registryPrefixes?: readonly string[];
  /** Pinned machine spec; defaults to the v1 spec. Unparseable specs refuse. */
  readonly sandboxSpec?: string;
  readonly pullTimeoutMs?: number;
  /** In-container SIGKILL grace after the timeout fires (default 10s). */
  readonly killAfterSeconds?: number;
  /** Extra margin before the outer client kill fires (default 5s). */
  readonly execKillMarginMs?: number;
}

/** One per-arch image reference plus the resolved registry prefix. */
export interface ResolvedImageRef {
  readonly ref: string;
  readonly arch: "x86_64" | "arm64";
}
export function imageRefFor(image: AgenticImageRef, registryPrefixes: readonly string[]): string {
  return resolveImageRef(image, registryPrefixes).ref;
}

export function resolveImageRef(
  image: AgenticImageRef,
  registryPrefixes: readonly string[],
): ResolvedImageRef {
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const tag = image.tags[arch];
  const digest = image.digests[arch];
  const prefix = registryPrefixes.at(-1) ?? "";
  if (image.digest_status === "pinned" && digest === null) {
    throw new Error(
      `instance image is digest_status "pinned" but the ${arch} digest is null — the dataset freeze and the digest state disagree`,
    );
  }
  // digest_status is the authority: a stray digest under "unpinned" (half-pinned
  // dataset mid-refreeze) is ignored, not trusted.
  const ref =
    image.digest_status === "pinned" && digest !== null
      ? `${prefix}${tag}@${digest}`
      : `${prefix}${tag}`;
  return { ref, arch };
}

/**
 * `docker:<n>cpu:<m>gb` → the container resource flags. Anything else
 * refuses: a spec string that does not parse would bill tool cost at a rate
 * that does not match the container's actual limits (ADR-0006).
 */
export function parseSandboxSpec(spec: string): { cpus: number; memoryGb: number } {
  const match = /^docker:(\d+)cpu:(\d+)gb$/.exec(spec);
  if (match === null) {
    throw new Error(
      `sandbox spec "${spec}" does not parse as docker:<n>cpu:<m>gb — refusing to run a container whose billed spec is unknowable`,
    );
  }
  return { cpus: Number(match[1]), memoryGb: Number(match[2]) };
}

/** One execed command's budget: the in-container `timeout` and the outer client kill. */
export interface ExecOptions {
  /** Per-command wall-clock budget (ms) — becomes the inner `timeout` duration. */
  readonly timeoutMs: number;
  /** Piped into the command's stdin, then closed. */
  readonly stdin?: string | null;
}

/**
 * The container boundary: ephemeral `docker` CLI subprocesses. Startup, pulls,
 * and everything this class does is harness overhead — nothing here produces
 * a metering record (ADR-0007).
 */
export class DockerCli {
  readonly #dockerBin: string;
  readonly #registryPrefixes: readonly string[];
  readonly #sandboxSpec: string;
  readonly #pullTimeoutMs: number;
  readonly #killAfterSeconds: number;
  readonly #execKillMarginMs: number;

  constructor(options: DockerCliOptions = {}) {
    this.#dockerBin = options.dockerBin ?? "docker";
    this.#registryPrefixes = options.registryPrefixes ?? [process.env[REGISTRY_PREFIX_ENV] ?? ""];
    this.#sandboxSpec = options.sandboxSpec ?? SANDBOX_SPEC_V1;
    this.#pullTimeoutMs = options.pullTimeoutMs ?? 600_000;
    this.#killAfterSeconds = options.killAfterSeconds ?? KILL_AFTER_SECONDS;
    this.#execKillMarginMs = options.execKillMarginMs ?? 5_000;
  }

  /** Per-arch image reference with digest and registry prefix applied. */
  imageRef(image: AgenticImageRef): string {
    return resolveImageRef(image, this.#registryPrefixes).ref;
  }

  /**
   * Make the instance image local before any timed phase runs: a cold
   * `docker exec` budget would otherwise pay for the pull (the #16 wrap-up
   * lesson, now applied at the source). A pull that fails or times out
   * refuses loudly — infrastructure failure, never a score-0 verdict.
   */
  async prepareImage(ref: string): Promise<void> {
    const inspect = Bun.spawn([this.#dockerBin, "image", "inspect", ref], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if ((await inspect.exited) === 0) return;

    const pull = Bun.spawn([this.#dockerBin, "pull", ref], {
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
        `docker pull ${ref} exceeded ${this.#pullTimeoutMs}ms — pre-pull the instance image and retry`,
      );
    }
    if (exitCode !== 0) {
      throw new Error(
        `docker pull ${ref} failed (exit ${exitCode}): ${tailBytes(await stderrText)}`,
      );
    }
  }

  /**
   * Start the long-lived container a phase runs inside: ephemeral (`--rm`,
   * killed → removed), network-off, resource-limited per the pinned spec,
   * non-privileged by construction (no `--privileged`, no mounts). Kept
   * alive with `sleep infinity` so the loop's execs have a target.
   */
  async createContainer(
    name: string,
    ref: string,
    options: { entrypoint?: string; keepalive?: readonly string[] } = {},
  ): Promise<SandboxContainer> {
    const { cpus, memoryGb } = parseSandboxSpec(this.#sandboxSpec);
    const args = [
      this.#dockerBin,
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "--network",
      "none",
      "--cpus",
      String(cpus),
      "--memory",
      `${memoryGb}g`,
    ];
    if (options.entrypoint !== undefined) {
      args.push("--entrypoint", options.entrypoint);
    }
    args.push(ref, ...(options.keepalive ?? ["sleep", "infinity"]));
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text().catch(() => "");
      throw new Error(`docker run ${name} failed (exit ${exitCode}): ${tailBytes(stderr)}`);
    }
    return { name };
  }

  /**
   * Execute one command inside a running container: argv goes through the
   * in-container GNU `timeout` (new process group → the whole tree dies),
   * with an outer client kill as hang protection — the returned result never
   * waits for pipes held open by killed descendants (the #16 wrap-up lesson).
   */
  async exec(
    containerName: string,
    argv: readonly string[],
    options: ExecOptions,
  ): Promise<ExecResult> {
    const timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
    const inner = [
      "timeout",
      "-k",
      String(this.#killAfterSeconds),
      String(timeoutSeconds),
      ...argv,
    ];
    const proc = Bun.spawn(
      [this.#dockerBin, "exec", "-i", "-w", "/testbed", containerName, ...inner],
      { stdin: options.stdin != null ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe" },
    );
    // Pump both pipes incrementally: whatever drains before a kill is already
    // in hand, so a killed client's open pipes can never hold the result back
    // (the #16 wrap-up hang, structurally avoided).
    const decoder = new TextDecoder();
    const pump = async (
      stream: ReadableStream<Uint8Array> | null,
      into: string[],
    ): Promise<void> => {
      if (stream === null) return;
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          into.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        // stream died with the process — the accumulated chunks are the answer
      }
    };
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const stdoutPump = pump(proc.stdout, stdoutChunks);
    const stderrPump = pump(proc.stderr, stderrChunks);

    const startedAt = performance.now();
    const stdinPipe = proc.stdin;
    if (options.stdin != null && stdinPipe !== null && stdinPipe !== undefined) {
      // Must not await: a command that never reads stdin would deadlock the write.
      stdinPipe.write(options.stdin);
      stdinPipe.end();
    }

    // The inner timeout (plus its kill grace) should end the command first;
    // this outer kill only protects against a hung `docker exec` client.
    const killAfterMs =
      timeoutSeconds * 1000 + this.#killAfterSeconds * 1000 + this.#execKillMarginMs;
    let clientKilled = false;
    const timer = setTimeout(() => {
      clientKilled = true;
      proc.kill("SIGKILL");
    }, killAfterMs);

    let exitCode: number;
    try {
      exitCode = await proc.exited;
    } finally {
      clearTimeout(timer);
    }
    const wallClockMs = Math.round(performance.now() - startedAt);

    if (clientKilled) {
      proc.stdout?.cancel().catch(() => {});
      proc.stderr?.cancel().catch(() => {});
    }
    // AllSettled: pumps end when the pipes close, or promptly once cancelled.
    await Promise.race([
      Promise.allSettled([stdoutPump, stderrPump]),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);

    const timedOut = clientKilled || exitCode === 124;
    return {
      exitCode: clientKilled ? 124 : exitCode,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      timedOut,
      wallClockMs,
    };
  }

  /**
   * Kill an ephemeral container — `--rm` removes it as the kill lands. Destroy
   * is idempotent: a container that already died (OOM kill, a reaped
   * keepalive, the model's own `kill 1`) is already in the promised state, so
   * "No such container"/"is not running" is success. Only a kill that failed
   * for another reason is infrastructure failure.
   */
  async destroy(containerName: string): Promise<void> {
    const proc = Bun.spawn([this.#dockerBin, "kill", containerName], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text().catch(() => "");
      if (containerAlreadyGone(stderr)) return;
      throw new Error(
        `docker kill ${containerName} failed (exit ${exitCode}): ${tailBytes(stderr)}`,
      );
    }
  }
}

/**
 * Docker's two ways of saying the container is already gone: the daemon no
 * longer knows it (`--rm` reaped it) or its main process exited before the
 * kill arrived. Both are the state destroy promises.
 */
function containerAlreadyGone(stderr: string): boolean {
  return /no such container|is not running/i.test(stderr);
}

/**
 * The 8KB output tail (ADR-0007): the last `limit` bytes, cut at the nearest
 * UTF-8 code-point boundary so re-decoding never inflates the tail (and never
 * throws). The result is always ≤ limit bytes.
 */
export function tailBytes(value: string | null, limit = 8192): string | null {
  if (value === null) return null;
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= limit) return value;
  let start = bytes.length - limit;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}
