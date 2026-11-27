/**
 * MMLU-Pro's answer extraction, ported from OpenRouterTeam/benchmark-harness
 * `src/benchmarks/scorers/mcq/mmlu-pro-extract.ts` (Apache-2.0). It differs
 * from GPQA's pattern table on purpose: the MMLU-Pro prompt asks for
 * "The answer is (X)", its completions are long CoT, and the reference falls
 * back to the *last* standalone letter — so "answer is (D)" first, then
 * "Answer: D", then the final bare [A-J] in the text.
 */
export function extractMmluProAnswer(text: string): string | null {
  const cleaned = text.replaceAll("**", "");
  const answerIsMatch = cleaned.match(/answer is \(?([A-J])\)?/);
  if (answerIsMatch?.[1] !== undefined) {
    return answerIsMatch[1];
  }
  const answerColonMatch = cleaned.match(/.*[aA]nswer:\s*([A-J])/);
  if (answerColonMatch?.[1] !== undefined) {
    return answerColonMatch[1];
  }
  const lastStandaloneLetter = cleaned.match(/\b[A-J]\b(?!.*\b[A-J]\b)/s);
  return lastStandaloneLetter?.[0] ?? null;
}
