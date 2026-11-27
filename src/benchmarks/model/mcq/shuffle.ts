/**
 * Seeded option shuffle, ported from OpenRouterTeam/benchmark-harness
 * `src/benchmarks/scorers/mcq/shuffle.ts` (Apache-2.0). Deterministic by
 * design: the same (length, seed) always yields the same permutation, so a
 * benchmark's option order is reproducible from the dataset and the instance
 * index alone.
 *
 * GPQA uses it at freeze time: `seededPermutation(4, instanceIndex)` turns the
 * upstream [correct, incorrect 1..3] order into the presented order, and the
 * target letter is wherever the correct option lands.
 */

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 1831565813) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mixSeed(seed: number): number {
  let x = (seed ^ 2654435769) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 73244475) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 73244475) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

/**
 * A permutation of `[0, length)`: `result[presentedIndex] = originalIndex`.
 */
export function seededPermutation(length: number, seed: number): number[] {
  const indices = Array.from({ length }, (_, i) => i);
  const random = mulberry32(mixSeed(seed));
  for (let i = length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const tmp = indices[i]!;
    indices[i] = indices[j]!;
    indices[j] = tmp;
  }
  return indices;
}
