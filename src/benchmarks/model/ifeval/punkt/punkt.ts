/**
 * Punkt sentence tokenizer — verbatim TypeScript port of nltk's
 * `PunktSentenceTokenizer` (nltk 3.10.4, `nltk/tokenize/punkt.py`) over the
 * vendored English parameters (`./params`, nltk_data punkt_tab english — the
 * same parameters as the `punkt/english.pickle` model the canonical IFEval
 * loads). `count_sentences` in the canonical `instructions_util.py` calls
 * `tokenizer.tokenize(text)` and takes the list length; this module reproduces
 * those sentences exactly (differential-tested 100% against the oracle in
 * `../fixtures/punkt-fixture`).
 *
 * Port notes:
 * - Python `[^\W\d]` (word char minus decimal digit) is the Unicode set
 *   `\p{L} ∪ \p{Nl} ∪ \p{No} ∪ _`; JS `\w` is ASCII-only, so the class is
 *   spelled with Unicode property escapes.
 * - Python `\d` under `re.UNICODE` is `\p{Nd}`, not JS ASCII `\d`.
 * - `re.match` anchors at the string start; those regexes are spelled `^…`.
 * - The `re.MULTILINE` boundary-realignment regex carries `m` here.
 */

import { PUNKT_ENGLISH } from "./params";
import type { PunktParams } from "./punkt-types";

/** `[start, stop)` — a Python `slice` over the source text. */
interface TextSlice {
  readonly start: number;
  readonly stop: number;
}

const ORTHO_BEG_UC = 1 << 1;
const ORTHO_MID_UC = 1 << 2;
const ORTHO_UNK_UC = 1 << 3;
const ORTHO_BEG_LC = 1 << 4;
const ORTHO_MID_LC = 1 << 5;
const ORTHO_UNK_LC = 1 << 6;
const ORTHO_UC = ORTHO_BEG_UC + ORTHO_MID_UC + ORTHO_UNK_UC;
const ORTHO_LC = ORTHO_BEG_LC + ORTHO_MID_LC + ORTHO_UNK_LC;

/** Python `string.whitespace`. */
const PY_WHITESPACE = " \t\n\r\u000b\u000c";

/** The sentence-final punctuation the orthographic heuristic refuses to start a sentence. */
const PUNCTUATION = ";:, .!?".replace(" ", "");

// PunktToken property regexes (Python source: punkt.py, PunktToken).
/** The token-property regexes the tokenizer path uses; the trainer-only
 * members (`RE_ALPHA`, `_re_non_punct`) exist in the source but only feed
 * PunktTrainer, which has no scoring role and is not ported. */
const RE_ELLIPSIS = /^\.\.+$/;
const RE_NUMERIC = /^-?[.,]?[\p{Nd}][\p{Nd},.-]*.?$/u;
const RE_INITIAL = /^[\p{L}\p{Nl}\p{No}_]\.$/u;

// PunktLanguageVars regexes (Python source: punkt.py, PunktLanguageVars).
const RE_WORD_START = "[^(`{[:;&*@)}\\]\\-,]";
const RE_NON_WORD_CHARS = "(?:[)\";}\\]*:@'\\({\\[\u2018\u2019\u201c\u201d«»\\?!])";
const RE_MULTI_CHAR_PUNCT = "(?:-{2,}|\\.{2,}|(?:\\.\\s){2,}\\.)";
const RE_WORD_TOKENIZER = new RegExp(
  `(${RE_MULTI_CHAR_PUNCT}|(?=${RE_WORD_START})\\S+?(?=\\s|$|${RE_NON_WORD_CHARS}|${RE_MULTI_CHAR_PUNCT}|,(?=$|\\s|${RE_NON_WORD_CHARS}|${RE_MULTI_CHAR_PUNCT}))|\\S)`,
  "gu",
);
const RE_PERIOD_CONTEXT = new RegExp(
  `[.?!](?=(?<after_tok>${RE_NON_WORD_CHARS}|\\s+(?<next_tok>\\S+)))`,
  "gu",
);
const RE_BOUNDARY_REALIGNMENT = /^["')\]}\u2018\u2019\u201c\u201d«»]+?(?:\s+|(?=--)|$)/;

export interface PunktToken {
  readonly tok: string;
  readonly type: string;
  readonly periodFinal: boolean;
  parastart: boolean | null;
  linestart: boolean | null;
  sentbreak: boolean | null;
  abbr: boolean | null;
  ellipsis: boolean | null;
}

function makeToken(
  tok: string,
  params: { readonly [key: string]: boolean | null } = {},
): PunktToken {
  return {
    tok,
    type: getType(tok),
    periodFinal: tok.endsWith("."),
    parastart: params.parastart ?? null,
    linestart: params.linestart ?? null,
    sentbreak: null,
    abbr: null,
    ellipsis: null,
  };
}

function getType(tok: string): string {
  return tok.toLowerCase().replace(RE_NUMERIC, "##number##");
}

function typeNoPeriod(token: PunktToken): string {
  if (token.type.length > 1 && token.type.endsWith(".")) return token.type.slice(0, -1);
  return token.type;
}

function typeNoSentPeriod(token: PunktToken): string {
  if (token.sentbreak) return typeNoPeriod(token);
  return token.type;
}

function firstUpper(token: PunktToken): boolean {
  return /\p{Uppercase}/u.test(token.tok[0] ?? "");
}

function firstLower(token: PunktToken): boolean {
  return /\p{Lowercase}/u.test(token.tok[0] ?? "");
}

function isInitial(token: PunktToken): boolean {
  return RE_INITIAL.test(token.tok);
}

/** Yields `[prev, current]` pairs, the last pair carrying `null`. */
function* pairIter<T>(items: readonly T[]): Generator<[T, T | null]> {
  if (items.length === 0) return;
  let prev = items[0]!;
  for (let i = 1; i < items.length; i++) {
    yield [prev, items[i]!];
    prev = items[i]!;
  }
  yield [prev, null];
}

export class PunktSentenceTokenizer {
  readonly #params: PunktParams;
  readonly #abbrevTypes: ReadonlySet<string>;
  readonly #sentStarters: ReadonlySet<string>;
  readonly #collocations: ReadonlySet<string>;

  constructor(params: PunktParams = PUNKT_ENGLISH) {
    this.#params = params;
    this.#abbrevTypes = new Set(params.abbrevTypes);
    this.#sentStarters = new Set(params.sentStarters);
    this.#collocations = new Set(params.collocations.map(([a, b]) => `${a}\u0000${b}`));
  }

  /** The public entry point the canonical `count_sentences` uses. */
  tokenize(text: string, realignBoundaries = true): readonly string[] {
    return this.sentencesFromText(text, realignBoundaries);
  }

  sentencesFromText(text: string, realignBoundaries = true): readonly string[] {
    const slices = [...this.#slicesFromText(text)];
    const finalSlices = realignBoundaries ? [...this.#realignBoundaries(text, slices)] : slices;
    return finalSlices.map((s) => text.slice(s.start, s.stop));
  }

  /** `_tokenize_words`: per-line word tokenization with paragraph/line markers. */
  *#tokenizeWords(plaintext: string): Generator<PunktToken> {
    let parastart = false;
    for (const line of plaintext.split("\n")) {
      if (line.trim()) {
        const lineToks = [...line.matchAll(RE_WORD_TOKENIZER)].map((m) => m[0] ?? "");
        if (lineToks.length === 0) continue;
        yield makeToken(lineToks[0]!, { parastart, linestart: true });
        parastart = false;
        for (let i = 1; i < lineToks.length; i++) yield makeToken(lineToks[i]!);
      } else {
        parastart = true;
      }
    }
  }

  #firstPassAnnotation(token: PunktToken): void {
    const tok = token.tok;
    if (tok === "." || tok === "?" || tok === "!") {
      token.sentbreak = true;
    } else if (RE_ELLIPSIS.test(tok)) {
      token.ellipsis = true;
    } else if (token.periodFinal && !tok.endsWith("..")) {
      const withoutPeriod = tok.slice(0, -1).toLowerCase();
      const lastHyphenPart = withoutPeriod.split("-").at(-1) ?? withoutPeriod;
      if (this.#abbrevTypes.has(withoutPeriod) || this.#abbrevTypes.has(lastHyphenPart)) {
        token.abbr = true;
      } else {
        token.sentbreak = true;
      }
    }
  }

  #orthoHeuristic(token: PunktToken): boolean | "unknown" {
    if (PUNCTUATION.includes(token.tok)) return false;
    const orthoContext = this.#params.orthoContext[typeNoSentPeriod(token)] ?? 0;
    if (
      firstUpper(token) &&
      (orthoContext & ORTHO_LC) !== 0 &&
      (orthoContext & ORTHO_MID_UC) === 0
    ) {
      return true;
    }
    if (
      firstLower(token) &&
      ((orthoContext & ORTHO_UC) !== 0 || (orthoContext & ORTHO_BEG_LC) === 0)
    ) {
      return false;
    }
    return "unknown";
  }

  #secondPassAnnotation(token1: PunktToken, token2: PunktToken | null): void {
    if (token2 === null) return;
    if (!token1.periodFinal) return;
    const typ = typeNoPeriod(token1);
    const nextTyp = typeNoSentPeriod(token2);
    const tokIsInitial = isInitial(token1);

    if (this.#collocations.has(`${typ}\u0000${nextTyp}`)) {
      token1.sentbreak = false;
      token1.abbr = true;
      return;
    }

    if ((token1.abbr || token1.ellipsis) && !tokIsInitial) {
      const isSentStarter = this.#orthoHeuristic(token2);
      if (isSentStarter === true) {
        token1.sentbreak = true;
        return;
      }
      if (firstUpper(token2) && this.#sentStarters.has(nextTyp)) {
        token1.sentbreak = true;
        return;
      }
    }

    if (tokIsInitial || typ === "##number##") {
      const isSentStarter = this.#orthoHeuristic(token2);
      if (isSentStarter === false) {
        token1.sentbreak = false;
        token1.abbr = true;
        return;
      }
      if (
        isSentStarter === "unknown" &&
        tokIsInitial &&
        firstUpper(token2) &&
        ((this.#params.orthoContext[nextTyp] ?? 0) & ORTHO_LC) === 0
      ) {
        token1.sentbreak = false;
        token1.abbr = true;
        return;
      }
    }
  }

  #annotateTokens(tokens: readonly PunktToken[]): readonly PunktToken[] {
    for (const token of tokens) this.#firstPassAnnotation(token);
    for (const [token1, token2] of pairIter(tokens)) {
      this.#secondPassAnnotation(token1, token2);
    }
    return tokens;
  }

  /** `text_contains_sentbreak`: any token *other than the last* carries a sentence break. */
  #textContainsSentbreak(text: string): boolean {
    const tokens = this.#annotateTokens([...this.#tokenizeWords(text)]);
    let found = false;
    for (const token of tokens) {
      if (found) return true;
      if (token.sentbreak) found = true;
    }
    return false;
  }

  /** Last index of any Python-whitespace char, or 0 when none — the source's exact quirk. */
  #lastWhitespaceIndex(text: string): number {
    for (let i = text.length - 1; i >= 0; i--) {
      if (PY_WHITESPACE.includes(text[i]!)) return i;
    }
    return 0;
  }

  /**
   * `_match_potential_end_contexts`: the ReDOS-safe candidate-break scan — each
   * period-context match is paired with the word before it found right-to-left,
   * and overlaps are resolved exactly as the source does.
   */
  *#matchPotentialEndContexts(
    text: string,
  ): Generator<{ match: RegExpMatchArray; context: string }> {
    let previousSlice: TextSlice = { start: 0, stop: 0 };
    let previousMatch: RegExpMatchArray | null = null;
    for (const match of text.matchAll(RE_PERIOD_CONTEXT)) {
      const beforeText = text.slice(previousSlice.stop, match.index);
      let indexAfterLastSpace = this.#lastWhitespaceIndex(beforeText);
      if (indexAfterLastSpace !== 0) {
        indexAfterLastSpace += previousSlice.stop + 1;
      } else {
        indexAfterLastSpace = previousSlice.start;
      }
      const prevWordSlice: TextSlice = { start: indexAfterLastSpace, stop: match.index };
      if (previousMatch !== null && previousSlice.stop <= prevWordSlice.start) {
        yield {
          match: previousMatch,
          context:
            text.slice(previousSlice.start, previousSlice.stop) +
            previousMatch[0] +
            (previousMatch.groups?.after_tok ?? ""),
        };
      }
      previousMatch = match;
      previousSlice = prevWordSlice;
    }
    if (previousMatch !== null) {
      yield {
        match: previousMatch,
        context:
          text.slice(previousSlice.start, previousSlice.stop) +
          previousMatch[0] +
          (previousMatch.groups?.after_tok ?? ""),
      };
    }
  }

  *#slicesFromText(text: string): Generator<TextSlice> {
    let lastBreak = 0;
    for (const { match, context } of this.#matchPotentialEndContexts(text)) {
      if (this.#textContainsSentbreak(context)) {
        yield { start: lastBreak, stop: match.index! + match[0].length };
        const nextTok = match.groups?.next_tok;
        if (nextTok) {
          // Python's match.start("next_tok"): the lookahead matched `\\s+(?<next_tok>\\S+)`,
          // so the next token begins after the maximal whitespace run that follows
          // the punctuation (greedy `\\s+` only ever backtracks to a failure here).
          let i = match.index! + match[0].length;
          while (i < text.length && /\s/.test(text[i]!)) i++;
          lastBreak = i;
        } else {
          // next sentence starts at following punctuation
          lastBreak = match.index! + match[0].length;
        }
      }
    }
    // The last sentence should not contain trailing whitespace.
    yield { start: lastBreak, stop: text.replace(/\s+$/, "").length };
  }

  *#realignBoundaries(text: string, slices: readonly TextSlice[]): Generator<TextSlice> {
    let realign = 0;
    for (const [sentence1, sentence2] of pairIter(slices)) {
      // A Python slice object is always truthy, so `if not sentence2` only fires
      // for the sentinel `None` of the final pair.
      const shifted: TextSlice = { start: sentence1.start + realign, stop: sentence1.stop };
      if (sentence2 === null) {
        if (text.slice(shifted.start, shifted.stop)) yield shifted;
        continue;
      }
      const match = RE_BOUNDARY_REALIGNMENT.exec(text.slice(sentence2.start, sentence2.stop));
      if (match) {
        yield {
          start: shifted.start,
          stop: sentence2.start + match[0].replace(/\s+$/, "").length,
        };
        realign = match.index + match[0].length;
      } else {
        realign = 0;
        if (text.slice(shifted.start, shifted.stop)) yield shifted;
      }
    }
  }
}

/**
 * The shared tokenizer instance. Deterministic (a pure function of the text and
 * the frozen parameters), so one instance serves every check and every response.
 */
const SHARED = new PunktSentenceTokenizer();

/** `instructions_util.count_sentences`: the number of Punkt sentences in `text`. */
export function countSentences(text: string): number {
  return SHARED.tokenize(text).length;
}

/** Exposed for the differential test: the sentence lists themselves. */
export function tokenizeSentences(text: string): readonly string[] {
  return SHARED.tokenize(text);
}

/** The sentence lists, for the word tokenizer's sentence-split step. */
export const countSentencesSentences = tokenizeSentences;
