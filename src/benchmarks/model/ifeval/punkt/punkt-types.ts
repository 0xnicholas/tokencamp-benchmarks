/**
 * Shape of the vendored English Punkt parameters (`./params`), generated from
 * nltk_data's `tokenizers/punkt_tab/english/` — the same parameters the
 * canonical IFEval's `nltk.data.load("nltk:tokenizers/punkt/english.pickle")`
 * model carries, in nltk's plain-text conversion.
 */
export interface PunktParams {
  /** Word types (lowercased) known to be abbreviations, minus their period. */
  readonly abbrevTypes: readonly string[];
  /** Known collocations `(type1, type2)` — the first token's type without its period, the second's without its sentence period. */
  readonly collocations: ReadonlyArray<readonly [string, string]>;
  /** Word types that frequently start sentences. */
  readonly sentStarters: readonly string[];
  /** Orthographic context counts per word type (BEG/MID/UNK × UC/LC bit flags). */
  readonly orthoContext: Readonly<Record<string, number>>;
}
