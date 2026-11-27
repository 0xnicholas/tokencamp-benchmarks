import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerCli, SANDBOX_SPEC_V1 } from "./docker";

const IMAGE = "swebench/sweb.eval.x86_64.django__django-11039";

// Hermetic path — a fake `docker` binary exercises the process/pipe/timeout
// handling without Docker (same harness pattern as docker-code-runner.test.ts).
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

describe("DockerCli.exec", () => {
  test("runs through docker exec with the inner timeout wrapper and captures stdout + exit code", async () => {
    const fake = await fakeDocker(
      "exec-args",
      (log) => `echo "$*" >> "${log}"\necho "out-data"\necho "err-data" >&2\nexit 3`,
    );
    const cli = new DockerCli({ dockerBin: fake.bin });
    const result = await cli.exec("ctr-1", ["bash", "-c", "echo hi"], { timeoutMs: 5_000 });
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe("out-data\n");
    expect(result.stderr).toBe("err-data\n");
    expect(result.timedOut).toBe(false);
    expect(result.wallClockMs).toBeGreaterThanOrEqual(0);

    const calls = await callsOf(fake.log);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call).toContain("exec -i");
    expect(call).toContain("-w /testbed");
    expect(call).toContain("ctr-1");
    // inner timeout: 5s budget → "timeout -k 10 5" before the command argv
    expect(call).toContain("timeout -k 10 5 bash -c echo hi");
  });

  test("delivers stdin to the execed process (write_file's channel, no mounts)", async () => {
    const fake = await fakeDocker("exec-stdin", () => `cat\nexit 0`);
    const cli = new DockerCli({ dockerBin: fake.bin });
    const result = await cli.exec("ctr-2", ["bash", "-c", "cat > /testbed/f"], {
      stdin: "patch content\n",
      timeoutMs: 5_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("patch content\n");
  });

  test("a hung exec returns at the budget, not when the pipes finally close", async () => {
    // The #16 wrap-up hang, reproduced: the client is killed at the budget
    // while a descendant still holds stdout open. The result must not wait
    // for those pipes.
    const fake = await fakeDocker("exec-hang", () => `echo started\nsleep 30 &\nwait`);
    const cli = new DockerCli({
      dockerBin: fake.bin,
      killAfterSeconds: 0,
      execKillMarginMs: 200,
    });
    const started = Date.now();
    const result = await cli.exec("ctr-3", ["bash", "-c", "hang"], { timeoutMs: 300 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(8_000);
    expect(result.timedOut).toBe(true);
    // whatever drained before the kill is still returned for diagnosis
    expect(result.stdout).toContain("started");
  }, 15_000);
});

describe("DockerCli.createContainer / destroy", () => {
  test("creates an ephemeral, resource-limited, network-off container and returns its name", async () => {
    const fake = await fakeDocker("create-args", (log) => `echo "$*" >> "${log}"\necho ctr-id`);
    const cli = new DockerCli({ dockerBin: fake.bin, sandboxSpec: SANDBOX_SPEC_V1 });
    const container = await cli.createContainer("tokencamp-loop-abc", IMAGE);
    expect(container.name).toBe("tokencamp-loop-abc");

    const [run] = await callsOf(fake.log);
    expect(run).toContain("run -d");
    expect(run).toContain("--rm");
    expect(run).toContain("--name tokencamp-loop-abc");
    expect(run).toContain("--network none");
    expect(run).toContain("--cpus 4");
    expect(run).toContain("--memory 16g");
    expect(run).toContain(IMAGE);
    expect(run).toContain("sleep infinity");
    expect(run).not.toContain("-v ");
    expect(run).not.toContain("--privileged");
    expect(run).not.toContain("--network=host");
  });

  test("an entrypoint override lands before the ref (images with their own ENTRYPOINT)", async () => {
    const fake = await fakeDocker("create-entrypoint", (log) => `echo "$*" >> "${log}"\necho id`);
    const cli = new DockerCli({ dockerBin: fake.bin });
    await cli.createContainer("ctr-ep", IMAGE, { entrypoint: "sleep" });
    const [run] = await callsOf(fake.log);
    expect(run).toContain("--entrypoint sleep");
    expect(run).toContain("sleep infinity");
  });

  test("destroy kills the named container (—rm removes it)", async () => {
    const fake = await fakeDocker("destroy-args", (log) => `echo "$*" >> "${log}"\nexit 0`);
    const cli = new DockerCli({ dockerBin: fake.bin });
    await cli.destroy("tokencamp-loop-abc");
    expect(await callsOf(fake.log)).toEqual(["kill tokencamp-loop-abc"]);
  });

  test("destroy is idempotent: a container that already died is success, not a run-killing error", async () => {
    // `--rm` removes the container when its keepalive dies (OOM kill, the
    // model running `kill 1`), so the kill can land on nothing. That is the
    // state destroy promises; throwing here turns a finished epoch into an
    // unexpected error and aborts the whole run (#19 wrap-up).
    const removed = await fakeDocker(
      "destroy-removed",
      () =>
        `echo "Error response from daemon: Cannot kill container: ctr: No such container: ctr" >&2\nexit 1`,
    );
    await expect(new DockerCli({ dockerBin: removed.bin }).destroy("ctr")).resolves.toBeUndefined();

    const stopped = await fakeDocker(
      "destroy-stopped",
      () =>
        `echo "Error response from daemon: Cannot kill container: ctr: Container ctr is not running" >&2\nexit 1`,
    );
    await expect(new DockerCli({ dockerBin: stopped.bin }).destroy("ctr")).resolves.toBeUndefined();
  });

  test("destroy still refuses loudly for a real failure (daemon down)", async () => {
    const broken = await fakeDocker(
      "destroy-broken",
      () => `echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" >&2\nexit 1`,
    );
    await expect(new DockerCli({ dockerBin: broken.bin }).destroy("ctr")).rejects.toThrow(
      /docker kill ctr failed/,
    );
  });
});

describe("DockerCli.prepareImage", () => {
  test("pulls a missing image and inspects a present one", async () => {
    const missing = await fakeDocker(
      "prep-missing",
      (log) => `echo "$*" >> "${log}"\n[ "$1" = "image" ] && exit 1\nexit 0`,
    );
    await new DockerCli({ dockerBin: missing.bin }).prepareImage("img:1");
    expect(await callsOf(missing.log)).toEqual(["image inspect img:1", "pull img:1"]);

    const present = await fakeDocker("prep-present", (log) => `echo "$*" >> "${log}"\nexit 0`);
    await new DockerCli({ dockerBin: present.bin }).prepareImage("img:1");
    expect(await callsOf(present.log)).toEqual(["image inspect img:1"]);
  });

  test("a failed pull refuses loudly — an unusable image is infrastructure failure, not a score-0 verdict", async () => {
    const broken = await fakeDocker(
      "prep-broken",
      () => `[ "$1" = "image" ] && exit 1\necho "denied" >&2\nexit 1`,
    );
    await expect(new DockerCli({ dockerBin: broken.bin }).prepareImage("img:1")).rejects.toThrow(
      /docker pull img:1 failed.*denied/s,
    );
  });
});
