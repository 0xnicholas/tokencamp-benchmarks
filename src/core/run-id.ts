/**
 * Run identity (ADR-0002/ADR-0008): a run's id is its artifact directory name,
 * its manifest field, its Report Payload field and its published URL segment
 * (`runs/<runId>/report.json`) all at once. A local run takes a random UUID;
 * CI pins a readable, deterministic id instead, so a published run's URL says
 * what it measured and when.
 *
 * The shape is constrained because the id becomes a path segment in a public
 * static API: it must not be able to leave its parent directory, and it must
 * survive URL joining unchanged.
 */

export class RunIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunIdError";
  }
}

/**
 * One URL- and filesystem-safe token. No path separators, no whitespace, no
 * leading dot (so `.` and `..` can never be a run id), at most 128 characters.
 */
export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Throws RunIdError unless `value` is a legal run id; returns it for chaining. */
export function assertRunId(value: string, what = "run id"): string {
  if (!RUN_ID_PATTERN.test(value)) {
    throw new RunIdError(
      `${what} "${value}" is not a legal run id — expected [A-Za-z0-9][A-Za-z0-9._-]* (at most 128 chars, no path separators); the run id is a published URL segment`,
    );
  }
  return value;
}

/**
 * Reduces an arbitrary label (`deepseek/deepseek-v4-pro`, `gpqa_diamond`) to
 * one run-id token: lowercase, every run of illegal characters collapsed to a
 * single hyphen, no leading/trailing hyphen.
 */
export function slugForRunId(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
}

/**
 * Builds a run id from parts (`[date, dispatch, benchmark, model, …]`) by
 * slugging each and joining with hyphens. Refuses when the parts slug to
 * nothing — an empty run id would publish a report at `runs//report.json`.
 */
export function buildRunId(parts: readonly string[]): string {
  const tokens = parts.map(slugForRunId).filter((token) => token.length > 0);
  if (tokens.length === 0) {
    throw new RunIdError("cannot build a run id: every part slugged to an empty token");
  }
  return assertRunId(tokens.join("-"));
}
