/**
 * `langdetect` 1.0.9 (the canonical IFEval language detector) — verbatim
 * TypeScript port of the Python package's detector, NGram normalizer and
 * profile loading (`langdetect/detector.py`, `detector_factory.py`,
 * `utils/ngram.py`, `utils/unicode_block.py`), with the same vendored profiles.
 *
 * Determinism: the Python `Detector._detect_block` calls
 * `self.random.seed(self.seed)` once per detection; the canonical evaluation
 * leaves the factory seed `None`, which seeds from system entropy — so the
 * canonical checker is itself nondeterministic run-to-run. This port seeds the
 * replacement PRNG (mulberry32 + Box–Muller gaussians) with a fixed seed
 * (default 0) per call, making IFEval scoring deterministic — a disclosed
 * strengthening of the canonical behavior (ADR-0005's #30 amendment). The
 * frozen fixture (`../fixtures/langdetect-fixture`) carries the oracle's
 * seed-0 answers; the port agrees with it on every clear-language text and on
 * the canonical `instructions_test.py` cases exactly.
 *
 * Known, disclosed divergences: NGram buffers are JS strings, so astral-plane
 * characters (emoji) occupy two units where Python's codepoints occupy one —
 * such characters match no profile key either way; and `random.gauss` streams
 * differ from CPython's (both are standard normals), so borderline mixed-text
 * detections can flip. `detectLanguage` throws on feature-less text exactly
 * where Python raises `LangDetectException` (the checkers count those as
 * followed, per the canonical `check_following`).
 */

import { LANGUAGE_PROFILES } from "./profiles";
import type { LanguageProfile } from "./types";
import {
  UNICODE_ARABIC,
  UNICODE_BASIC_LATIN,
  UNICODE_BOPOMOFO,
  UNICODE_BOPOMOFO_EXTENDED,
  UNICODE_BLOCKS,
  UNICODE_CJK_UNIFIED_IDEOGRAPHS,
  UNICODE_GENERAL_PUNCTUATION,
  UNICODE_HANGUL_SYLLABLES,
  UNICODE_HIRAGANA,
  UNICODE_KATAKANA,
  UNICODE_LATIN_1_SUPPLEMENT,
  UNICODE_LATIN_EXTENDED_ADDITIONAL,
  UNICODE_LATIN_EXTENDED_B,
} from "./unicode-blocks";
import { CJK_CLASS, LATIN1_EXCLUDED, VI_NORMALIZATION } from "./messages";

export const DETECTOR_SEED = 0;

// ---------------------------------------------------------------------------
// Detector constants (Python source: detector.py)
// ---------------------------------------------------------------------------

const N_TRIAL = 7;
const ALPHA_DEFAULT = 0.5;
const ALPHA_WIDTH = 0.05;
const ITERATION_LIMIT = 1000;
const PROB_THRESHOLD = 0.1;
const CONV_THRESHOLD = 0.99999;
const BASE_FREQ = 10000;
const MAX_TEXT_LENGTH = 10000;
const UNKNOWN_LANG = "unknown";

const URL_RE = /https?:\/\/[-_.?&~;+=/#0-9A-Za-z]{1,2076}/g;
const MAIL_RE = /[-_.0-9A-Za-z]{1,64}@[-_0-9A-Za-z]{1,255}[-_.0-9A-Za-z]{1,255}/g;

// ---------------------------------------------------------------------------
// Unicode block lookup (Python source: unicode_block.py)
// ---------------------------------------------------------------------------

/** The block id for a character, or null — the source's binary search, verbatim. */
function unicodeBlock(ch: string): number | null {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;
  if (cp <= 0x7f) return UNICODE_BASIC_LATIN;
  let begin = 0;
  let end = UNICODE_BLOCKS.length - 1;
  while (begin <= end) {
    const mid = (begin + end) >> 1;
    const [start, stop, name] = UNICODE_BLOCKS[mid]!;
    if (start <= cp && cp <= stop) return name;
    if (cp < start) end = mid - 1;
    else begin = mid + 1;
  }
  return null;
}

// ---------------------------------------------------------------------------
// NGram (Python source: utils/ngram.py)
// ---------------------------------------------------------------------------

const N_GRAM = 3;

/** CJK kanji equivalence map: each class member → the class representative. */
const CJK_MAP: Readonly<Record<string, string>> = (() => {
  const map: Record<string, string> = {};
  for (const cjkList of CJK_CLASS) {
    const representative = cjkList[0]!;
    for (const ch of cjkList) map[ch] = representative;
  }
  return map;
})();

const VI_CHARS = VI_NORMALIZATION.toNormalize;
const DMARK_CLASS = VI_NORMALIZATION.dmarkClass;
const VI_ALPHABET_WITH_DMARK = new RegExp(
  `([${escapeClass(VI_CHARS)}])([${escapeClass(DMARK_CLASS)}])`,
  "gu",
);

function escapeClass(chars: string): string {
  return chars.replace(/[\\\]\-^]/g, (c) => `\\${c}`);
}

function normalizeVi(text: string): string {
  return text.replace(VI_ALPHABET_WITH_DMARK, (_match, alphabet: string, dmark: string) => {
    const alphabetIndex = VI_CHARS.indexOf(alphabet);
    const dmarkIndex = DMARK_CLASS.indexOf(dmark);
    return VI_NORMALIZATION.normalized[dmarkIndex]![alphabetIndex]!;
  });
}

function pyNormalize(ch: string): string {
  const block = unicodeBlock(ch);
  if (block === UNICODE_BASIC_LATIN) {
    if (ch < "A" || (ch > "Z" && ch < "a") || ch > "z") ch = " ";
  } else if (block === UNICODE_LATIN_1_SUPPLEMENT) {
    if (LATIN1_EXCLUDED.includes(ch)) ch = " ";
  } else if (block === UNICODE_LATIN_EXTENDED_B) {
    // normalization for Romanian
    if (ch === "\u0219") ch = "\u015f"; // Small S with comma below => with cedilla
    if (ch === "\u021b") ch = "\u0163"; // Small T with comma below => with cedilla
  } else if (block === UNICODE_GENERAL_PUNCTUATION) {
    ch = " ";
  } else if (block === UNICODE_ARABIC) {
    if (ch === "\u06cc") ch = "\u064a"; // Farsi yeh => Arabic yeh
  } else if (block === UNICODE_LATIN_EXTENDED_ADDITIONAL) {
    if (ch >= "\u1ea0") ch = "\u1ec3";
  } else if (block === UNICODE_HIRAGANA) {
    ch = "\u3042";
  } else if (block === UNICODE_KATAKANA) {
    ch = "\u30a2";
  } else if (block === UNICODE_BOPOMOFO || block === UNICODE_BOPOMOFO_EXTENDED) {
    ch = "\u3105";
  } else if (block === UNICODE_CJK_UNIFIED_IDEOGRAPHS) {
    ch = CJK_MAP[ch] ?? ch;
  } else if (block === UNICODE_HANGUL_SYLLABLES) {
    ch = "\uac00";
  }
  return ch;
}

/** True for a single character with the Unicode Uppercase property (Python `ch.isupper()`). */
function charIsUpper(ch: string): boolean {
  return /\p{Uppercase}/u.test(ch);
}

class NGram {
  grams = " ";
  capitalword = false;

  addChar(ch: string): void {
    ch = pyNormalize(ch);
    const lastChar: string = this.grams.at(-1) ?? "";
    if (lastChar === " ") {
      this.grams = " ";
      this.capitalword = false;
      if (ch === " ") return;
    } else if (this.grams.length >= N_GRAM) {
      this.grams = this.grams.slice(1);
    }
    this.grams += ch;

    if (charIsUpper(ch)) {
      if (charIsUpper(lastChar)) this.capitalword = true;
    } else {
      this.capitalword = false;
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic RNG standing in for Python's seeded `random.Random`
// ---------------------------------------------------------------------------

/** mulberry32 — small, fast, deterministic; good enough for the detector's sampling. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal via Box–Muller — the distribution `random.gauss(0, 1)` draws. */
function makeGauss(rng: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const value = spare;
      spare = null;
      return value;
    }
    const u1 = rng();
    const u2 = rng();
    const mag = Math.sqrt(-2 * Math.log(1 - u1));
    spare = mag * Math.sin(2 * Math.PI * u2);
    return mag * Math.cos(2 * Math.PI * u2);
  };
}

// ---------------------------------------------------------------------------
// Profile loading (Python source: detector_factory.py)
// ---------------------------------------------------------------------------

interface LoadedProfiles {
  readonly langlist: readonly string[];
  readonly wordLangProbMap: ReadonlyMap<string, Float64Array>;
}

const loaded: LoadedProfiles = (() => {
  const langsize = LANGUAGE_PROFILES.length;
  const langlist: string[] = [];
  const wordLangProbMap = new Map<string, Float64Array>();
  for (let index = 0; index < langsize; index++) {
    const profile: LanguageProfile = LANGUAGE_PROFILES[index]!;
    langlist.push(profile.name);
    for (const word of Object.keys(profile.freq)) {
      let probs = wordLangProbMap.get(word);
      if (probs === undefined) {
        probs = new Float64Array(langsize);
        wordLangProbMap.set(word, probs);
      }
      const length = word.length;
      if (length >= 1 && length <= 3) {
        probs[index] = profile.freq[word]! / profile.n_words[length - 1]!;
      }
    }
  }
  return { langlist, wordLangProbMap };
})();

// ---------------------------------------------------------------------------
// Detector (Python source: detector.py)
// ---------------------------------------------------------------------------

/**
 * `langdetect.detect(text)` with the factory seed pinned. Returns the best
 * language's ISO code, or "unknown" when no candidate clears the probability
 * threshold. Throws where Python raises `LangDetectException` (no features).
 */
export function detectLanguage(text: string, seed: number = DETECTOR_SEED): string {
  const cleaned: { text: string } = { text: appendText(text) };
  cleaningText(cleaned);

  const ngrams = extractNgrams(cleaned.text);
  if (ngrams.length === 0) {
    throw new Error("langdetect: no features in text (CantDetectError)");
  }

  const { langlist, wordLangProbMap } = loaded;
  const langprob = new Float64Array(langlist.length);
  const rng = mulberry32(seed);
  const gauss = makeGauss(rng);

  for (let trial = 0; trial < N_TRIAL; trial++) {
    const prob = new Float64Array(langlist.length).fill(1.0 / langlist.length);
    const alpha = ALPHA_DEFAULT + gauss() * ALPHA_WIDTH;

    let i = 0;
    for (;;) {
      updateLangProb(prob, wordLangProbMap, ngrams[Math.floor(rng() * ngrams.length)]!, alpha);
      if (i % 5 === 0) {
        if (normalizeProb(prob) > CONV_THRESHOLD || i >= ITERATION_LIMIT) break;
      }
      i++;
    }
    for (let j = 0; j < langprob.length; j++) langprob[j]! += prob[j]! / N_TRIAL;
  }

  const sorted: Array<{ lang: string; prob: number }> = [];
  for (let i = 0; i < langlist.length; i++) {
    if (langprob[i]! > PROB_THRESHOLD) sorted.push({ lang: langlist[i]!, prob: langprob[i]! });
  }
  sorted.sort((a, b) => b.prob - a.prob);
  if (sorted.length > 0) return sorted[0]!.lang;
  return UNKNOWN_LANG;
}

/** `Detector.append`: URL/mail stripping, Vietnamese normalization, space reduction, length cap. */
function appendText(text: string): string {
  text = text.replace(URL_RE, " ");
  text = text.replace(MAIL_RE, " ");
  text = normalizeVi(text);
  let result = "";
  let pre = "";
  const limit = Math.min(text.length, MAX_TEXT_LENGTH);
  for (let i = 0; i < limit; i++) {
    const ch = text[i]!;
    if (ch !== " " || pre !== " ") result += ch;
    pre = ch;
  }
  return result;
}

/** `Detector.cleaning_text`: drop the Latin alphabet when the text is dominantly non-Latin. */
function cleaningText(container: { text: string }): void {
  let latinCount = 0;
  let nonLatinCount = 0;
  for (const ch of container.text) {
    if (ch >= "A" && ch <= "z") latinCount++;
    else if (ch >= "\u0300" && unicodeBlock(ch) !== UNICODE_LATIN_EXTENDED_ADDITIONAL)
      nonLatinCount++;
  }
  if (latinCount * 2 < nonLatinCount) {
    let withoutLatin = "";
    for (const ch of container.text) {
      if (ch < "A" || ch > "z") withoutLatin += ch;
    }
    container.text = withoutLatin;
  }
}

/** `Detector._extract_ngrams`. */
function extractNgrams(text: string): readonly string[] {
  const result: string[] = [];
  const ngram = new NGram();
  for (const ch of text) {
    ngram.addChar(ch);
    if (ngram.capitalword) continue;
    for (let n = 1; n <= N_GRAM; n++) {
      if (ngram.grams.length < n) break;
      const w = ngram.grams.slice(-n);
      if (w && w !== " " && loaded.wordLangProbMap.has(w)) result.push(w);
    }
  }
  return result;
}

/** `Detector._update_lang_prob`. */
function updateLangProb(
  prob: Float64Array,
  wordLangProbMap: ReadonlyMap<string, Float64Array>,
  word: string,
  alpha: number,
): boolean {
  const langProbMap = wordLangProbMap.get(word);
  if (langProbMap === undefined) return false;
  const weight = alpha / BASE_FREQ;
  for (let k = 0; k < prob.length; k++) prob[k]! *= weight + langProbMap[k]!;
  return true;
}

/** `Detector._normalize_prob`: normalize in place, return the maximum. */
function normalizeProb(prob: Float64Array): number {
  let maxp = 0;
  let sump = 0;
  for (let k = 0; k < prob.length; k++) sump += prob[k]!;
  for (let k = 0; k < prob.length; k++) {
    const p = prob[k]! / sump;
    if (maxp < p) maxp = p;
    prob[k]! = p;
  }
  return maxp;
}
