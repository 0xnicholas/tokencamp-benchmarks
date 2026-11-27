/**
 * The default system prompt template (ADR-0007 "Prompt"): role + instructions
 * + the instance's `problem_statement` verbatim, no SWE-bench hints — shared
 * by all nine matrix models; per-model prompt tuning is post-v1.
 *
 * The statement is stored as two template segments the statement is spliced
 * between, so "verbatim" is structural: the frozen dataset's bytes — \r\n
 * line endings, unicode, leading whitespace included — reach the model
 * untouched, and the template serializes into the config snapshot
 * (configHash) without any escaping scheme that could corrupt it.
 *
 * "No SWE-bench hints" means the grading protocol is never disclosed: no
 * FAIL_TO_PASS/PASS_TO_PASS, no test patch, no mention of which tests run.
 * Generic engineering instructions (explore, edit, run the test suite) are
 * not hints — discovering the test command is part of the task.
 */

export interface PromptTemplate {
  /** Prompt text spliced in before the problem_statement. */
  readonly beforeProblemStatement: string;
  /** Prompt text spliced in after the problem_statement. */
  readonly afterProblemStatement: string;
}

const LOOP_BEFORE = `You are a senior software engineer working directly inside a repository checkout located at /testbed.

The issue you must resolve is described below.

`;

const LOOP_AFTER = `

Use the provided tools to explore the repository, understand the relevant code, make the necessary changes, and verify your work (for example by running the project's own test suite). Keep working until you are confident the issue is fully resolved. When you are done, stop calling tools and reply with a brief summary of what you changed. Leave all your changes in the working tree of /testbed.`;

const SINGLE_SHOT_BEFORE = `You are a senior software engineer. A repository is checked out at /testbed.

The issue you must resolve is described below.

`;

const SINGLE_SHOT_AFTER = `

Respond with the complete code changes that resolve the issue as a single patch in unified diff format (applicable with git apply inside /testbed), and nothing else — no explanations, no markdown fencing.`;

/** The full-loop form's default template (tools available; iterative work). */
export const DEFAULT_LOOP_SYSTEM_PROMPT: PromptTemplate = {
  beforeProblemStatement: LOOP_BEFORE,
  afterProblemStatement: LOOP_AFTER,
};

/** The single-shot degenerate form's default template (no tools; patch as text). */
export const DEFAULT_SINGLE_SHOT_SYSTEM_PROMPT: PromptTemplate = {
  beforeProblemStatement: SINGLE_SHOT_BEFORE,
  afterProblemStatement: SINGLE_SHOT_AFTER,
};

/** Splice the statement between the template's two segments — byte-identical, always. */
export function renderSystemPrompt(template: PromptTemplate, problemStatement: string): string {
  return `${template.beforeProblemStatement}${problemStatement}${template.afterProblemStatement}`;
}
