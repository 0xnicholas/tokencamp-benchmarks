import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write";

const DIR = path.join(import.meta.dir, ".tmp-atomic-write-test");

describe("writeFileAtomic", () => {
  afterAll(() => rmSync(DIR, { recursive: true, force: true }));

  function reset(): void {
    rmSync(DIR, { recursive: true, force: true });
    mkdirSync(DIR, { recursive: true });
  }

  test("replaces the file by rename, not in-place truncation", () => {
    reset();
    const target = path.join(DIR, "report.json");
    writeFileSync(target, "old\n");
    const before = statSync(target).ino;
    writeFileAtomic(target, "new\n");
    expect(readFileSync(target, "utf8")).toBe("new\n");
    // In-place writeFileSync would keep the inode; a rename swaps it, which is
    // what makes a crash mid-write leave the previous file intact.
    expect(statSync(target).ino).not.toBe(before);
  });

  test("leaves no temp file behind", () => {
    reset();
    const target = path.join(DIR, "runs.json");
    writeFileAtomic(target, "{}\n");
    expect(readdirSync(DIR)).toEqual(["runs.json"]);
  });

  test("a failed rename cleans up its temp file and leaves the target untouched", () => {
    reset();
    const target = path.join(DIR, "runs.json");
    // A directory at the target path makes the rename fail (EISDIR).
    mkdirSync(target);
    expect(() => writeFileAtomic(target, "{}\n")).toThrow();
    expect(readdirSync(DIR)).toEqual(["runs.json"]);
  });
});
