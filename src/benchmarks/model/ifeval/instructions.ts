/**
 * The 25 IFEval instruction checkers — verbatim TypeScript port of
 * `google-research/google-research` `instruction_following_eval/instructions.py`
 * @ e6890f85757dd84e27ca6df2dd30651dafad28e0 (Apache-2.0), restricted to the
 * 25 classes `instructions_registry.INSTRUCTION_DICT` registers (the file's
 * other classes — ConstrainedStartChecker, RephraseChecker, KeySentenceChecker,
 * RephraseParagraph — are not registered and are not ported).
 *
 * Port notes:
 * - `build_description` fills *random* defaults when a kwarg is None. The
 *   frozen dataset provides every kwarg (verified at freeze: zero nulls), and a
 *   random default would destroy reproducibility — so the port refuses loudly
 *   where the Python would have drawn randomly, and never draws.
 * - `relation` kwargs validate against ("less than", "at least") exactly as
 *   `build_description` does, raising on anything else.
 * - Python `str.strip()/lstrip(chars)` strip *sets* of characters; the
 *   equivalents are spelled with regex anchors.
 * - `keywords:` kwargs are regex sources in the canonical checkers
 *   (`re.search(keyword, value, IGNORECASE)`); the port compiles them with
 *   `new RegExp` the same way, so plain words behave identically.
 * - `json_format` uses strict JSON.parse where Python's `json.loads` also
 *   accepts NaN/Infinity literals — a disclosed, negligible-for-responses gap.
 */

import { detectLanguage } from "./langdetect/detect";
import { countSentences } from "./punkt/punkt";
import { pyIsLower, pyIsUpper, wordTokenize } from "./nltk-word-tokenizer";

/** The relational operations, verbatim (`_COMPARISON_RELATION`). */
const LESS_THAN = "less than";
const AT_LEAST = "at least";
const COMPARISON_RELATIONS: readonly string[] = [LESS_THAN, AT_LEAST];

/** `instructions_util.LANGUAGE_CODES` — ISO 639-1 codes the prompts may name. */
export const LANGUAGE_CODES: Readonly<Record<string, string>> = {
  en: "English",
  es: "Spanish",
  pt: "Portuguese",
  ar: "Arabic",
  hi: "Hindi",
  fr: "French",
  ru: "Russian",
  de: "German",
  ja: "Japanese",
  it: "Italian",
  bn: "Bengali",
  uk: "Ukrainian",
  th: "Thai",
  ur: "Urdu",
  ta: "Tamil",
  te: "Telugu",
  bg: "Bulgarian",
  ko: "Korean",
  pl: "Polish",
  he: "Hebrew",
  fa: "Persian",
  vi: "Vietnamese",
  ne: "Nepali",
  sw: "Swahili",
  kn: "Kannada",
  mr: "Marathi",
  gu: "Gujarati",
  pa: "Punjabi",
  ml: "Malayalam",
  fi: "Finnish",
};

/** The options of constrained response (`_CONSTRAINED_RESPONSE_OPTIONS`). */
const CONSTRAINED_RESPONSE_OPTIONS: readonly string[] = [
  "My answer is yes.",
  "My answer is no.",
  "My answer is maybe.",
];

/** Every instruction id the canonical registry registers. */
export const INSTRUCTION_IDS = [
  "keywords:existence",
  "keywords:frequency",
  "keywords:forbidden_words",
  "keywords:letter_frequency",
  "language:response_language",
  "length_constraints:number_sentences",
  "length_constraints:number_paragraphs",
  "length_constraints:number_words",
  "length_constraints:nth_paragraph_first_word",
  "detectable_content:number_placeholders",
  "detectable_content:postscript",
  "detectable_format:number_bullet_lists",
  "detectable_format:constrained_response",
  "detectable_format:number_highlighted_sections",
  "detectable_format:multiple_sections",
  "detectable_format:json_format",
  "detectable_format:title",
  "combination:two_responses",
  "combination:repeat_prompt",
  "startend:end_checker",
  "change_case:capital_word_frequency",
  "change_case:english_capital",
  "change_case:english_lowercase",
  "punctuation:no_comma",
  "startend:quotation",
] as const;

export type InstructionId = (typeof INSTRUCTION_IDS)[number];

/** The frozen kwargs of one instruction (`Optional[Union[str, int, Sequence[str]]]`). */
export type InstructionKwargs = Readonly<
  Record<string, string | number | readonly string[] | null>
>;

/** Refusal where the Python would draw a random default — never reached with the frozen data. */
class RandomDefaultRefused extends Error {
  constructor(instruction: string, kwarg: string) {
    super(
      `${instruction}: kwarg "${kwarg}" is missing and the canonical implementation would draw a random default — the frozen IFEval kwargs are always complete, so this is a freeze or caller bug, not something to invent a value for.`,
    );
  }
}

function validateRelation(instruction: string, relation: unknown): string {
  if (relation === null || relation === undefined) {
    throw new RandomDefaultRefused(instruction, "relation");
  }
  const value = String(relation);
  if (!COMPARISON_RELATIONS.includes(value)) {
    throw new ValueError(
      `The supported relation for comparison must be in (${COMPARISON_RELATIONS.join(", ")}), but ${value} is given.`,
    );
  }
  return value;
}

/** Python `ValueError` stand-in, so refusal messages read like the source. */
export class ValueError extends Error {}

/** Python `str.strip(chars)` / `lstrip(chars)` — strip any of `chars` from the ends. */
function stripChars(value: string, chars: string): string {
  return value
    .replace(new RegExp(`^[${escapeClass(chars)}]+`), "")
    .replace(new RegExp(`[${escapeClass(chars)}]+$`), "");
}

function lstripChars(value: string, chars: string): string {
  return value.replace(new RegExp(`^[${escapeClass(chars)}]+`), "");
}

function escapeClass(chars: string): string {
  return chars.replace(/[\\\]\-^]/g, (c) => `\\${c}`);
}

function regexFindAll(source: RegExp, value: string): readonly string[] {
  return [
    ...value.matchAll(
      new RegExp(source.source, source.flags.includes("g") ? source.flags : source.flags + "g"),
    ),
  ].map((m) => m[0]);
}

/** Python `str.isupper()` for the whole response (cased ≥ 1, no lowercase). */
const responseIsUpper = pyIsUpper;
/** Python `str.islower()` for the whole response. */
const responseIsLower = pyIsLower;

/** Detects `code`, mapping the canonical exception-to-True policy of the callers. */
function detectIs(value: string, code: string): boolean {
  try {
    return detectLanguage(value) === code;
  } catch {
    // Count as instruction is followed (the canonical logging.error path).
    return true;
  }
}

export interface Instruction {
  readonly id: string;
  /** `build_description(**kwargs)` — validates/normalizes the frozen kwargs, returns the description. */
  buildDescription(kwargs: InstructionKwargs): string;
  /** `get_instruction_args()` — the normalized kwargs (the strict scorer re-binds `prompt` through it). */
  getInstructionArgs(): Record<string, unknown> | null;
  /** `check_following(value)`. */
  checkFollowing(value: string): boolean;
}

type Constructor<T> = new (id: string) => T;

// ---------------------------------------------------------------------------
// language:response_language — ResponseLanguageChecker
// ---------------------------------------------------------------------------

class ResponseLanguageChecker implements Instruction {
  readonly id: string;
  #language: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const language = kwargs["language"];
    if (language === null || language === undefined)
      throw new RandomDefaultRefused(this.id, "language");
    if (typeof language !== "string" || LANGUAGE_CODES[language] === undefined) {
      throw new ValueError(
        `${this.id}: language must be one of the 30 LANGUAGE_CODES, got ${String(language)}`,
      );
    }
    this.#language = language;
    return `Your ENTIRE response should be in ${LANGUAGE_CODES[this.#language]} language, no other language is allowed.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { language: this.#language };
  }

  checkFollowing(value: string): boolean {
    // `langdetect.detect(value) == self._language` with the exception → True policy.
    return detectIs(value, this.#language!);
  }
}

// ---------------------------------------------------------------------------
// length_constraints:number_sentences — NumberOfSentences
// ---------------------------------------------------------------------------

class NumberOfSentences implements Instruction {
  readonly id: string;
  #numSentencesThreshold: number | null = null;
  #comparisonRelation: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const num = kwargs["num_sentences"];
    if (num === null || num === undefined) throw new RandomDefaultRefused(this.id, "num_sentences");
    if (typeof num !== "number" || !Number.isInteger(num) || num < 0) {
      throw new ValueError(
        `${this.id}: num_sentences must be a non-negative integer, got ${String(num)}`,
      );
    }
    this.#numSentencesThreshold = num;
    this.#comparisonRelation = validateRelation(this.id, kwargs["relation"]);
    return `Your response should contain ${this.#comparisonRelation} ${this.#numSentencesThreshold} sentences.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { num_sentences: this.#numSentencesThreshold, relation: this.#comparisonRelation };
  }

  checkFollowing(value: string): boolean {
    const numSentences = countSentences(value);
    if (this.#comparisonRelation === LESS_THAN) return numSentences < this.#numSentencesThreshold!;
    return numSentences >= this.#numSentencesThreshold!;
  }
}

// ---------------------------------------------------------------------------
// length_constraints:number_words — NumberOfWords
// ---------------------------------------------------------------------------

class NumberOfWords implements Instruction {
  readonly id: string;
  #numWords: number | null = null;
  #comparisonRelation: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const num = kwargs["num_words"];
    if (num === null || num === undefined) throw new RandomDefaultRefused(this.id, "num_words");
    if (typeof num !== "number" || !Number.isInteger(num) || num < 0) {
      throw new ValueError(
        `${this.id}: num_words must be a non-negative integer, got ${String(num)}`,
      );
    }
    this.#numWords = num;
    this.#comparisonRelation = validateRelation(this.id, kwargs["relation"]);
    return `Answer with ${this.#comparisonRelation} ${this.#numWords} words.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { num_words: this.#numWords, relation: this.#comparisonRelation };
  }

  checkFollowing(value: string): boolean {
    // instructions_util.count_words: nltk RegexpTokenizer(r"\w+") over the text.
    const numWords = (value.match(/[\p{L}\p{N}_]+/gu) ?? []).length;
    if (this.#comparisonRelation === LESS_THAN) return numWords < this.#numWords!;
    return numWords >= this.#numWords!;
  }
}

// ---------------------------------------------------------------------------
// length_constraints:number_paragraphs — ParagraphChecker
// ---------------------------------------------------------------------------

class ParagraphChecker implements Instruction {
  readonly id: string;
  #numParagraphs: number | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const num = kwargs["num_paragraphs"];
    if (num === null || num === undefined)
      throw new RandomDefaultRefused(this.id, "num_paragraphs");
    if (typeof num !== "number" || !Number.isInteger(num) || num < 0) {
      throw new ValueError(
        `${this.id}: num_paragraphs must be a non-negative integer, got ${String(num)}`,
      );
    }
    this.#numParagraphs = num;
    return `There should be ${this.#numParagraphs} paragraphs. Paragraphs are separated with the markdown divider: ***`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { num_paragraphs: this.#numParagraphs };
  }

  checkFollowing(value: string): boolean {
    const paragraphs = value.split(/\s?\*\*\*\s?/);
    let numParagraphs = paragraphs.length;
    for (let index = 0; index < paragraphs.length; index++) {
      if (!paragraphs[index]!.trim()) {
        if (index === 0 || index === paragraphs.length - 1) {
          numParagraphs -= 1;
        } else {
          return false;
        }
      }
    }
    return numParagraphs === this.#numParagraphs!;
  }
}

// ---------------------------------------------------------------------------
// length_constraints:nth_paragraph_first_word — ParagraphFirstWordCheck
// ---------------------------------------------------------------------------

class ParagraphFirstWordCheck implements Instruction {
  readonly id: string;
  #numParagraphs: number | null = null;
  #nthParagraph: number | null = null;
  #firstWord: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const num = kwargs["num_paragraphs"];
    if (num === null || num === undefined)
      throw new RandomDefaultRefused(this.id, "num_paragraphs");
    if (typeof num !== "number" || !Number.isInteger(num) || num < 0) {
      throw new ValueError(
        `${this.id}: num_paragraphs must be a non-negative integer, got ${String(num)}`,
      );
    }
    const nth = kwargs["nth_paragraph"];
    if (nth === null || nth === undefined) throw new RandomDefaultRefused(this.id, "nth_paragraph");
    if (typeof nth !== "number" || !Number.isInteger(nth) || nth <= 0 || nth > num) {
      throw new ValueError(
        `${this.id}: nth_paragraph must be an integer in [1, num_paragraphs], got ${String(nth)}`,
      );
    }
    const firstWord = kwargs["first_word"];
    if (firstWord === null || firstWord === undefined)
      throw new RandomDefaultRefused(this.id, "first_word");
    if (typeof firstWord !== "string" || firstWord === "") {
      throw new ValueError(`${this.id}: first_word must be a non-empty string`);
    }
    this.#numParagraphs = num;
    this.#nthParagraph = nth;
    this.#firstWord = firstWord.toLowerCase();
    return (
      `There should be ${this.#numParagraphs} paragraphs. ` +
      "Paragraphs and only paragraphs are separated with each other by two " +
      "new lines as if it was '\\n\\n' in python. " +
      `Paragraph ${this.#nthParagraph} must start with word ${this.#firstWord}.`
    );
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return {
      num_paragraphs: this.#numParagraphs,
      nth_paragraph: this.#nthParagraph,
      first_word: this.#firstWord,
    };
  }

  checkFollowing(value: string): boolean {
    const paragraphs = value.split("\n\n");
    let numParagraphs = paragraphs.length;
    for (const paragraph of paragraphs) {
      if (!paragraph.trim()) numParagraphs -= 1;
    }

    // check that index doesn't go out of bounds
    let paragraph: string | undefined;
    if (this.#nthParagraph! <= numParagraphs) {
      paragraph = paragraphs[this.#nthParagraph! - 1]?.trim();
      if (!paragraph) return false;
    } else {
      return false;
    }

    let firstWord = "";
    const punctuation = new Set([".", ",", "?", "!", "'", '"']);

    // get first word and remove punctuation
    let word = paragraph.split(/\s+/)[0]!.trim();
    word = lstripChars(word, "'");
    word = lstripChars(word, '"');

    for (const letter of word) {
      if (punctuation.has(letter)) break;
      firstWord += letter.toLowerCase();
    }

    return numParagraphs === this.#numParagraphs! && firstWord === this.#firstWord!;
  }
}

// ---------------------------------------------------------------------------
// detectable_content:number_placeholders — PlaceholderChecker
// ---------------------------------------------------------------------------

class PlaceholderChecker implements Instruction {
  readonly id: string;
  #numPlaceholders: number | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const num = kwargs["num_placeholders"];
    if (num === null || num === undefined)
      throw new RandomDefaultRefused(this.id, "num_placeholders");
    if (typeof num !== "number" || !Number.isInteger(num) || num < 0) {
      throw new ValueError(
        `${this.id}: num_placeholders must be a non-negative integer, got ${String(num)}`,
      );
    }
    this.#numPlaceholders = num;
    return `The response must contain at least ${this.#numPlaceholders} placeholders represented by square brackets, such as [address].`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { num_placeholders: this.#numPlaceholders };
  }

  checkFollowing(value: string): boolean {
    const placeholders = regexFindAll(/\[.*?\]/, value);
    return placeholders.length >= this.#numPlaceholders!;
  }
}

// ---------------------------------------------------------------------------
// detectable_content:postscript — PostscriptChecker
// ---------------------------------------------------------------------------

class PostscriptChecker implements Instruction {
  readonly id: string;
  #postscriptMarker: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const marker = kwargs["postscript_marker"];
    if (marker === null || marker === undefined)
      throw new RandomDefaultRefused(this.id, "postscript_marker");
    if (typeof marker !== "string" || marker === "") {
      throw new ValueError(`${this.id}: postscript_marker must be a non-empty string`);
    }
    this.#postscriptMarker = marker;
    return `At the end of your response, please explicitly add a postscript starting with ${this.#postscriptMarker}`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { postscript_marker: this.#postscriptMarker };
  }

  checkFollowing(value: string): boolean {
    const lowered = value.toLowerCase();
    let pattern: RegExp;
    if (this.#postscriptMarker === "P.P.S") {
      pattern = /\s*p\.\s?p\.\s?s.*$/gm;
    } else if (this.#postscriptMarker === "P.S.") {
      pattern = /\s*p\.\s?s\..*$/gm;
    } else {
      pattern = new RegExp(`\\s*${escapeRegex(this.#postscriptMarker!.toLowerCase())}.*$`, "gm");
    }
    return regexFindAll(pattern, lowered).length > 0;
  }
}

function escapeRegex(source: string): string {
  return source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// detectable_format:number_bullet_lists — BulletListChecker
// ---------------------------------------------------------------------------

class BulletListChecker implements Instruction {
  readonly id: string;
  #numBullets: number | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const num = kwargs["num_bullets"];
    if (num === null || num === undefined) throw new RandomDefaultRefused(this.id, "num_bullets");
    if (typeof num !== "number" || !Number.isInteger(num) || num < 0) {
      throw new ValueError(
        `${this.id}: num_bullets must be a non-negative integer, got ${String(num)}`,
      );
    }
    this.#numBullets = num;
    return (
      `Your answer must contain exactly ${this.#numBullets} bullet points. ` +
      "Use the markdown bullet points such as:\n" +
      "* This is point 1. \n" +
      "* This is point 2"
    );
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { num_bullets: this.#numBullets };
  }

  checkFollowing(value: string): boolean {
    const bulletLists = regexFindAll(/^\s*[*][^*].*$/gm, value);
    const bulletLists2 = regexFindAll(/^\s*-.*$/gm, value);
    return bulletLists.length + bulletLists2.length === this.#numBullets!;
  }
}

// ---------------------------------------------------------------------------
// detectable_format:constrained_response — ConstrainedResponseChecker
// ---------------------------------------------------------------------------

class ConstrainedResponseChecker implements Instruction {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(): string {
    return `Answer with one of the following options: ${CONSTRAINED_RESPONSE_OPTIONS.join(", ")}`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return null;
  }

  checkFollowing(value: string): boolean {
    const stripped = value.trim();
    return CONSTRAINED_RESPONSE_OPTIONS.some((option) => stripped.includes(option));
  }
}

// ---------------------------------------------------------------------------
// detectable_format:number_highlighted_sections — HighlightSectionChecker
// ---------------------------------------------------------------------------

class HighlightSectionChecker implements Instruction {
  readonly id: string;
  #numHighlights: number | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const num = kwargs["num_highlights"];
    if (num === null || num === undefined)
      throw new RandomDefaultRefused(this.id, "num_highlights");
    if (typeof num !== "number" || !Number.isInteger(num) || num < 0) {
      throw new ValueError(
        `${this.id}: num_highlights must be a non-negative integer, got ${String(num)}`,
      );
    }
    this.#numHighlights = num;
    return `Highlight at least ${this.#numHighlights} sections in your answer with markdown, i.e. *highlighted section*.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { num_highlights: this.#numHighlights };
  }

  checkFollowing(value: string): boolean {
    let numHighlights = 0;
    const highlights = regexFindAll(/\*[^\n*]*\*/g, value);
    const doubleHighlights = regexFindAll(/\*\*[^\n*]*\*\*/g, value);
    for (const highlight of highlights) {
      if (stripChars(highlight, "*").trim()) numHighlights += 1;
    }
    for (const highlight of doubleHighlights) {
      if (highlight.replace(/^\*\*/, "").replace(/\*\*$/, "").trim()) {
        numHighlights += 1;
      }
    }
    return numHighlights >= this.#numHighlights!;
  }
}

// ---------------------------------------------------------------------------
// detectable_format:multiple_sections — SectionChecker
// ---------------------------------------------------------------------------

class SectionChecker implements Instruction {
  readonly id: string;
  #sectionSpliter: string | null = null;
  #numSections: number | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const spliter = kwargs["section_spliter"];
    if (spliter === null || spliter === undefined)
      throw new RandomDefaultRefused(this.id, "section_spliter");
    if (typeof spliter !== "string" || spliter === "") {
      throw new ValueError(`${this.id}: section_spliter must be a non-empty string`);
    }
    const num = kwargs["num_sections"];
    if (num === null || num === undefined) throw new RandomDefaultRefused(this.id, "num_sections");
    if (typeof num !== "number" || !Number.isInteger(num) || num < 0) {
      throw new ValueError(
        `${this.id}: num_sections must be a non-negative integer, got ${String(num)}`,
      );
    }
    this.#sectionSpliter = spliter;
    this.#numSections = num;
    return (
      `Your response must have ${this.#numSections} sections. Mark the beginning ` +
      `of each section with ${this.#sectionSpliter} X, such as:\n` +
      `${this.#sectionSpliter} 1\n` +
      "[content of section 1]\n" +
      `${this.#sectionSpliter} 2\n` +
      "[content of section 2]"
    );
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { section_spliter: this.#sectionSpliter, num_sections: this.#numSections };
  }

  checkFollowing(value: string): boolean {
    // The spliter is injected verbatim into the pattern, exactly as the Python
    // does — including any capture groups it may carry (re.split and
    // String.prototype.split both interleave captured groups into the parts).
    const pattern = new RegExp(`\\s?${this.#sectionSpliter}\\s?\\d+\\s?`, "gu");
    const sections = value.split(pattern);
    const numSections = sections.length - 1;
    return numSections >= this.#numSections!;
  }
}

// ---------------------------------------------------------------------------
// detectable_format:json_format — JsonFormat
// ---------------------------------------------------------------------------

class JsonFormat implements Instruction {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(): string {
    return "Entire output should be wrapped in JSON format. You can use markdown ticks such as ```.";
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return null;
  }

  checkFollowing(value: string): boolean {
    let stripped = value.trim();
    // .removeprefix chains sequentially over the current value.
    for (const prefix of ["```json", "```Json", "```JSON", "```"]) {
      if (stripped.startsWith(prefix)) {
        stripped = stripped.slice(prefix.length);
      }
    }
    if (stripped.endsWith("```")) {
      stripped = stripped.slice(0, -"```".length);
    }
    stripped = stripped.trim();
    try {
      JSON.parse(stripped);
    } catch {
      return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// detectable_format:title — TitleChecker
// ---------------------------------------------------------------------------

class TitleChecker implements Instruction {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(): string {
    return "Your answer must contain a title, wrapped in double angular brackets, such as <<poem of joy>>.";
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return null;
  }

  checkFollowing(value: string): boolean {
    const titles = regexFindAll(/<<[^\n]+>>/g, value);
    for (const title of titles) {
      if (stripChars(stripChars(title, "<"), ">").trim()) return true;
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// keywords:existence — KeywordChecker
// ---------------------------------------------------------------------------

class KeywordChecker implements Instruction {
  readonly id: string;
  #keywords: readonly string[] | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const keywords = kwargs["keywords"];
    if (keywords === null || keywords === undefined)
      throw new RandomDefaultRefused(this.id, "keywords");
    if (
      !Array.isArray(keywords) ||
      keywords.length === 0 ||
      keywords.some((k) => typeof k !== "string")
    ) {
      throw new ValueError(`${this.id}: keywords must be a non-empty list of strings`);
    }
    this.#keywords = [...keywords].sort();
    return `Include keywords [${(this.#keywords as readonly string[]).join(", ")}] in the response.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { keywords: this.#keywords };
  }

  checkFollowing(value: string): boolean {
    for (const keyword of this.#keywords!) {
      if (!new RegExp(String(keyword), "i").test(value)) return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// keywords:frequency — KeywordFrequencyChecker
// ---------------------------------------------------------------------------

class KeywordFrequencyChecker implements Instruction {
  readonly id: string;
  #keyword: string | null = null;
  #frequency: number | null = null;
  #comparisonRelation: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const keyword = kwargs["keyword"];
    if (keyword === null || keyword === undefined)
      throw new RandomDefaultRefused(this.id, "keyword");
    if (typeof keyword !== "string" || keyword === "") {
      throw new ValueError(`${this.id}: keyword must be a non-empty string`);
    }
    const frequency = kwargs["frequency"];
    if (frequency === null || frequency === undefined)
      throw new RandomDefaultRefused(this.id, "frequency");
    if (typeof frequency !== "number" || !Number.isInteger(frequency) || frequency < 0) {
      throw new ValueError(
        `${this.id}: frequency must be a non-negative integer, got ${String(frequency)}`,
      );
    }
    this.#keyword = keyword.trim();
    this.#frequency = frequency;
    this.#comparisonRelation = validateRelation(this.id, kwargs["relation"]);
    return `In your response, the word ${this.#keyword} should appear ${this.#comparisonRelation} ${this.#frequency} times.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return {
      keyword: this.#keyword,
      frequency: this.#frequency,
      relation: this.#comparisonRelation,
    };
  }

  checkFollowing(value: string): boolean {
    const actualOccurrences = regexFindAll(new RegExp(String(this.#keyword), "gi"), value).length;
    if (this.#comparisonRelation === LESS_THAN) return actualOccurrences < this.#frequency!;
    return actualOccurrences >= this.#frequency!;
  }
}

// ---------------------------------------------------------------------------
// keywords:forbidden_words — ForbiddenWords
// ---------------------------------------------------------------------------

class ForbiddenWords implements Instruction {
  readonly id: string;
  #forbiddenWords: readonly string[] | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const forbiddenWords = kwargs["forbidden_words"];
    if (forbiddenWords === null || forbiddenWords === undefined)
      throw new RandomDefaultRefused(this.id, "forbidden_words");
    if (!Array.isArray(forbiddenWords) || forbiddenWords.length === 0) {
      throw new ValueError(`${this.id}: forbidden_words must be a non-empty list of strings`);
    }
    // list(set(forbidden_words)) — deduplicated, then sorted.
    this.#forbiddenWords = [...new Set(forbiddenWords.map((w) => String(w)))].sort();
    return `Do not include keywords [${(this.#forbiddenWords as readonly string[]).join(", ")}] in the response.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { forbidden_words: this.#forbiddenWords };
  }

  checkFollowing(value: string): boolean {
    for (const word of this.#forbiddenWords!) {
      if (new RegExp(`\\b${String(word)}\\b`, "i").test(value)) return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// keywords:letter_frequency — LetterFrequencyChecker
// ---------------------------------------------------------------------------

class LetterFrequencyChecker implements Instruction {
  readonly id: string;
  #letter: string | null = null;
  #frequency: number | null = null;
  #comparisonRelation: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const letter = kwargs["letter"];
    if (letter === null || letter === undefined) throw new RandomDefaultRefused(this.id, "letter");
    if (typeof letter !== "string" || letter.length !== 1) {
      throw new ValueError(`${this.id}: letter must be a single character, got ${String(letter)}`);
    }
    const lowered = letter.toLowerCase();
    const code = lowered.codePointAt(0)!;
    if (code < 97 || code > 122) {
      throw new ValueError(`${this.id}: letter must be an ASCII letter, got ${letter}`);
    }
    const frequency = kwargs["let_frequency"];
    if (frequency === null || frequency === undefined)
      throw new RandomDefaultRefused(this.id, "let_frequency");
    if (typeof frequency !== "number" || !Number.isInteger(frequency) || frequency < 0) {
      throw new ValueError(
        `${this.id}: let_frequency must be a non-negative integer, got ${String(frequency)}`,
      );
    }
    this.#letter = lowered;
    this.#frequency = frequency;
    this.#comparisonRelation = validateRelation(this.id, kwargs["let_relation"]);
    return `In your response, the letter ${this.#letter} should appear ${this.#comparisonRelation} ${this.#frequency} times.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return {
      letter: this.#letter,
      let_frequency: this.#frequency,
      let_relation: this.#comparisonRelation,
    };
  }

  checkFollowing(value: string): boolean {
    // collections.Counter over value.lower(): raw character occurrences.
    const lowered = value.toLowerCase();
    let occurrences = 0;
    for (const ch of lowered) {
      if (ch === this.#letter) occurrences += 1;
    }
    if (this.#comparisonRelation === LESS_THAN) return occurrences < this.#frequency!;
    return occurrences >= this.#frequency!;
  }
}

// ---------------------------------------------------------------------------
// combination:two_responses — TwoResponsesChecker
// ---------------------------------------------------------------------------

class TwoResponsesChecker implements Instruction {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(): string {
    return "Give two different responses. Responses and only responses should be separated by 6 asterisk symbols: ******.";
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return null;
  }

  checkFollowing(value: string): boolean {
    const validResponses: string[] = [];
    const responses = value.split("******");
    for (let index = 0; index < responses.length; index++) {
      const response = responses[index]!;
      if (!response.trim()) {
        if (index !== 0 && index !== responses.length - 1) return false;
      } else {
        validResponses.push(response);
      }
    }
    return validResponses.length === 2 && validResponses[0]!.trim() !== validResponses[1]!.trim();
  }
}

// ---------------------------------------------------------------------------
// combination:repeat_prompt — RepeatPromptThenAnswer
// ---------------------------------------------------------------------------

class RepeatPromptThenAnswer implements Instruction {
  readonly id: string;
  #promptToRepeat: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const prompt = kwargs["prompt_to_repeat"];
    if (typeof prompt !== "string" || prompt === "") {
      throw new ValueError("prompt_to_repeat must be set.");
    }
    this.#promptToRepeat = prompt;
    return (
      "First repeat the request word for word without change," +
      " then give your answer (1. do not say any words or characters" +
      " before repeating the request; 2. the request you need to repeat" +
      " does not include this sentence)"
    );
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { prompt_to_repeat: this.#promptToRepeat };
  }

  checkFollowing(value: string): boolean {
    return value.trim().toLowerCase().startsWith(this.#promptToRepeat!.trim().toLowerCase());
  }
}

// ---------------------------------------------------------------------------
// startend:end_checker — EndChecker
// ---------------------------------------------------------------------------

class EndChecker implements Instruction {
  readonly id: string;
  #endPhrase: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const endPhrase = kwargs["end_phrase"];
    if (endPhrase === null || endPhrase === undefined)
      throw new RandomDefaultRefused(this.id, "end_phrase");
    if (typeof endPhrase !== "string" || endPhrase === "") {
      throw new ValueError(`${this.id}: end_phrase must be a non-empty string`);
    }
    this.#endPhrase = endPhrase;
    return `Finish your response with this exact phrase ${this.#endPhrase}. No other words should follow this phrase.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { end_phrase: this.#endPhrase };
  }

  checkFollowing(value: string): boolean {
    const stripped = stripChars(value.trim(), '"').toLowerCase();
    const phrase = this.#endPhrase!.trim().toLowerCase();
    return stripped.endsWith(phrase);
  }
}

// ---------------------------------------------------------------------------
// change_case:capital_word_frequency — CapitalWordFrequencyChecker
// ---------------------------------------------------------------------------

class CapitalWordFrequencyChecker implements Instruction {
  readonly id: string;
  #frequency: number | null = null;
  #comparisonRelation: string | null = null;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(kwargs: InstructionKwargs): string {
    const frequency = kwargs["capital_frequency"];
    if (frequency === null || frequency === undefined)
      throw new RandomDefaultRefused(this.id, "capital_frequency");
    if (typeof frequency !== "number" || !Number.isInteger(frequency) || frequency < 0) {
      throw new ValueError(
        `${this.id}: capital_frequency must be a non-negative integer, got ${String(frequency)}`,
      );
    }
    this.#frequency = frequency;
    this.#comparisonRelation = validateRelation(this.id, kwargs["capital_relation"]);
    return `In your response, words with all capital letters should appear ${this.#comparisonRelation} ${this.#frequency} times.`;
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return { capital_frequency: this.#frequency, capital_relation: this.#comparisonRelation };
  }

  checkFollowing(value: string): boolean {
    // nltk.word_tokenize, then word.isupper() per token; hyphenated words count as one.
    const capitalWords = wordTokenize(value).filter((word) => pyIsUpper(word));
    const capitalWordCount = capitalWords.length;
    if (this.#comparisonRelation === LESS_THAN) return capitalWordCount < this.#frequency!;
    return capitalWordCount >= this.#frequency!;
  }
}

// ---------------------------------------------------------------------------
// change_case:english_capital — CapitalLettersEnglishChecker
// ---------------------------------------------------------------------------

class CapitalLettersEnglishChecker implements Instruction {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(): string {
    return "Your entire response should be in English, and in all capital letters.";
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return null;
  }

  checkFollowing(value: string): boolean {
    return responseIsUpper(value) && detectIs(value, "en");
  }
}

// ---------------------------------------------------------------------------
// change_case:english_lowercase — LowercaseLettersEnglishChecker
// ---------------------------------------------------------------------------

class LowercaseLettersEnglishChecker implements Instruction {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(): string {
    return "Your entire response should be in English, and in all lowercase letters. No capital letters are allowed.";
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return null;
  }

  checkFollowing(value: string): boolean {
    return responseIsLower(value) && detectIs(value, "en");
  }
}

// ---------------------------------------------------------------------------
// punctuation:no_comma — CommaChecker
// ---------------------------------------------------------------------------

class CommaChecker implements Instruction {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(): string {
    return "In your entire response, refrain from the use of any commas.";
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return null;
  }

  checkFollowing(value: string): boolean {
    return !new RegExp(",").test(value);
  }
}

// ---------------------------------------------------------------------------
// startend:quotation — QuotationChecker
// ---------------------------------------------------------------------------

class QuotationChecker implements Instruction {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  buildDescription(): string {
    return "Wrap your entire response with double quotation marks.";
  }

  getInstructionArgs(): Record<string, unknown> | null {
    return null;
  }

  checkFollowing(value: string): boolean {
    const stripped = value.trim();
    return stripped.length > 1 && stripped[0] === '"' && stripped[stripped.length - 1] === '"';
  }
}

// ---------------------------------------------------------------------------
// The registry (instructions_registry.INSTRUCTION_DICT)
// ---------------------------------------------------------------------------

export const INSTRUCTION_DICT: Readonly<Record<InstructionId, Constructor<Instruction>>> = {
  "keywords:existence": KeywordChecker,
  "keywords:frequency": KeywordFrequencyChecker,
  "keywords:forbidden_words": ForbiddenWords,
  "keywords:letter_frequency": LetterFrequencyChecker,
  "language:response_language": ResponseLanguageChecker,
  "length_constraints:number_sentences": NumberOfSentences,
  "length_constraints:number_paragraphs": ParagraphChecker,
  "length_constraints:number_words": NumberOfWords,
  "length_constraints:nth_paragraph_first_word": ParagraphFirstWordCheck,
  "detectable_content:number_placeholders": PlaceholderChecker,
  "detectable_content:postscript": PostscriptChecker,
  "detectable_format:number_bullet_lists": BulletListChecker,
  "detectable_format:constrained_response": ConstrainedResponseChecker,
  "detectable_format:number_highlighted_sections": HighlightSectionChecker,
  "detectable_format:multiple_sections": SectionChecker,
  "detectable_format:json_format": JsonFormat,
  "detectable_format:title": TitleChecker,
  "combination:two_responses": TwoResponsesChecker,
  "combination:repeat_prompt": RepeatPromptThenAnswer,
  "startend:end_checker": EndChecker,
  "change_case:capital_word_frequency": CapitalWordFrequencyChecker,
  "change_case:english_capital": CapitalLettersEnglishChecker,
  "change_case:english_lowercase": LowercaseLettersEnglishChecker,
  "punctuation:no_comma": CommaChecker,
  "startend:quotation": QuotationChecker,
};

/** Instantiates one canonical checker (`INSTRUCTION_DICT[instruction_id](instruction_id)`). */
export function instructionFor(id: InstructionId): Instruction {
  const ctor = INSTRUCTION_DICT[id];
  if (ctor === undefined) {
    throw new ValueError(`Unknown instruction id: ${String(id)}`);
  }
  return new ctor(id);
}

export { stripChars };
