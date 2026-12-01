/**
 * The unbiased pass@k estimator from Chen et al. 2021 (Codex paper, §2.1),
 * the same product form the released upstream `evaluation.py` evaluates:
 *
 *   pass@k = 1 - C(n-c, k) / C(n, k) = 1 - Π_{i=n-c+1}^{n} (1 - k/i)
 *
 * n = samples per problem, c = correct samples. The product avoids the
 * combinatorials' overflow and is exact in double precision for v1's magnitudes
 * (n ≤ a few hundred).
 *
 * `null` is a reported value, not a gap: a k with n < k has no unbiased
 * estimate from n samples — the upstream evaluation script omits the k
 * entirely (`if (total >= k).all()`), and this harness reports it as null rather
 * than inventing a number (ticket #29).
 */
export function passAtK(n: number, c: number, k: number): number | null {
  if (n < k) return null;
  if (n - c < k) return 1;
  let product = 1;
  for (let i = n - c + 1; i <= n; i++) {
    product *= 1 - k / i;
  }
  return 1 - product;
}
