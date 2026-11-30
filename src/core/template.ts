/**
 * Single-pass template filling for prompt templates (the task and model
 * benchmarks' Task Configurations). Templates use `{token}` placeholders;
 * inserted values are never rescanned, so a document or prompt that itself
 * contains `{keys_list}` (or any other token) renders verbatim instead of
 * being substituted.
 */

/**
 * Fill every `{token}` in one pass over the original template. Unknown tokens
 * pass through unchanged — a value may legitimately contain brace text, and
 * substitution never re-enters inserted content.
 */
export const fillAll = (template: string, values: Readonly<Record<string, string>>): string =>
  template.replace(/\{\w+\}/g, (token) => values[token] ?? token);
