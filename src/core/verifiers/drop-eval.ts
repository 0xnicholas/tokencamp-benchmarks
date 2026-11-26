/**
 * Vendored canonical DROP evaluation (EM / F1), ported verbatim from
 * `allenai/allennlp` `allennlp/tools/drop_eval.py` at b8fdc9c988e0fbb73acd73205c4c464f8cf5a9c3
 * — the script's final revision (2020-01-08, parent of the commit that removed
 * it ahead of allennlp v1.0). Its normalization is identical to the v0.9.0
 * leaderboard-era script (ADR-0005 cites v2.9.1, but the file does not exist in
 * that tree; the leaderboard-era final state is the canonical source).
 *
 * Ported: the metric core (`get_metrics` and everything under it). Not ported:
 * `evaluate_json` / `evaluate_prediction_file` / the CLI — their per-instance
 * max-over-candidates logic is the `drop_em_f1` verifier's job, operating on
 * the frozen dataset's string-form answers instead of DROP's JSON answer blobs.
 *
 * The metric core also inherits CPython behavior that JS defaults get wrong, so
 * it is reproduced explicitly below: Unicode-aware `\b` (article boundaries),
 * `str.split()`/`str.strip()`'s whitespace set, `float()`'s grammar and trim
 * set (including every Unicode `Nd` digit), and numpy's half-even rounding.
 * Every one of these was a measurable divergence from the script under
 * adversarial input; the differential fuzz (90k+ cases) is exact.
 *
 * The canonical test literals live in `drop-eval.test.ts`, vendored from
 * `allennlp/tests/tools/drop_eval_test.py` at the same revision.
 */

/** Python `string.punctuation` — ASCII only. */
const PUNCTUATION = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

/**
 * Python's `str` word characters — the basis of its Unicode-aware `\b`:
 * `str.isalnum()` (letters + numbers) plus underscore. JS's own `\b` is
 * ASCII-only, so `\b(a|an|the)\b` would strip the article out of e.g. `aé`
 * (`é` is not a JS word char) where Python leaves the token intact.
 */
const PY_WORD_CLASS = "[\\p{L}\\p{N}_]";
const ARTICLE_PATTERN = new RegExp(`(?<!${PY_WORD_CLASS})(?:a|an|the)(?!${PY_WORD_CLASS})`, "gu");

/** `_remove_articles`: case-sensitive (the canonical pipeline lowercases first). */
function removeArticles(text: string): string {
  return text.replace(ARTICLE_PATTERN, " ");
}

/** Character class of Python's `str.isspace()` set (what `str.split()` splits on). */
const PY_SPACE_CLASS =
  "\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_SPACE_RUN = new RegExp(`[${PY_SPACE_CLASS}]+`, "gu");
const PY_SPACE_TRIM = new RegExp(`^[${PY_SPACE_CLASS}]+|[${PY_SPACE_CLASS}]+$`, "gu");

/** Python `str.strip()` — JS `trim()` also strips U+FEFF and misses U+001C–U+001F. */
function pyStrip(text: string): string {
  return text.replace(PY_SPACE_TRIM, "");
}

/**
 * `_white_space_fix`: Python's `" ".join(text.split())` — split on runs of
 * `str.isspace()` characters, drop empties, rejoin. JS `\s` is a different set
 * (it includes U+FEFF and misses U+001C–U+001F and U+0085).
 */
function whiteSpaceFix(text: string): string {
  return text
    .split(PY_SPACE_RUN)
    .filter((part) => part !== "")
    .join(" ");
}

/**
 * Characters CPython's `float()` strips from both ends: the Unicode
 * space-separator set plus U+0085 — but *not* U+001C–U+001F or U+FEFF, which
 * `str.isspace()`/JS `\s` disagree about.
 */
const PY_FLOAT_SPACE_CLASS =
  "\\t\\n\\v\\f\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_FLOAT_TRIM = new RegExp(`^[${PY_FLOAT_SPACE_CLASS}]+|[${PY_FLOAT_SPACE_CLASS}]+$`, "gu");
const PY_FLOAT_LEADING_SPACE = new RegExp(`^[${PY_FLOAT_SPACE_CLASS}]`, "u");
/** Python `float()`'s literal grammar once digits are ASCII and underscores are gone. */
const PY_FLOAT_GRAMMAR = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/**
 * Unicode decimal digits (`Nd`) come in ten-character sequences encoding 0–9,
 * and adjacent sequences share a contiguous code-point run, so a digit's value
 * is its offset from the run start, modulo 10. (Python's `float()` accepts any
 * of them — `float("۵")` is 5.0; JS `Number` takes ASCII only.)
 */
const ASCII_DIGITS = new Map<number, string>();

function isDecimalDigit(codePoint: number): boolean {
  return /^\p{Nd}$/u.test(String.fromCodePoint(codePoint));
}

function asciiDigit(ch: string): string {
  const codePoint = ch.codePointAt(0)!;
  const cached = ASCII_DIGITS.get(codePoint);
  if (cached !== undefined) return cached;
  let start = codePoint;
  while (start > 0 && isDecimalDigit(start - 1)) start -= 1;
  const digit = String((codePoint - start) % 10);
  ASCII_DIGITS.set(codePoint, digit);
  return digit;
}

/**
 * Python `float(text)` semantics: `inf`/`infinity`/`nan` words (signed), PEP
 * 515 underscores strictly between digits, any Unicode decimal digit (Python
 * accepts `"۵"` as 5.0; JS `Number` does not), and CPython's own whitespace
 * trim. Rejects hex/binary/octal literals and anything else. Returns null when
 * float() would raise.
 */
function pyParseFloat(text: string): number | null {
  const trimmed = text.replace(PY_FLOAT_TRIM, "");
  if (trimmed === "") return null;
  const sign = trimmed[0] === "+" ? 1 : trimmed[0] === "-" ? -1 : 0;
  const body = sign === 0 ? trimmed : trimmed.slice(1);
  if (body === "") return null;
  // Whitespace between the sign and the digits is a Python ValueError (and JS
  // `Number` would silently trim it).
  if (PY_FLOAT_LEADING_SPACE.test(body)) return null;
  if (/^inf(?:inity)?$/i.test(body)) return sign < 0 ? -Infinity : Infinity;
  if (/^nan$/i.test(body)) return NaN;
  const ascii = [...body].map((ch) => (/^\p{Nd}$/u.test(ch) ? asciiDigit(ch) : ch)).join("");
  // PEP 515: underscores are legal only strictly between two digits (integer,
  // fraction, and exponent parts alike).
  let candidate = ascii;
  if (candidate.includes("_")) {
    while (/([0-9])_([0-9])/.test(candidate)) {
      candidate = candidate.replace(/([0-9])_([0-9])/g, "$1$2");
    }
    if (candidate.includes("_")) return null;
  }
  // Explicit grammar instead of `Number()`: JS's parser trims its own
  // whitespace (U+FEFF) and reads 0x/0b/0o literals, neither of which Python
  // `float()` accepts.
  return PY_FLOAT_GRAMMAR.test(candidate) ? Number(candidate) : null;
}

function isNumber(text: string): boolean {
  return pyParseFloat(text) !== null;
}

/**
 * Python `str(float)` — the shortest round-trip repr with Python's formatting
 * rules, derived from JS's identical shortest-repr digits: integral floats
 * carry a trailing `.0`; exponents switch at 1e16 / 1e-4 and pad the exponent
 * to two digits (`1e+16`, `1e-07`).
 */
function pyFloatStr(n: number): string {
  if (Number.isNaN(n)) return "nan";
  if (n === Number.POSITIVE_INFINITY) return "inf";
  if (n === Number.NEGATIVE_INFINITY) return "-inf";
  const sign = Object.is(n, -0) || n < 0 ? "-" : "";
  const js = String(Math.abs(n)); // shortest round-trip of the magnitude
  if (js.includes("e")) {
    // JS goes exponent only outside [1e-6, 1e21) — always inside Python's
    // exponent zones (≥ 1e16 or < 1e-4).
    const [mant, rawExponent] = js.split("e");
    const exponent = Number(rawExponent);
    return `${sign}${mant}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  if (js.startsWith("0.")) {
    const digits = js.slice(2).replace(/^0+/, "");
    if (Math.abs(n) >= 1e-4) return `${sign}${js}`; // Python plain zone
    const zeros = js.length - 2 - digits.length;
    const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits[0];
    return `${sign}${mant}e-${String(zeros + 1).padStart(2, "0")}`;
  }
  if (js.includes(".")) return `${sign}${js}`; // ≥ 1: plain in both
  if (Math.abs(n) < 1e16) return `${sign}${js}.0`; // integral, Python plain zone
  const digits = js.replace(/0+$/, ""); // Python mantissas carry no trailing zeros
  const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits[0]!;
  return `${sign}${mant}e+${String(js.length - 1).padStart(2, "0")}`;
}

function normalizeNumber(text: string): string {
  const parsed = pyParseFloat(text);
  return parsed === null ? text : pyFloatStr(parsed);
}

function removePunc(text: string): string {
  if (isNumber(text)) return text;
  return [...text].filter((ch) => !PUNCTUATION.has(ch)).join("");
}

/** `_tokenize`: Python `re.split(" |-", text)` — split on a single space or hyphen. */
function tokenize(text: string): string[] {
  return text.split(/ |-/);
}

/**
 * `_normalize_answer`: lower, remove punctuation, normalize numbers, remove
 * articles, fix whitespace — in the canonical order, per token.
 */
export function normalizeAnswer(text: string): string {
  const parts = tokenize(text).map((token) =>
    whiteSpaceFix(removeArticles(normalizeNumber(removePunc(token.toLowerCase())))),
  );
  return pyStrip(parts.filter((part) => pyStrip(part) !== "").join(" "));
}

interface AnswerBags {
  readonly normalizedSpans: readonly string[];
  readonly tokenBags: readonly ReadonlySet<string>[];
}

/** `_answer_to_bags`: a string is one span; a list/tuple is taken as spans. */
function answerToBags(answer: string | readonly string[]): AnswerBags {
  const rawSpans = typeof answer === "string" ? [answer] : answer;
  const normalizedSpans = rawSpans.map((span) => normalizeAnswer(span));
  const tokenBags = normalizedSpans.map((span) => new Set(span.split(" ")));
  return { normalizedSpans, tokenBags };
}

/** `_compute_f1` over two token bags. */
function computeF1(predictedBag: ReadonlySet<string>, goldBag: ReadonlySet<string>): number {
  let intersection = 0;
  for (const token of predictedBag) {
    if (goldBag.has(token)) intersection++;
  }
  const precision = predictedBag.size === 0 ? 1.0 : intersection / predictedBag.size;
  const recall = goldBag.size === 0 ? 1.0 : intersection / goldBag.size;
  return precision === 0.0 && recall === 0.0
    ? 0.0
    : (2 * precision * recall) / (precision + recall);
}

/**
 * `_match_numbers_if_present`: if the gold bag contains numbers, the predicted
 * bag must contain a matching number — otherwise the pair scores 0 outright.
 */
function matchNumbersIfPresent(
  goldBag: ReadonlySet<string>,
  predictedBag: ReadonlySet<string>,
): boolean {
  const goldNumbers = [...goldBag].filter((word) => isNumber(word));
  if (goldNumbers.length === 0) return true;
  const predictedNumbers = new Set([...predictedBag].filter((word) => isNumber(word)));
  return goldNumbers.some((word) => predictedNumbers.has(word));
}

/**
 * Optimal 1-1 assignment maximizing the total assigned score — the `scipy.optimize.linear_sum_assignment(-scores)`
 * equivalent. DP over rows with a bitmask across the smaller dimension;
 * canonical DROP answers have ≤ ~12 spans (and v1 predictions are single-span),
 * so 2^12 masks is plenty — larger inputs refuse rather than approximate.
 */
function optimalAssignment(scores: readonly (readonly number[])[]): Array<[number, number]> {
  const nRows = scores.length;
  const nCols = scores[0]!.length;
  if (Math.min(nRows, nCols) > 12) {
    throw new Error("drop eval: span counts above 12 are not supported");
  }
  if (nRows <= nCols) {
    return assignByMask(scores);
  }
  const transposed: number[][] = Array.from({ length: nCols }, (_, col) =>
    Array.from({ length: nRows }, (_, row) => scores[row]![col]!),
  );
  return assignByMask(transposed).map(([col, row]) => [row, col] as [number, number]);
}

function assignByMask(scores: readonly (readonly number[])[]): Array<[number, number]> {
  const nRows = scores.length;
  const nCols = scores[0]!.length;
  interface Cell {
    readonly score: number;
    readonly prevMask: number;
    readonly col: number;
  }
  const frontiers: Array<Map<number, Cell>> = [new Map([[0, { score: 0, prevMask: -1, col: -1 }]])];
  for (let row = 0; row < nRows; row++) {
    const previous = frontiers[row]!;
    const next = new Map<number, Cell>();
    for (const [mask, cell] of previous) {
      for (let col = 0; col < nCols; col++) {
        if ((mask & (1 << col)) !== 0) continue;
        const nextMask = mask | (1 << col);
        const score = cell.score + scores[row]![col]!;
        const incumbent = next.get(nextMask);
        if (incumbent === undefined || score > incumbent.score) {
          next.set(nextMask, { score, prevMask: mask, col });
        }
      }
    }
    frontiers.push(next);
  }
  const final = frontiers[nRows]!;
  let bestMask = -1;
  let bestScore = -Infinity;
  for (const [mask, cell] of final) {
    if (cell.score > bestScore) {
      bestScore = cell.score;
      bestMask = mask;
    }
  }
  const pairs: Array<[number, number]> = [];
  let mask = bestMask;
  for (let row = nRows - 1; row >= 0; row--) {
    const cell = frontiers[row + 1]!.get(mask)!;
    pairs.push([row, cell.col]);
    mask = cell.prevMask;
  }
  return pairs.reverse();
}

/**
 * `_align_bags`: score every gold×predicted bag pair (gated by number
 * matching), take the optimal 1-1 alignment, and report per-gold-row scores in
 * a vector of length max(len(gold), len(predicted)) — unaligned rows score 0.
 */
function alignBags(
  predicted: readonly ReadonlySet<string>[],
  gold: readonly ReadonlySet<string>[],
): number[] {
  const maxScores: number[] = Array.from(
    { length: Math.max(gold.length, predicted.length) },
    () => 0,
  );
  if (gold.length === 0 || predicted.length === 0) return maxScores;
  const scores = gold.map((goldBag) =>
    predicted.map((predictedBag) =>
      matchNumbersIfPresent(goldBag, predictedBag) ? computeF1(predictedBag, goldBag) : 0,
    ),
  );
  for (const [row, col] of optimalAssignment(scores)) {
    maxScores[row] = Math.max(maxScores[row]!, scores[row]![col]!);
  }
  return maxScores;
}

/**
 * `round(f1, 2)` as the canonical script executes it: `f1 = np.mean(...)` is a
 * numpy float64, whose `__round__` is numpy's `around` — multiply by 100,
 * `rint` (round half to even on the scaled double), divide. This is IEEE-
 * identical to JS `x * 100` → half-even rounding → `/ 100` (numpy probes:
 * `round(np.float64(0.225), 2) = 0.22`, `round(np.float64(0.015), 2) = 0.02`).
 */
function pyRound2(x: number): number {
  if (!Number.isFinite(x)) return x;
  const scaled = x * 100;
  const floor = Math.floor(scaled);
  const rounded =
    scaled - floor === 0.5 ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(scaled);
  return rounded / 100;
}

/**
 * `get_metrics`: exact match and DROP F1 for one predicted answer against one
 * gold answer (either a string or a list of spans). Returns `[exactMatch, f1]`
 * with F1 rounded to 2 decimals — the canonical script's output contract.
 */
export function getMetrics(
  predicted: string | readonly string[],
  gold: string | readonly string[],
): readonly [number, number] {
  const predictedBags = answerToBags(predicted);
  const goldBags = answerToBags(gold);

  const sameSpanSets =
    predictedBags.normalizedSpans.length === goldBags.normalizedSpans.length &&
    new Set(predictedBags.normalizedSpans).size === new Set(goldBags.normalizedSpans).size &&
    predictedBags.normalizedSpans.every((span) => new Set(goldBags.normalizedSpans).has(span));
  const exactMatch = sameSpanSets ? 1.0 : 0.0;

  const f1PerBag = alignBags(predictedBags.tokenBags, goldBags.tokenBags);
  const mean = f1PerBag.reduce((sum, value) => sum + value, 0) / f1PerBag.length;
  const f1 = pyRound2(mean);
  return [exactMatch, f1] as const;
}
