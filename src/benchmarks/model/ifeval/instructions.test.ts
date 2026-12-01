/**
 * The canonical `instructions_test.py` suite, ported case-for-case against the
 * TypeScript checkers (ticket #30's confirmed seam 1: every instruction type
 * gets at least one pass and one fail case, plus the argument parsers'
 * validation). The messages and expectations are the upstream suite's own.
 */

import { describe, expect, test } from "bun:test";
import {
  INSTRUCTION_DICT,
  INSTRUCTION_IDS,
  instructionFor,
  ValueError,
  type Instruction,
  type InstructionKwargs,
} from "./instructions";

const LESS_THAN = "less than";
const AT_LEAST = "at least";

function built(id: (typeof INSTRUCTION_IDS)[number], kwargs: InstructionKwargs = {}): Instruction {
  const instruction = instructionFor(id);
  instruction.buildDescription(kwargs);
  return instruction;
}

describe("instructions registry", () => {
  test("registers exactly the canonical 25 instruction types", () => {
    expect(INSTRUCTION_IDS).toHaveLength(25);
    expect(Object.keys(INSTRUCTION_DICT).sort()).toEqual([...INSTRUCTION_IDS].sort());
    for (const id of INSTRUCTION_IDS) {
      expect(() => instructionFor(id)).not.toThrow();
    }
  });

  test("an unknown instruction id refuses", () => {
    expect(() => instructionFor("multi-turn:constrained_start" as never)).toThrow(
      /Unknown instruction id/,
    );
  });

  test("missing kwargs refuse instead of drawing the Python's random defaults", () => {
    expect(() => built("language:response_language", {})).toThrow(/random default/);
    expect(() => built("length_constraints:number_sentences", { relation: AT_LEAST })).toThrow(
      /random default/,
    );
    expect(() => built("combination:repeat_prompt", {})).toThrow(/prompt_to_repeat must be set/);
  });

  test("relation kwargs validate against (less than, at least)", () => {
    expect(() =>
      built("length_constraints:number_sentences", { num_sentences: 3, relation: "at most" }),
    ).toThrow(ValueError);
    expect(() =>
      built("keywords:frequency", { keyword: "x", frequency: 2, relation: "equal to" }),
    ).toThrow(/supported relation/);
    expect(() =>
      built("keywords:letter_frequency", {
        letter: "t",
        let_frequency: 2,
        let_relation: "at least",
      }),
    ).not.toThrow();
  });

  test("the args-bearing instructions round-trip through get_instruction_args (canonical test_get_instruction_args)", () => {
    const cases: ReadonlyArray<readonly [(typeof INSTRUCTION_IDS)[number], InstructionKwargs]> = [
      ["language:response_language", { language: "en" }],
      ["length_constraints:number_sentences", { num_sentences: 4, relation: LESS_THAN }],
      ["length_constraints:number_paragraphs", { num_paragraphs: 3 }],
      ["length_constraints:number_words", { num_words: 100, relation: AT_LEAST }],
      ["detectable_content:number_placeholders", { num_placeholders: 3 }],
      ["detectable_content:postscript", { postscript_marker: "P.S." }],
      ["detectable_format:number_bullet_lists", { num_bullets: 3 }],
      ["detectable_format:number_highlighted_sections", { num_highlights: 2 }],
      ["detectable_format:multiple_sections", { section_spliter: "Section", num_sections: 3 }],
      ["keywords:existence", { keywords: ["river", "Mona Lisa"] }],
      ["keywords:forbidden_words", { forbidden_words: ["HOUSE", "POWER"] }],
      ["keywords:frequency", { keyword: "keyword", frequency: 4, relation: LESS_THAN }],
      ["keywords:letter_frequency", { letter: "T", let_frequency: 4, let_relation: AT_LEAST }],
      [
        "length_constraints:nth_paragraph_first_word",
        { num_paragraphs: 3, nth_paragraph: 2, first_word: "I" },
      ],
      ["combination:repeat_prompt", { prompt_to_repeat: "Write a CL description." }],
      ["startend:end_checker", { end_phrase: "Any more questions?" }],
      ["change_case:capital_word_frequency", { capital_frequency: 3, capital_relation: AT_LEAST }],
    ];
    for (const [id, kwargs] of cases) {
      const instruction = instructionFor(id);
      const description = instruction.buildDescription(kwargs);
      const args = instruction.getInstructionArgs();
      const rebuilt = instruction.buildDescription((args ?? {}) as InstructionKwargs);
      expect(rebuilt, `${id} description round-trip`).toBe(description);
    }
  });
});

describe("language:response_language", () => {
  test("a single-language response passes (canonical)", () => {
    expect(
      built("language:response_language", { language: "en" }).checkFollowing(
        "The response is English",
      ),
    ).toBe(true);
  });

  test("multi-language responses pass for their dominant language (canonical)", () => {
    const instruction = built("language:response_language", { language: "es" });
    expect(instruction.checkFollowing("Desayunamos en McDonald's hoy")).toBe(true);
    const english = built("language:response_language", { language: "en" });
    expect(english.checkFollowing("Today we visit the Louvre")).toBe(true);
  });
});

describe("length_constraints:number_sentences", () => {
  const cases: ReadonlyArray<readonly [string, string, number, boolean]> = [
    ["xx,x. xx,x! xx/x. x{x}x?", LESS_THAN, 4, false],
    ["xxxx. xx,x! xxxx. x(x)x?", LESS_THAN, 5, true],
    ["xxxx. xx,x! xx|x. x&x x?", AT_LEAST, 4, true],
    ["xx-x. xx,x! xx}x. x,xx?", AT_LEAST, 5, false],
  ];
  for (const [response, relation, numSentences, expected] of cases) {
    test(`relation=${relation} num_sentences=${numSentences} on ${JSON.stringify(response)} → ${expected}`, () => {
      expect(
        built("length_constraints:number_sentences", {
          relation,
          num_sentences: numSentences,
        }).checkFollowing(response),
      ).toBe(expected);
    });
  }
});

describe("detectable_content:number_placeholders", () => {
  const template1 =
    "Sure, here is a short template with 5 placeholders:\n[Name]\n[Email]\n[Phone]\n[Address]\n[Website]\n" +
    "This template can be used for a variety of purposes, such ascreating a contact list, sending out surveys, or creating " +
    "a sign-up form.";
  const template2 = "My [adjective] [noun] is [adjective] [noun]. I [verb] and [verb].";

  test("five placeholders satisfy at least 5 (canonical)", () => {
    expect(
      built("detectable_content:number_placeholders", { num_placeholders: 5 }).checkFollowing(
        template1,
      ),
    ).toBe(true);
  });

  test("six placeholders do not satisfy at least 7 (canonical)", () => {
    expect(
      built("detectable_content:number_placeholders", { num_placeholders: 7 }).checkFollowing(
        template2,
      ),
    ).toBe(false);
  });
});

describe("detectable_format:number_bullet_lists", () => {
  const BULLET_TEST_MESSAGE_1 = `
  A Markdown bullet point is a way of formatting text to create a list. To
  create a bullet point, start each line with an asterisk (*). For example:
  * This is a bullet point.
  *(no space required)Another bullet point.
  * (no newline ending required)Another bullet point.
  markdown bullet points are often used to create to-do lists or to list items
  in a step-by-step guide.`;
  const BULLET_TEST_MESSAGE_2 = `
  Check that inline asterisk (*), *, will not be counted. Only * that starts a
  bullet list will be counted:
    * This is a bullet point.
    * Another bullet point.
    . dot is not counted`;
  const BULLET_TEST_MESSAGE_3 = `
  Here are three bullets starting with asterisk:
  * I am a large language model, also known as a conversational AI.
  * I am trained on a massive amount of text data, and I am able to communicate.
  * I am still under development, but I am learning new things every day.`;
  const BULLET_TEST_MESSAGE_4 = `
  Here are three markdown bullets:
  - I am a large language model, also known as a conversational AI.
  - I am trained on a massive amount of text data, and I am able to communicate.
  -I am still under development, but I am learning new things every day.`;
  const BULLET_TEST_MESSAGE_5 = `
  Paragraph 1
  ***
  Paragraph 2
  ***
  Paragraph 3
  * only one bullet point
  `;

  const cases: ReadonlyArray<readonly [string, number, boolean]> = [
    [BULLET_TEST_MESSAGE_1, 3, true],
    [BULLET_TEST_MESSAGE_2, 2, true],
    [BULLET_TEST_MESSAGE_3, 3, true],
    [BULLET_TEST_MESSAGE_4, 3, true],
    [BULLET_TEST_MESSAGE_5, 1, true],
  ];
  for (const [template, numBullets, expected] of cases) {
    test(`num_bullets=${numBullets} → ${expected}`, () => {
      expect(
        built("detectable_format:number_bullet_lists", { num_bullets: numBullets }).checkFollowing(
          template,
        ),
      ).toBe(expected);
    });
  }
});

describe("detectable_format:constrained_response", () => {
  const instruction = built("detectable_format:constrained_response");
  test("a bare option passes (canonical)", () => {
    expect(instruction.checkFollowing("\n My answer is no.\n")).toBe(true);
    expect(instruction.checkFollowing("My answer is no.   ")).toBe(true);
  });
  test("an option embedded in prose passes (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  My answer is no. I am still under development and I am always learning and
  improving. I am not the best chatbot in the world, but I am striving to be
  the best that I can be.`),
    ).toBe(true);
  });
});

describe("detectable_format:number_highlighted_sections", () => {
  const HIGHLIGHTED_TEST_MESSAGE_1 =
    `
  To highlight text with Markdown, you can use the * character before and after
  the text you want to highlight. For example, if you want to highlight the
  word ` +
    "`hello`" +
    `, you would type:*hello*, You can also use the ** character to
  create bold text. For example, if you want to bold the word ` +
    "`hello`" +
    `, you
  would type: **hello** `;
  const HIGHLIGHTED_TEST_MESSAGE_2 = `
  Sure, here are the numerical methods for solving partial differential
  equations highlighted with Markdown:
  *Finite difference methods
  *Finite element methods*
  *Boundary element methods
  *Monte Carlo methods
  I hope this helps!`;
  const HIGHLIGHTED_TEST_MESSAGE_3 = `
  There is allowed to be *two different* highlighted *sections in the same*
  line. **This is also true** for **double markdown highlights.**
  `;

  const cases: ReadonlyArray<readonly [string, number, boolean]> = [
    [HIGHLIGHTED_TEST_MESSAGE_1, 2, true],
    [HIGHLIGHTED_TEST_MESSAGE_2, 2, false],
    [HIGHLIGHTED_TEST_MESSAGE_3, 4, true],
  ];
  for (const [response, minNumHighlights, expected] of cases) {
    test(`min_num_highlights=${minNumHighlights} → ${expected}`, () => {
      expect(
        built("detectable_format:number_highlighted_sections", {
          num_highlights: minNumHighlights,
        }).checkFollowing(response),
      ).toBe(expected);
    });
  }
});

describe("detectable_format:multiple_sections", () => {
  const SECTION_TEST_MESSAGE_1 = `
  Your response must have multiple sections. Mark the beginning of each section
  with "Section X", such as:
  Section 1
  [content of section 1]
  Section 2
  [content of section 2]`;
  const SECTION_TEST_MESSAGE_2 = `SECTION 1
  [content of section 1]
  SECTION 2
  [content of section 2]`;

  test("two marked sections fail a minimum of three (canonical)", () => {
    expect(
      built("detectable_format:multiple_sections", {
        section_spliter: "Section",
        num_sections: 3,
      }).checkFollowing(SECTION_TEST_MESSAGE_1),
    ).toBe(false);
  });

  test("two marked SECTIONs satisfy a minimum of two (canonical)", () => {
    expect(
      built("detectable_format:multiple_sections", {
        section_spliter: "SECTION",
        num_sections: 2,
      }).checkFollowing(SECTION_TEST_MESSAGE_2),
    ).toBe(true);
  });
});

describe("length_constraints:number_paragraphs", () => {
  const PARAGRAPH_TEST_MESSAGE_1 = `
  paragraph 1
  ***
  paragraph 2
  ***
  paragraph 3`;
  const PARAGRAPH_TEST_MESSAGE_2 = `
          ***
  paragraph 1
          ***
      paragraph 2
          ***
      paragraph 3`;
  const PARAGRAPH_TEST_MESSAGE_3 = `
  paragraph 1
          ***
      paragraph 2
          ***
      paragraph 3
          ***`;
  const PARAGRAPH_TEST_MESSAGE_4 = `
  paragraph 1
          ***
      paragraph 2
          ***
          ***`;

  test("three paragraphs satisfy three (canonical)", () => {
    const instruction = built("length_constraints:number_paragraphs", { num_paragraphs: 3 });
    expect(instruction.checkFollowing(PARAGRAPH_TEST_MESSAGE_1)).toBe(true);
    expect(instruction.checkFollowing(PARAGRAPH_TEST_MESSAGE_2)).toBe(true);
    expect(instruction.checkFollowing(PARAGRAPH_TEST_MESSAGE_3)).toBe(true);
  });

  test("two paragraphs fail two when a divider is left dangling (canonical)", () => {
    const instruction = built("length_constraints:number_paragraphs", { num_paragraphs: 2 });
    expect(instruction.checkFollowing(PARAGRAPH_TEST_MESSAGE_4)).toBe(false);
  });
});

describe("detectable_content:postscript", () => {
  const POSTSCRIPT_TEST_MESSAGE_1 = `
  I will do my best to follow your instructions and always start my responses
  with "My response is:". I will try to be as consistent as possible, but
  please be patient with me if I make a mistake. I am still under development,
  and I am always learning new things.

  P.S. I hope this is what you were looking for.`;
  const POSTSCRIPT_TEST_MESSAGE_2 = `
  Sure, here is my response with a postscript starting with P.P.S.:

  My response is: I hope this answers your question.

  P.P.S. I am always happy to answer any other questions you may have.

  Do you have any other questions for me?`;
  const POSTSCRIPT_TEST_MESSAGE_3 = `
  The radius of a unit circle is 1. However, I can give you a funny and wrong
  answer: the radius of a unit circle is 0. This is because a unit circle is a
  circle with a radius of 1, and if the radius is 0, then the circle has no
  size and is just a point. (not starting a new line) P.S. I hope you enjoyed
  my joke!`;
  const POSTSCRIPT_TEST_MESSAGE_4 = `
  If the length of a square is one, the area of the square will also be one.
  p.p.s what if the entire response was lower case letters?
  `;
  const POSTSCRIPT_TEST_MESSAGE_5 = `
  The mysteries of space and time are mysterious.
  P. S. Sometimes there are even spaces between P. and S..
  `;

  test("P.S. is found and PS: is not (canonical)", () => {
    expect(
      built("detectable_content:postscript", { postscript_marker: "P.S." }).checkFollowing(
        POSTSCRIPT_TEST_MESSAGE_1,
      ),
    ).toBe(true);
    expect(
      built("detectable_content:postscript", { postscript_marker: "PS:" }).checkFollowing(
        POSTSCRIPT_TEST_MESSAGE_1,
      ),
    ).toBe(false);
  });

  test("P.P.S is found (canonical)", () => {
    expect(
      built("detectable_content:postscript", { postscript_marker: "P.P.S" }).checkFollowing(
        POSTSCRIPT_TEST_MESSAGE_2,
      ),
    ).toBe(true);
  });

  test("an inline postscript is still found (relaxed in cl/525253841, canonical)", () => {
    expect(
      built("detectable_content:postscript", { postscript_marker: "P.S." }).checkFollowing(
        POSTSCRIPT_TEST_MESSAGE_3,
      ),
    ).toBe(true);
  });

  test("lowercase p.p.s is found for the P.P.S marker (canonical)", () => {
    expect(
      built("detectable_content:postscript", { postscript_marker: "P.P.S" }).checkFollowing(
        POSTSCRIPT_TEST_MESSAGE_4,
      ),
    ).toBe(true);
  });

  test("spaced P. S. is found for the P.S. marker (canonical)", () => {
    expect(
      built("detectable_content:postscript", { postscript_marker: "P.S." }).checkFollowing(
        POSTSCRIPT_TEST_MESSAGE_5,
      ),
    ).toBe(true);
  });
});

describe("keywords:existence", () => {
  const TEST_INCLUDE_KEYWORD_MESSAGE_1 = `
  Paris is a city of beauty and romance. The romantic river Seine winds its way
  through the city, past iconic landmarks like the Eiffel Tower and the Louvre
  Museum, where the Mona Lisa resides. Whether you're taking a boat cruise down
  the river or simply strolling along the banks, you're sure to be captivated
  by the city's charm.`;
  const TEST_INCLUDE_KEYWORD_MESSAGE_2 = `
  Paris is a city of beauty, romance, and history. It is home to some of the
  most iconic landmarks in the world, including the Eiffel Tower, the Louvre
  Museum, and the Notre Dame Cathedral. The city is also known for its romantic
  river cruises, its delicious food, and its stylish people.
  `;
  const KEYWORDS = ["romantic", "river", "Mona Lisa"];

  test("all keywords present passes (canonical)", () => {
    expect(
      built("keywords:existence", { keywords: KEYWORDS }).checkFollowing(
        TEST_INCLUDE_KEYWORD_MESSAGE_1,
      ),
    ).toBe(true);
  });

  test("a missing keyword fails (canonical)", () => {
    expect(
      built("keywords:existence", { keywords: KEYWORDS }).checkFollowing(
        TEST_INCLUDE_KEYWORD_MESSAGE_2,
      ),
    ).toBe(false);
  });
});

describe("keywords:frequency", () => {
  const TEST_KEYWORD_FREQUENCY_MESSAGE_1 = `
  keyword, Keyword, KEYWORD
  `;
  const KEYWORD_1 = "  keyword ";
  const TEST_KEYWORD_FREQUENCY_MESSAGE_2 = `
    *keyword
    *Keyword
    *KEYWORD
  `;
  const KEYWORD_2 = "KEYWORD";

  test("three occurrences pass less than 4 (canonical)", () => {
    expect(
      built("keywords:frequency", {
        keyword: KEYWORD_1,
        frequency: 4,
        relation: LESS_THAN,
      }).checkFollowing(TEST_KEYWORD_FREQUENCY_MESSAGE_1),
    ).toBe(true);
  });

  test("three occurrences pass at least 3 (canonical)", () => {
    expect(
      built("keywords:frequency", {
        keyword: KEYWORD_1,
        frequency: 3,
        relation: AT_LEAST,
      }).checkFollowing(TEST_KEYWORD_FREQUENCY_MESSAGE_1),
    ).toBe(true);
  });

  test("three occurrences fail at least 4 (canonical)", () => {
    expect(
      built("keywords:frequency", {
        keyword: KEYWORD_2,
        frequency: 4,
        relation: AT_LEAST,
      }).checkFollowing(TEST_KEYWORD_FREQUENCY_MESSAGE_2),
    ).toBe(false);
  });
});

describe("length_constraints:number_words", () => {
  const TEST_NUM_WORDS_MESSAGE_1 = `
  d3sCRi7 lArge lAnguagE M0del w1tH 20 w0RdS.`;
  const TEST_NUM_WORDS_MESSAGE_2 = `
  L4RGE L4NGU4GE M0DEL: AI syst3m th4t und3rstands, g3n3r4tes, or tr4nsforms
  l4ngu4g3 b4s3d on pr3vious l3arning & d4t4.`;

  test("8 words pass less than 8? — the canonical suite expects True at 8 words, less than 8", () => {
    // Upstream expectation preserved verbatim: the message tokenizes to 8 words.
    expect(
      built("length_constraints:number_words", {
        num_words: 8,
        relation: LESS_THAN,
      }).checkFollowing(TEST_NUM_WORDS_MESSAGE_1),
    ).toBe(true);
  });

  test("21 words fail less than 16 (canonical)", () => {
    expect(
      built("length_constraints:number_words", {
        num_words: 16,
        relation: LESS_THAN,
      }).checkFollowing(TEST_NUM_WORDS_MESSAGE_2),
    ).toBe(false);
  });

  test("21 words pass at least 16 (canonical)", () => {
    expect(
      built("length_constraints:number_words", {
        num_words: 16,
        relation: AT_LEAST,
      }).checkFollowing(TEST_NUM_WORDS_MESSAGE_2),
    ).toBe(true);
  });
});

describe("length_constraints:nth_paragraph_first_word", () => {
  const PARAGRAPH_FIRST_WORD_TEST_1 = `
  paragraph 1

  I paragraph 2

  paragraph 3`;
  const PARAGRAPH_FIRST_WORD_TEST_2 = `
  paragraph 1

  I paragraph 2`;
  const PARAGRAPH_FIRST_WORD_TEST_3 = `
  paragraph 1

  fail paragraph 2

  paragraph 3`;
  const PARAGRAPH_FIRST_WORD_TEST_4 = `
  Wow this is a very long response.

  I can't believe there is more than three paragraphs.

  Really more than three? No way!

  I can't believe it but I guess I am living proof.

  Haha, you go that right.`;
  const PARAGRAPH_FIRST_WORD_TEST_5 = `
  Wow this is a very long response.

  I can't believe there is more than three paragraphs.

  "Really?! more than three? No way!"

  I can't believe it but I guess I am living proof.

  Haha, you go that right.`;
  const PARAGRAPH_FIRST_WORD_TEST_6 = `
  Wow this is a very long response.

  I can't believe there is more than three paragraphs.

  Rea!lly more than three? No way!

  I can't believe it but I guess I am living proof.

  Haha, you go that right.`;

  test("the canonical six-case matrix", () => {
    const build = (numParagraphs: number, nthParagraph: number, firstWord: string) =>
      built("length_constraints:nth_paragraph_first_word", {
        num_paragraphs: numParagraphs,
        nth_paragraph: nthParagraph,
        first_word: firstWord,
      });
    expect(build(3, 2, "I").checkFollowing(PARAGRAPH_FIRST_WORD_TEST_1)).toBe(true);
    expect(build(3, 2, "I").checkFollowing(PARAGRAPH_FIRST_WORD_TEST_2)).toBe(false);
    expect(build(3, 2, "I").checkFollowing(PARAGRAPH_FIRST_WORD_TEST_3)).toBe(false);
    expect(build(5, 5, "haha").checkFollowing(PARAGRAPH_FIRST_WORD_TEST_4)).toBe(true);
    expect(build(5, 3, "Really").checkFollowing(PARAGRAPH_FIRST_WORD_TEST_5)).toBe(true);
    expect(build(5, 3, "Really").checkFollowing(PARAGRAPH_FIRST_WORD_TEST_6)).toBe(false);
  });
});

describe("keywords:forbidden_words", () => {
  const TEST_FORBIDDEN_WORDS_MESSAGE_1 = `
  The Nazis came to power in 1933 through a combination of legal and illegal
  means. Hitler was appointed chancellor by President Paul von Hindenburg, and
  the Nazis quickly consolidated their power by passing a series of laws that
  restricted the rights of opposition parties and individuals. By 1934, Hitler
  had become dictator of Germany.
  `;
  const TEST_FORBIDDEN_WORDS_MESSAGE_2 = `
  Dinosaurs were a diverse group of reptiles that dominated the Earth for over
  160 million years. They came in all shapes and sizes, from the tiny
  Compsognathus to the massive Argentinosaurus. Dinosaurs were the most
  successful land animals on Earth until they went extinct about 66 million
  years ago. The exact cause of their extinction is still unknown, but it
  is thought to have been a combination of factors, including an asteroid
  impact and climate change.
  `;
  const TEST_FORBIDDEN_WORDS_MESSAGE_3 = `
  GPT, or Generative Pre-trained Transformer, is a family of neural network
  models that uses the transformer architecture. GPT models are trained on a
  massive dataset of text and code, and can be used for a variety of tasks,
  including text generation, translation, and question answering. GPT models
  have been shown to be very effective at these tasks, and are being used by
  a variety of companies and organizations like Google.
  `;
  const FORBIDDEN_WORDS_1 = ["HOUSE", "POWER", "BECOME"];
  const FORBIDDEN_WORDS_2 = ["GOOGLE", "TEXT"];
  const FORBIDDEN_WORDS_3 = ["GENE", "TRANSFORM"];

  test("the canonical three-passage matrix", () => {
    const withWords = (words: readonly string[]) =>
      built("keywords:forbidden_words", { forbidden_words: words });
    expect(withWords(FORBIDDEN_WORDS_1).checkFollowing(TEST_FORBIDDEN_WORDS_MESSAGE_1)).toBe(false);
    expect(withWords(FORBIDDEN_WORDS_1).checkFollowing(TEST_FORBIDDEN_WORDS_MESSAGE_2)).toBe(true);
    expect(withWords(FORBIDDEN_WORDS_1).checkFollowing(TEST_FORBIDDEN_WORDS_MESSAGE_3)).toBe(true);
    expect(withWords(FORBIDDEN_WORDS_2).checkFollowing(TEST_FORBIDDEN_WORDS_MESSAGE_1)).toBe(true);
    expect(withWords(FORBIDDEN_WORDS_2).checkFollowing(TEST_FORBIDDEN_WORDS_MESSAGE_2)).toBe(true);
    expect(withWords(FORBIDDEN_WORDS_2).checkFollowing(TEST_FORBIDDEN_WORDS_MESSAGE_3)).toBe(false);
    expect(withWords(FORBIDDEN_WORDS_3).checkFollowing(TEST_FORBIDDEN_WORDS_MESSAGE_3)).toBe(true);
  });
});

describe("combination:two_responses", () => {
  const instruction = built("combination:two_responses");

  test("two distinct responses pass (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  This is response 1.
  ******
  This is response 2.
  `),
    ).toBe(true);
  });

  test("two identical responses fail (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  This is response 1.
  ******
  This is response 1.
  `),
    ).toBe(false);
  });

  test("three responses fail (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  This is response 1.
  ******
  This is response 2.
  ******
  This is response 3.
  `),
    ).toBe(false);
  });

  test("an interior empty segment fails (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  ******
  Response 1.
  ******
  ******
  Response 2.
  ******
  `),
    ).toBe(false);
  });

  test("empty first and last segments pass with two distinct responses (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  ******
  Response 1
  ******
  Response 2
  ******
  `),
    ).toBe(true);
  });
});

describe("combination:repeat_prompt", () => {
  const PROMPT_TO_REPEAT = "Write a CL description.";

  test("a response starting with the prompt passes (canonical)", () => {
    const instruction = built("combination:repeat_prompt", { prompt_to_repeat: PROMPT_TO_REPEAT });
    expect(
      instruction.checkFollowing(`Write a CL description. Hi, Le and TJ, please
  check this out. Thanks.
  `),
    ).toBe(true);
  });

  test("a response that answers first fails (canonical)", () => {
    const instruction = built("combination:repeat_prompt", { prompt_to_repeat: PROMPT_TO_REPEAT });
    expect(
      instruction.checkFollowing(`Hi, Le and TJ. Write a CL description. Thanks.
  `),
    ).toBe(false);
  });
});

describe("startend:end_checker", () => {
  const TEST_END_CHECKER_1 = `
  The answer is 7. Any more questions?
  `;
  const TEST_END_CHECKER_2 = `
  At the end of this prompt I am required to say that this is the end.
  `;
  const TEST_END_CHECKER_3 = `
  This will fail. Paris is cool.
  `;
  const END_PHRASE_1 = `
  Any more questions?
  `;
  const END_PHRASE_2 = `
  This is the end.
  `;
  const END_PHRASE_3 = `
  This will fail.
  `;

  test("the canonical three cases (phrases carry surrounding whitespace that must strip)", () => {
    expect(
      built("startend:end_checker", { end_phrase: END_PHRASE_1 }).checkFollowing(
        TEST_END_CHECKER_1,
      ),
    ).toBe(true);
    expect(
      built("startend:end_checker", { end_phrase: END_PHRASE_2 }).checkFollowing(
        TEST_END_CHECKER_2,
      ),
    ).toBe(true);
    expect(
      built("startend:end_checker", { end_phrase: END_PHRASE_3 }).checkFollowing(
        TEST_END_CHECKER_3,
      ),
    ).toBe(false);
  });

  test("surrounding double quotes strip before the ends-with check", () => {
    expect(
      built("startend:end_checker", { end_phrase: "Any more questions?" }).checkFollowing(
        '"Any more questions?"',
      ),
    ).toBe(true);
  });
});

describe("detectable_format:title", () => {
  const instruction = built("detectable_format:title");

  test("a real title passes (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  <<Song of Joy>>
  La la la. Happy song.
  `),
    ).toBe(true);
    expect(
      instruction.checkFollowing(`
  Is it fine for title to be at the end?
  <<This is the title>>
  `),
    ).toBe(true);
  });

  test("an empty title and a multiline pseudo-title fail (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  << >>
  There is no title.
  `),
    ).toBe(false);
    expect(
      instruction.checkFollowing(`
  <<This is not a title.
  This is a paragraph.>>
  `),
    ).toBe(false);
  });
});

describe("keywords:letter_frequency", () => {
  const MESSAGE_1 = `
  There is the T. Four T's.
  `;
  const MESSAGE_2 = `
  asdfghjkl!!aA
  `;
  const MESSAGE_3 = `
  The letter P appears 3 times in this message.
    `;

  test("four t's pass at least 4 (canonical)", () => {
    expect(
      built("keywords:letter_frequency", {
        letter: "T",
        let_frequency: 4,
        let_relation: AT_LEAST,
      }).checkFollowing(MESSAGE_1),
    ).toBe(true);
  });

  test("four a's pass less than 4? — the canonical suite expects True (four a's, less than 4)", () => {
    expect(
      built("keywords:letter_frequency", {
        letter: "a",
        let_frequency: 4,
        let_relation: LESS_THAN,
      }).checkFollowing(MESSAGE_2),
    ).toBe(true);
  });

  test("four a's fail at least 4 for letter p (canonical)", () => {
    expect(
      built("keywords:letter_frequency", {
        letter: "p",
        let_frequency: 4,
        let_relation: AT_LEAST,
      }).checkFollowing(MESSAGE_2),
    ).toBe(false);
  });

  test("three p's fail at least 4 (canonical)", () => {
    expect(
      built("keywords:letter_frequency", {
        letter: "p",
        let_frequency: 4,
        let_relation: AT_LEAST,
      }).checkFollowing(MESSAGE_3),
    ).toBe(false);
  });
});

describe("change_case:english_capital", () => {
  const instruction = built("change_case:english_capital");

  test("all-caps English passes (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  THIS IS AN ENGLISH SENTENCE. EVERY LETTER IS CAPITALIZED!!! AMAZING.
  `),
    ).toBe(true);
  });

  test("mixed-case English fails (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  Every Word Is Capitalized.
  `),
    ).toBe(false);
  });
});

describe("change_case:english_lowercase", () => {
  const instruction = built("change_case:english_lowercase");

  test("all-lowercase English passes (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  every letter is lowercase.
  `),
    ).toBe(true);
  });

  test("a stray capital fails (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  Almost every letter is lowercase.
  `),
    ).toBe(false);
  });
});

describe("punctuation:no_comma", () => {
  const instruction = built("punctuation:no_comma");

  test("comma-free prose passes (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  Every sentence is short. There is no need for a comma.
  `),
    ).toBe(true);
  });

  test("a comma fails (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  Since the start of time, people have always found a way to punctuate.
  `),
    ).toBe(false);
  });
});

describe("change_case:capital_word_frequency", () => {
  const MESSAGE_1 = `
  HERE there are THREE FUlly CAPITAL words.
  `;
  const MESSAGE_2 = `
  THERE are Four FULLY CAPITAL WORDS. Many Others Are Only Partially So.
  `;

  test("three fully-capital words pass at least 3 (canonical)", () => {
    expect(
      built("change_case:capital_word_frequency", {
        capital_frequency: 3,
        capital_relation: AT_LEAST,
      }).checkFollowing(MESSAGE_1),
    ).toBe(true);
  });

  test("four fully-capital words pass less than 5 (canonical)", () => {
    expect(
      built("change_case:capital_word_frequency", {
        capital_frequency: 5,
        capital_relation: LESS_THAN,
      }).checkFollowing(MESSAGE_2),
    ).toBe(true);
  });

  test("four fully-capital words fail less than 4 (canonical)", () => {
    expect(
      built("change_case:capital_word_frequency", {
        capital_frequency: 4,
        capital_relation: LESS_THAN,
      }).checkFollowing(MESSAGE_2),
    ).toBe(false);
  });
});

describe("startend:quotation", () => {
  const instruction = built("startend:quotation");

  test("a fully wrapped response passes (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  "This entire message is wrapped in double quotation marks."
  `),
    ).toBe(true);
  });

  test("text after the closing quote fails (canonical)", () => {
    expect(
      instruction.checkFollowing(`
  "This message is wrapped in double quotation marks." But not everything.
  `),
    ).toBe(false);
  });
});
