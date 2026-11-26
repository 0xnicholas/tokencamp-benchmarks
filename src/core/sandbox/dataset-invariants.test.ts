/**
 * Invariants the *frozen* datasets must satisfy for the verification layer to
 * grade them (ticket #18 wrap-up). The #18 defects were all invisible to the
 * unit tests — hand-written fixtures looked healthy — and only appeared when
 * the real 300-instance data met the real runner semantics. These assertions
 * run the shipped ids through the same code paths, so a re-freeze that breaks
 * grading fails here instead of silently zeroing a tier.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { AgenticInstance } from "../datasets";
import {
  changedFilesOf,
  changedTestFilesOf,
  deriveTestDirective,
  resettableFilesOf,
  TEST_COMMANDS,
} from "./swebench-verify";

const DATASETS = [
  "datasets/agentic_repo_task/swebench-lite/instances.jsonl",
  "datasets/agentic_repo_task/swebench-lite-first-report/instances.jsonl",
] as const;

const load = (path: string): AgenticInstance[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as AgenticInstance);

const listedIds = (instance: AgenticInstance): string[] => [
  ...instance.expected_outcome.fail_to_pass,
  ...instance.expected_outcome.pass_to_pass,
];

/** django's unittest-verbose id form; anything else in a django list is a docstring. */
const DJANGO_ID = /^(\S+) \(([^)]+)\)$/;

describe.each(DATASETS)("%s", (path) => {
  const instances = load(path);

  test("every repo has a pinned runner spec", () => {
    const missing = [
      ...new Set(
        instances
          .map((instance) => instance.initial_state.repo)
          .filter((repo) => !TEST_COMMANDS[repo]),
      ),
    ];
    expect(missing).toEqual([]);
  });

  test("every listed id either forms a directive or is a django docstring id", () => {
    const unexplained: string[] = [];
    for (const instance of instances) {
      const repo = instance.initial_state.repo;
      for (const testId of listedIds(instance)) {
        const directive = deriveTestDirective(repo, testId);
        if (directive !== null) continue;
        // The only expected null: django's docstring "ids" — graded from the
        // module-level run's log, never silently dropped.
        if (repo !== "django/django" || DJANGO_ID.test(testId) || !/\s/.test(testId)) {
          unexplained.push(`${instance.id}: ${testId}`);
        }
      }
    }
    expect(unexplained).toEqual([]);
  });

  test("every django instance with docstring ids has a module run to grade them", () => {
    const ungradable = instances
      .filter((instance) => instance.initial_state.repo === "django/django")
      .filter((instance) =>
        listedIds(instance).some((testId) => deriveTestDirective("django/django", testId) === null),
      )
      .filter(
        (instance) =>
          changedFilesOf(instance.expected_outcome.test_patch).filter((file) =>
            file.endsWith(".py"),
          ).length === 0,
      )
      .map((instance) => instance.id);
    expect(ungradable).toEqual([]);
  });

  test("every sympy instance has a changed test module for its file-level run", () => {
    const ungradable = instances
      .filter((instance) => instance.initial_state.repo === "sympy/sympy")
      .filter((instance) => changedTestFilesOf(instance.expected_outcome.test_patch).length === 0)
      .map((instance) => instance.id);
    expect(ungradable).toEqual([]);
  });

  test("every test patch is non-empty, and only all-new patches reset nothing", () => {
    const broken = instances
      .filter((instance) => changedFilesOf(instance.expected_outcome.test_patch).length === 0)
      .map((instance) => instance.id);
    expect(broken).toEqual([]);

    // A patch that only *adds* files legitimately resets nothing — official's
    // `--- a/...` parse yields no entries, and asking git to restore a path that
    // does not exist at base_commit would fail the whole reset list. Every other
    // patch must name at least one file to reset.
    const unaccounted = instances
      .filter((instance) => resettableFilesOf(instance.expected_outcome.test_patch).length === 0)
      .filter((instance) => !/^--- \/dev\/null$/m.test(instance.expected_outcome.test_patch))
      .map((instance) => instance.id);
    expect(unaccounted).toEqual([]);
  });
});

describe("frozen dataset shape (the #18 wrap-up counts)", () => {
  const instances = load(DATASETS[0]!);

  test("canonical Lite is 300 instances over the twelve pinned repos", () => {
    expect(instances).toHaveLength(300);
    expect(new Set(instances.map((instance) => instance.initial_state.repo)).size).toBe(12);
  });

  test("django's docstring ids are widespread, not six instances", () => {
    // The ticket scoped this to the six instances whose F2P is entirely
    // docstrings. Every listed entry that is a docstring breaks the FULL gate,
    // so the affected set is much larger — and reaches the first report.
    const django = instances.filter((instance) => instance.initial_state.repo === "django/django");
    const affected = django.filter((instance) =>
      listedIds(instance).some((testId) => deriveTestDirective("django/django", testId) === null),
    );
    expect(django).toHaveLength(114);
    expect(affected).toHaveLength(77);
  });

  test("the first report's django instances are affected too", () => {
    const first = load(DATASETS[1]!);
    const affected = first.filter(
      (instance) =>
        instance.initial_state.repo === "django/django" &&
        listedIds(instance).some((testId) => deriveTestDirective("django/django", testId) === null),
    );
    expect(affected).toHaveLength(14);
  });
});
