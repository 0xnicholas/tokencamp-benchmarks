import { describe, expect, test } from "bun:test";
import { seededPermutation } from "./shuffle";

describe("seeded option shuffle (ported reference)", () => {
  test("the same seed always yields the same permutation", () => {
    expect(seededPermutation(4, 0)).toEqual(seededPermutation(4, 0));
    expect(seededPermutation(10, 7)).toEqual([...seededPermutation(10, 7)]);
  });

  test("golden permutations lock the freeze's option order", () => {
    // The freeze's GPQA derivation depends on these exact values: changing the
    // shuffle would re-letter every instance and move the pinned sha256.
    expect(seededPermutation(4, 0)).toEqual([1, 2, 0, 3]);
    expect(seededPermutation(4, 1)).toEqual([3, 2, 0, 1]);
    expect(seededPermutation(4, 197)).toEqual([2, 3, 1, 0]);
  });

  test("every permutation is a permutation of [0, length)", () => {
    for (let seed = 0; seed < 50; seed++) {
      const permutation = seededPermutation(10, seed);
      expect([...permutation].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    }
  });

  test("different seeds spread the correct answer across positions", () => {
    const positions = new Set(
      Array.from({ length: 40 }, (_, i) => seededPermutation(4, i).indexOf(0)),
    );
    expect(positions.size).toBe(4);
  });
});
