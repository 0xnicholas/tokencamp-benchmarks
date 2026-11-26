import { describe, expect, test } from "bun:test";
import { imageRefFor, parseSandboxSpec, SANDBOX_SPEC_V1, tailBytes } from "./docker";
import type { AgenticImageRef } from "../datasets";

const pinned: AgenticImageRef = {
  tags: {
    x86_64: "swebench/sweb.eval.x86_64.django__django-11039",
    arm64: "swebench/sweb.eval.arm64.django__django-11039",
  },
  digests: { x86_64: "sha256:" + "a".repeat(64), arm64: "sha256:" + "b".repeat(64) },
  digest_status: "pinned",
};

const unpinned: AgenticImageRef = { ...pinned, digest_status: "unpinned" };

describe("imageRefFor", () => {
  test("resolves the arch tag for the running machine (x64 host → x86_64)", () => {
    const arch = process.arch === "arm64" ? "arm64" : "x86_64";
    expect(imageRefFor(unpinned, [])).toContain(
      arch === "arm64" ? "sweb.eval.arm64." : "sweb.eval.x86_64.",
    );
  });

  test("an unpinned instance pulls by tag alone — no dangling digest", () => {
    const ref = imageRefFor(unpinned, []);
    expect(ref).not.toMatch(/@sha256:/);
    expect(ref.startsWith("swebench/sweb.eval.")).toBe(true);
  });

  test("a pinned instance pulls by tag@digest (ADR-0007)", () => {
    const arch = process.arch === "arm64" ? "arm64" : "x86_64";
    const ref = imageRefFor(pinned, []);
    expect(ref).toBe(`${pinned.tags[arch]}@${pinned.digests[arch]}`);
  });

  test("a registry prefix env var lands before the repo path, digest kept", () => {
    const arch = process.arch === "arm64" ? "arm64" : "x86_64";
    const ref = imageRefFor(pinned, ["docker.m.daocloud.io/"]);
    expect(ref).toBe(`docker.m.daocloud.io/${pinned.tags[arch]}@${pinned.digests[arch]}`);
  });

  test("a pinned instance with a null digest for the running arch refuses loudly", () => {
    const halfPinned: AgenticImageRef = {
      ...pinned,
      digests:
        process.arch === "arm64"
          ? { x86_64: "sha256:" + "a".repeat(64), arm64: null }
          : { x86_64: null, arm64: "sha256:" + "b".repeat(64) },
    };
    expect(() => imageRefFor(halfPinned, [])).toThrow(/digest/);
  });
});

describe("parseSandboxSpec", () => {
  test("the v1 spec maps to its pinned cpu/memory flags", () => {
    expect(parseSandboxSpec(SANDBOX_SPEC_V1)).toEqual({ cpus: 4, memoryGb: 16 });
  });

  test("an unparseable spec refuses — a wrong spec string bills wrong cost", () => {
    expect(() => parseSandboxSpec("docker:8cpu")).toThrow(/sandbox spec/);
    expect(() => parseSandboxSpec("k8s:4cpu:16gb")).toThrow(/sandbox spec/);
    expect(() => parseSandboxSpec("")).toThrow(/sandbox spec/);
  });
});

describe("tailBytes", () => {
  test("short output passes through unchanged", () => {
    expect(tailBytes("hello", 8)).toBe("hello");
  });

  test("only the last N bytes survive (8KB tail, ADR-0007)", () => {
    const long = "x".repeat(100) + "END";
    expect(tailBytes(long, 3)).toBe("END");
  });

  test("a multi-byte character cut at the byte boundary keeps the tail within the limit, intact", () => {
    const s = "汉".repeat(10);
    const tail = tailBytes(s, 5);
    expect(tail).toBe("汉"); // one intact character, no replacement chars
    expect(Buffer.byteLength(tail ?? "", "utf8")).toBeLessThanOrEqual(5);
  });

  test("an unpinned instance ignores stray digest values — digest_status is the authority", () => {
    const stray: AgenticImageRef = { ...pinned, digest_status: "unpinned" };
    expect(imageRefFor(stray, [])).not.toMatch(/@sha256:/);
  });

  test("null survives as null — a tool without output stays null in the metering block", () => {
    expect(tailBytes(null, 8)).toBeNull();
    expect(tailBytes("", 8)).toBe("");
  });
});
