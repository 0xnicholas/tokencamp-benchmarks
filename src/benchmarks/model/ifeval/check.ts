/**
 * The canonical per-response checks — verbatim TypeScript port of
 * `instruction_following_eval/evaluation_lib.py` @ e6890f85757dd84e27ca6df2dd30651dafad28e0:
 * `test_instruction_following_strict` and `test_instruction_following_loose`.
 *
 * Strict: each frozen instruction is built with its frozen kwargs (re-bound
 * with the prompt when `get_instruction_args()` carries a `prompt` key — a
 * path no registered instruction triggers, kept for fidelity) and checked
 * against the response; an empty response fails every instruction.
 *
 * Loose: the same checks run over eight response variants — the response, the
 * response without asterisks, and the three line-dropped forms (drop first
 * line, drop last line, drop both), each also asterisk-stripped — and an
 * instruction passes if any variant passes. The canonical upper bound on
 * strictness: formatting scaffolding the model wrapped around an otherwise
 * compliant answer is forgiven.
 */

import {
  instructionFor,
  type Instruction,
  type InstructionId,
  type InstructionKwargs,
} from "./instructions";

/** The frozen grading material of one IFEval instance. */
export interface IfEvalCheckInput {
  readonly instruction_id_list: readonly InstructionId[];
  readonly kwargs: readonly InstructionKwargs[];
  readonly prompt: string;
}

export interface ResponseCheck {
  readonly followedAllInstructions: boolean;
  readonly followInstructionList: readonly boolean[];
}

/** Builds one instruction with its frozen kwargs, applying the canonical prompt re-bind. */
function builtInstruction(
  instructionId: InstructionId,
  kw: InstructionKwargs,
  prompt: string,
): Instruction {
  const instruction = instructionFor(instructionId);
  instruction.buildDescription(kw);
  const args = instruction.getInstructionArgs();
  if (args !== null && "prompt" in args) {
    // The canonical call replaces the kwargs entirely: build_description(prompt=inp.prompt).
    instruction.buildDescription({ prompt });
  }
  return instruction;
}

/** `test_instruction_following_strict`: empty responses fail every instruction. */
export function checkStrict(input: IfEvalCheckInput, response: string | null): ResponseCheck {
  const text = response ?? "";
  const followInstructionList = input.instruction_id_list.map((instructionId, index) => {
    const instruction = builtInstruction(instructionId, input.kwargs[index]!, input.prompt);
    return Boolean(text.trim()) && instruction.checkFollowing(text);
  });
  return { followedAllInstructions: followInstructionList.every(Boolean), followInstructionList };
}

/** `test_instruction_following_loose`: any of the eight variants passing counts as followed. */
export function checkLoose(input: IfEvalCheckInput, response: string | null): ResponseCheck {
  const text = response ?? "";
  const r = text.split("\n");
  const responseRemoveFirst = r.slice(1).join("\n").trim();
  const responseRemoveLast = r.slice(0, -1).join("\n").trim();
  const responseRemoveBoth = r.slice(1, -1).join("\n").trim();
  const revisedResponse = text.replace(/\*/g, "");
  const revisedResponseRemoveFirst = responseRemoveFirst.replace(/\*/g, "");
  const revisedResponseRemoveLast = responseRemoveLast.replace(/\*/g, "");
  const revisedResponseRemoveBoth = responseRemoveBoth.replace(/\*/g, "");
  const allResponses = [
    text,
    revisedResponse,
    responseRemoveFirst,
    responseRemoveLast,
    responseRemoveBoth,
    revisedResponseRemoveFirst,
    revisedResponseRemoveLast,
    revisedResponseRemoveBoth,
  ];

  const followInstructionList = input.instruction_id_list.map((instructionId, index) => {
    const instruction = builtInstruction(instructionId, input.kwargs[index]!, input.prompt);
    let isFollowing = false;
    for (const candidate of allResponses) {
      if (candidate.trim() && instruction.checkFollowing(candidate)) {
        isFollowing = true;
        break;
      }
    }
    return isFollowing;
  });
  return { followedAllInstructions: followInstructionList.every(Boolean), followInstructionList };
}
