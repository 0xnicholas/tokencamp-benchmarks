/**
 * Shape of the vendored language profiles (`./profiles`), generated from
 * `langdetect` 1.0.9's `langdetect/profiles/` — the canonical IFEval detector.
 */
export interface LanguageProfile {
  /** ISO 639-1 code, the profile file's stem. */
  readonly name: string;
  /** n-gram → frequency counts (1-, 2- and 3-grams). */
  readonly freq: Readonly<Record<string, number>>;
  /** Total word counts per n-gram length; the probability normalizers. */
  readonly n_words: readonly [number, number, number];
}
