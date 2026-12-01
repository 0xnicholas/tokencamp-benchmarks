import { describe, expect, test } from "bun:test";
import { passAtK } from "./pass-at-k";

/**
 * Independent oracle: the estimator's combinatorial definition 1 - C(n-c,k)/C(n,k)
 * in exact BigInt arithmetic. The implementation under test must agree to
 * double-precision tolerance — the oracle is not the implementation's own
 * product form, so agreement is evidence, not tautology.
 */
function combinatorialPassAtK(n: number, c: number, k: number): number {
  const comb = (total: number, choose: number): bigint => {
    if (choose < 0 || choose > total) return 0n;
    let result = 1n;
    for (let i = 0; i < choose; i++) {
      result = (result * BigInt(total - i)) / BigInt(i + 1);
    }
    return result;
  };
  return 1 - Number(comb(n - c, k)) / Number(comb(n, k));
}

describe("pass@k (the unbiased estimator, Chen et al. 2021)", () => {
  test("known small (n, c, k) values, worked by hand from 1 - C(n-c,k)/C(n,k)", () => {
    expect(passAtK(1, 1, 1)).toBe(1);
    expect(passAtK(1, 0, 1)).toBe(0);
    expect(passAtK(2, 1, 1)).toBe(0.5);
    // 1 - C(2,2)/C(4,2) = 1 - 1/6
    expect(passAtK(4, 2, 2)).toBeCloseTo(5 / 6, 15);
    // 1 - C(2,2)/C(3,2) = 1 - 1/3
    expect(passAtK(3, 1, 2)).toBeCloseTo(2 / 3, 15);
    // nothing correct: pass@k is 0 for every k ≤ n
    expect(passAtK(10, 0, 1)).toBe(0);
    expect(passAtK(10, 0, 10)).toBe(0);
    // every sample correct (or too few incorrect to pick k from): 1
    expect(passAtK(5, 5, 3)).toBe(1);
    expect(passAtK(10, 3, 10)).toBe(1);
    // pass@1 is the plain pass rate c/n
    expect(passAtK(10, 7, 1)).toBe(0.7);
    expect(passAtK(3, 3, 1)).toBe(1);
  });

  test("agrees with the exact combinatorial definition over a sweep", () => {
    for (let n = 1; n <= 40; n++) {
      for (let c = 0; c <= n; c++) {
        for (const k of [1, 2, 5, 10, 100]) {
          const expected = n < k ? null : combinatorialPassAtK(n, c, k);
          const actual = passAtK(n, c, k);
          expect(actual === null).toBe(expected === null);
          if (expected !== null && actual !== null) {
            expect(actual).toBeCloseTo(expected, 12);
          }
        }
      }
    }
  });

  test("a k with n < k reports null, never an invented extrapolation", () => {
    expect(passAtK(2, 2, 5)).toBeNull();
    expect(passAtK(1, 0, 2)).toBeNull();
    expect(passAtK(10, 5, 100)).toBeNull();
    expect(passAtK(0, 0, 1)).toBeNull();
    // the boundary: k = n is computable, k = n + 1 is not
    expect(passAtK(10, 5, 10)).not.toBeNull();
    expect(passAtK(10, 5, 11)).toBeNull();
  });
});
