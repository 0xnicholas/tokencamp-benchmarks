/**
 * NLTK's recommended word tokenizer — verbatim TypeScript port of
 * `nltk.tokenize.word_tokenize` (nltk 3.10.4): the text is sentence-split by
 * Punkt (the same tokenizer `../punkt` implements, as the canonical IFEval's
 * `count_sentences` uses), then each sentence is munged through
 * `NLTKWordTokenizer`'s destructive regex chain (`nltk/tokenize/destructive.py`)
 * and whitespace-split.
 *
 * `change_case:capital_word_frequency` consumes this: the canonical checker
 * counts `nltk.word_tokenize(value)` tokens where `word.isupper()`. The port is
 * differential-tested 100% against the oracle in
 * `../fixtures/word-token-fixture`.
 *
 * Known, disclosed divergence: JS `\w`/`\b` are ASCII-only where Python's are
 * Unicode-aware, so clitic contractions attached to accented words split
 * differently (e.g. «l'énergie»); natural-language eval text in the fixture
 * corpus reproduces the oracle exactly.
 */

import { countSentencesSentences } from "./punkt/punkt";

// NLTKWordTokenizer.STARTING_QUOTES
const STARTING_QUOTES: ReadonlyArray<readonly [RegExp, string]> = [
  [/([«“‘„]|`+)/gu, " $1 "],
  [/^"/, "``"],
  [/(``)/g, " $1 "],
  [/([ ([{<])("|'{2})/gu, "$1 `` $2 "],
  [/(?<!\w)(')(?!(?:re|ve|ll|m|t|s|d|n)\b)(?=\w)/giu, "$1 "],
];

// NLTKWordTokenizer.PUNCTUATION — Python's `$` semantics (end, or before one
// trailing newline) are spelled `(?=\n?$)`; JS `$` alone is end-only.
const PUNCTUATION: ReadonlyArray<readonly [RegExp, string]> = [
  // The source uses a possessive `*+`; greedy is provably equivalent here (the
  // maximal class run is the only allocation whose remainder can match `\s*$`,
  // since every given-back char would be a space that the maximal run would
  // have consumed — the nltk change that introduced it notes "spans unchanged").
  [/([^.])([.])([\]}>"'»”’ ]*)\s*$/gu, "$1 $2 $3 "],
  [/([:,])([^\d])/gu, "$1 $2"],
  [/([:,])(?=\n?$)/gu, "$1 "],
  [/\.{2,}/gu, " $& "],
  [/[;@#$%&]/g, " $& "],
  [/[\u2012-\u2015]/gu, " $& "],
  [/([^.])([.])([\])}>"']*)\s*$/gu, "$1 $2$3 "],
  [/[?!]/g, " $& "],
  [/([^'])' /g, "$1 ' "],
  [/\*/gu, " $& "],
];

const PARENS_BRACKETS: readonly [RegExp, string] = [/[[(){}<>]/g, " $& "];
const DOUBLE_DASHES: readonly [RegExp, string] = [/--/g, " -- "];

// NLTKWordTokenizer.ENDING_QUOTES
const ENDING_QUOTES: ReadonlyArray<readonly [RegExp, string]> = [
  [/([»”’])/gu, " $1 "],
  [/''/g, " '' "],
  [/"/g, " '' "],
  [/\s+/g, " "],
  [/([^' ])('[sS]|'[mM]|'[dD]|') /g, "$1 $2 "],
  [/([^' ])('ll|'LL|'re|'RE|'ve|'VE|n't|N'T) /g, "$1 $2 "],
];

// MacIntyreContractions.CONTRACTIONS2/3 — `(?#X)` comments are source-only.
const CONTRACTIONS2: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(can)(not)\b/gi, " $1 $2 "],
  [/\b(d)('ye)\b/gi, " $1 $2 "],
  [/\b(gim)(me)\b/gi, " $1 $2 "],
  [/\b(gon)(na)\b/gi, " $1 $2 "],
  [/\b(got)(ta)\b/gi, " $1 $2 "],
  [/\b(lem)(me)\b/gi, " $1 $2 "],
  [/\b(more)('n)\b/gi, " $1 $2 "],
  [/\b(wan)(na)(?=\s)/gi, " $1 $2 "],
];
const CONTRACTIONS3: ReadonlyArray<readonly [RegExp, string]> = [
  [/ ('t)(is)\b/gi, " $1 $2 "],
  [/ ('t)(was)\b/gi, " $1 $2 "],
];

function subAll(text: string, [regexp, replacement]: readonly [RegExp, string]): string {
  return text.replace(regexp, replacement);
}

/** `NLTKWordTokenizer.tokenize(text)` (convert_parentheses=False). */
export function nltkWordTokenize(text: string): readonly string[] {
  let munged = text;
  for (const rule of STARTING_QUOTES) munged = subAll(munged, rule);
  for (const rule of PUNCTUATION) munged = subAll(munged, rule);
  munged = subAll(munged, PARENS_BRACKETS);
  munged = subAll(munged, DOUBLE_DASHES);
  // add extra space to make things easier
  munged = ` ${munged} `;
  for (const rule of ENDING_QUOTES) munged = subAll(munged, rule);
  for (const rule of CONTRACTIONS2) munged = subAll(munged, rule);
  for (const rule of CONTRACTIONS3) munged = subAll(munged, rule);
  return munged.split(/\s+/).filter((token) => token.length > 0);
}

/**
 * `nltk.word_tokenize(text, language="english")`: Punkt sentence-split, then
 * the destructive tokenizer per sentence.
 */
export function wordTokenize(text: string): readonly string[] {
  const tokens: string[] = [];
  for (const sentence of countSentencesSentences(text)) {
    tokens.push(...nltkWordTokenize(sentence));
  }
  return tokens;
}

/** Python `str.isupper()`: at least one cased character, all cased characters uppercase. */
export function pyIsUpper(word: string): boolean {
  return /\p{Cased}/u.test(word) && !/\p{Lowercase}/u.test(word);
}

/** Python `str.islower()`: at least one cased character, all cased characters lowercase. */
export function pyIsLower(word: string): boolean {
  return /\p{Cased}/u.test(word) && !/\p{Uppercase}/u.test(word);
}
