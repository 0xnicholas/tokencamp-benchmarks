/**
 * Where each model benchmark's frozen instances live. MMLU-Pro is vendored in
 * the repo; GPQA is fetched at run time and cached (its upstream dataset is
 * gated, so the public repo never republishes it — `datasets/pins.json` records
 * the revision and the derived file's sha256).
 */
export const GPQA_DIAMOND_DATASET = ".cache/datasets/model/gpqa_diamond/instances.jsonl";
export const MMLU_PRO_DATASET = "datasets/model/mmlu_pro/instances.jsonl";
export const MMLU_PRO_FEW_SHOT = "datasets/model/mmlu_pro/few-shot.json";
/** HumanEval is MIT and its upstream invites reuse, so the freeze is vendored. */
export const HUMAN_EVAL_DATASET = "datasets/model/human_eval/instances.jsonl";
/** IFEval is Apache-2.0 and the freeze carries only prompts + instruction ids, so it is vendored. */
export const IFEVAL_DATASET = "datasets/model/ifeval/instances.jsonl";
