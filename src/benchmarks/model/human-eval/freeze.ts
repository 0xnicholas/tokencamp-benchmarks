import type { HumanEvalInstance } from "../../../core/datasets";

/**
 * The HumanEval freeze parser (ticket #29): turns one upstream `test` field
 * into the frozen `target` grading material. The upstream field is a small
 * Python module — an optional module preamble (blank lines, the inert
 * `METADATA` dict, sometimes import lines), then `def check(candidate):` whose
 * body carries the assertions. The freeze keeps it executable as ONE program
 * (the official harness execs the whole check body per completion; procedural
 * bodies — seeded RNG loops, for-loops, setup lines — do not decompose into
 * per-assert units), splitting only what the composer rebuilds:
 *
 * - `imports`: every import line, wherever it sat (module preamble or hoisted
 *   out of the check body), deduplicated in first-appearance order — live code
 *   the composer feeds to the driver's setup chunk;
 * - `check_body`: the check function's body, dedented one level (4 spaces),
 *   blank lines dropped — the composer rebuilds
 *   `def check(candidate): <body>; check(<entry_point>)`.
 *
 * Anything else in the preamble (the `METADATA` bookkeeping dict) is dropped
 * and the refusal is loud: a body line at an unexpected indent, a missing or
 * duplicated `def check`, or a body without asserts stops the freeze rather
 * than mis-freezing the grading material.
 */

export interface ParsedHumanEvalTest {
  readonly imports: string;
  readonly checkBody: string;
}

const CHECK_DEF = "def check(candidate):";

export function parseHumanEvalTest(test: string): ParsedHumanEvalTest {
  const lines = test.split("\n");
  const defIndex = lines.findIndex((line) => line.startsWith(CHECK_DEF));
  if (defIndex === -1 || (lines[defIndex] ?? "").trim() !== CHECK_DEF) {
    throw new Error("test field: expected exactly one top-level `def check(candidate):`");
  }

  // Module preamble: import lines are live code; blanks and the METADATA dict
  // are bookkeeping. Anything else refuses — the preamble must be understood.
  const imports: string[] = [];
  let inMetadata = false;
  for (const line of lines.slice(0, defIndex)) {
    const stripped = line.trim();
    if (stripped === "") continue;
    if (stripped.startsWith("import ") || stripped.startsWith("from ")) {
      if (!imports.includes(stripped)) imports.push(stripped);
      continue;
    }
    if (stripped.startsWith("METADATA")) {
      inMetadata = true;
      continue;
    }
    if (inMetadata) {
      if (stripped === "}") {
        inMetadata = false;
        continue;
      }
      continue; // dict entries: 'author': …, 'dataset': …
    }
    throw new Error(`test field preamble: unexpected line ${JSON.stringify(line)}`);
  }

  // Body: every live line is indented one level (4 spaces) under the def —
  // deeper lines keep their relative indent. Body-level imports hoist.
  const bodyLines: string[] = [];
  for (const line of lines.slice(defIndex + 1)) {
    if (line.trim() === "") continue;
    if (line.trimStart().startsWith("import ") || line.trimStart().startsWith("from ")) {
      const stripped = line.trim();
      if (!imports.includes(stripped)) imports.push(stripped);
      continue;
    }
    if (!line.startsWith("    ")) {
      throw new Error(
        `test field body: expected a 4-space-indented line, got ${JSON.stringify(line)}`,
      );
    }
    bodyLines.push(line.slice(4));
  }
  const checkBody = bodyLines.join("\n");
  if (checkBody.length === 0) {
    throw new Error("test field body: expected at least one statement");
  }
  if (!checkBody.includes("assert")) {
    throw new Error("test field body: expected at least one assert statement");
  }
  return { imports: imports.join("\n"), checkBody };
}

/** Freeze one upstream row into a Model Instance (the reference solution is never vendored). */
export function buildHumanEvalInstance(
  row: {
    readonly task_id: string;
    readonly prompt: string;
    readonly entry_point: string;
    readonly test: string;
  },
  index: number,
  seed: HumanEvalInstance["seed"],
  contamination: HumanEvalInstance["contamination"],
): HumanEvalInstance {
  if (row.task_id !== `HumanEval/${index}`) {
    throw new Error(`row ${index}: expected task_id HumanEval/${index}, got ${row.task_id}`);
  }
  if (!row.prompt.endsWith("\n")) {
    throw new Error(`row ${index}: the canonical prompt ends with a newline upstream`);
  }
  if (!row.prompt.includes(row.entry_point)) {
    throw new Error(`row ${index}: entry_point ${row.entry_point} does not appear in the prompt`);
  }
  const { imports, checkBody } = parseHumanEvalTest(row.test);
  return {
    id: `human_eval-${index}`,
    benchmark: "human_eval",
    seed,
    input: { prompt: row.prompt },
    target: { entry_point: row.entry_point, imports, check_body: checkBody },
    contamination,
  };
}
