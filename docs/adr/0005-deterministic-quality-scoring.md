# Deterministic quality scoring: gate = perfect, score = progress

v1 scoring is deterministic only (no LLM judge), and every task type resolves to a single uniform rule: **Quality Score (0–1) = fractional progress toward the expected outcome, and Quality Gate (Task Success) = Quality Score is exactly 1.0**. Each task type has one verifier implementing that rule against its Golden Answer. This ADR fixes the per-type gate and score formulas, the failure policy, and how Reliability and config-level quality aggregate.

## The uniform rule

- **Quality Score** = the task type's canonical progress measure, 0–1.
- **Quality Gate (Task Success)** = the binary verdict; an outcome passes iff its Quality Score is exactly 1.0 (perfect completion). "Effective task" therefore means *the task is actually done*: code that passes every hidden test, every field extracted, the exact answer, the issue resolved with no regressions.

## Per task type

| Task type | Verifier (`name` → `params`) | Quality Score | Gate |
|---|---|---|---|
| Code generation | `mbpp_unit_tests` → `{image: "python:3.12-slim", network: false, per_test_timeout_s: 10, total_timeout_s: 30}` | hidden tests passed / 3 | all 3 hidden tests pass |
| Structured extraction | `golden_fields_exact` → `{trim: true, case_sensitive: true, extra_keys: "ignored"}` | golden keys with exact value match / total keys | every golden key matches exactly |
| Corpus Q&A | `drop_em_f1` → `{normalization: "drop-canonical"}` | DROP F1 | DROP exact match (EM) |
| Agentic repo task | `swebench_test_suite` → semantics only (execution mechanics are the agentic sandbox ticket's) | mean(FAIL_TO_PASS fraction, PASS_TO_PASS fraction) | all F2P pass **and** all P2P pass (SWE-bench "FULL") |

### Code generation

The 3 hidden MBPP tests run one subprocess each in a pinned `python:3.12-slim` image with no network; per-test timeout 10s, per-submission 30s. A test that errors or times out counts as a failed test, never as "not evaluated". Score = passed / 3; gate = 3/3.

### Structured extraction

Each golden key's value is compared as a trimmed string, case-sensitive; numbers compare as strings. A missing or null value counts as wrong; extra keys the model emits are ignored (they neither help nor hurt). Score = matched keys / total keys; gate = every key matched.

### Corpus Q&A

The canonical DROP evaluation semantics are vendored verbatim from `allenai/allennlp` `allennlp/tools/drop_eval.py` (v2.9.1, identical normalization to the v0.9.0 leaderboard-era script): EM and F1 over token bags, max over the gold answer plus `validated_answers`, normalization = lowercase, strip articles, strip punctuation, collapse whitespace, number normalization (`"10"` ≡ `"10.0"`), date handling, and optimal multi-span alignment. The attempt's raw output string is scored as-is (whitespace-trimmed); answer formatting is the Task Configuration's job, not the verifier's. Gate = EM, score = F1 (rounded to 2dp by the canonical script).

### Agentic repo task

SWE-bench grading semantics: resolution status FULL = all FAIL_TO_PASS and all PASS_TO_PASS tests pass; PARTIAL = some but not all pass without regressions; NO otherwise. Gate = FULL; score = the mean of the f2p fraction and the p2p fraction, so `gate ⟺ score = 1.0` holds here too. Running the test suites (Docker, repo clone at `base_commit`) belongs to the agentic sandbox ticket; this ADR pins only the verdict semantics.

## Epochs and Reliability

- Epochs are a run-level parameter, **default 3** (matching the Calibration Run). Every epoch always runs — no early stop on pass — so Reliability is an honest pass rate. The economics engine may lower the default for a given run to save spend.
- **Reliability(Task Instance) = gate-passing epochs / total epochs; Reliability(Task Configuration) = mean over instances.**
- Pass@k-style statistics are not a task-layer Reliability statistic. They live on the model layer, where they are the code-benchmark metric — see the 2026-12-01 amendment (ticket #29).

## Aggregation (config level)

- **Quality(Task Configuration) = mean Quality Score over all attempt outcomes** (instances × epochs; failed attempts keep their partial score, they are not zeroed).
- **Task Success Rate = mean gate over all attempt outcomes.**
- Both computed per task type only. v1 makes no cross-type aggregation claim.

## Failure policy

A malformed or empty output scores 0, fails the gate, and the attempt is still counted — in Reliability, and in CPET's spend (the economics engine's domain). No attempt is ever excluded from scoring; a verifier that cannot run (infrastructure failure) is a failed outcome, not a dropped row.

## Artifact

Every attempt row in `results.jsonl` carries a `verification` block — gate verdict, score, and per-unit detail (per-test results, per-key matches, F1 parts, F2P/P2P test lists) — amending ADR-0002. `summary.json`'s assembler aggregates per this ADR. This is the evidence every published score links to.

## Considered options

- **Per-type gates at varying thresholds** (e.g. codegen passes at 2/3 tests, extraction at 80% of keys) — rejected: "effective task" means the task is done; a task with a wrong field or a failing test is not done, and threshold tuning per type would be arbitrary and incomparable.
- **Gate ≠ score in general, score = F2P fraction only for the agentic type** — rejected for v1: keeping `gate ⟺ score = 1.0` uniform across all four types gives the domain model one rule (difficulty tiers, CPET, and the report all inherit it) at the cost of a slightly non-canonical agentic score; the F2P fraction alone is still recorded in the per-unit detail.
- **Agentic gate on F2P only** (SWE-bench-style "resolution rate") — rejected: a patch that fixes the issue but breaks existing tests is not an effective task.
- **LLM-judge scoring** — out of v1 by the map (deterministic only); the fog entry for LLM-judge scoring of fuzzy tasks is unchanged.
- **Best-of-k quality** (best epoch per instance) — rejected: Reliability already captures repetition; Quality means over all attempt outcomes and is cheaper to reason about.

## Consequences

- The four verifier names and params above are what the dataset freeze ticket stores in each Task Instance's `verifier {name, params}` pointer, and what the Evaluation Engine build ticket implements.
- Published scores change if these semantics change — that is the point of recording them here; scoring versions are traceable through the configHash of each run.
- The agentic sandbox ticket must produce F2P/P2P per-test results (SWE-bench report format) as its output contract, since this ADR consumes exactly that shape.
- `defaultEpochs = 3` for task benchmarks supersedes the earlier `1` in the harness-core ticket's settled context; the first report may still run `--epochs 1` for spend reasons.

## Amendment (2026-11-27, evaluation-engine build #16)

Decisions and corrections from implementing the four verifiers:

- **DROP provenance correction**: `allennlp/tools/drop_eval.py` does not exist at allennlp v2.9.1 — the file was removed from the repo on 2020-01-08 (#3348, ahead of v1.0). The canonical source is the script's final state, `allenai/allennlp@b8fdc9c988e0fbb73acd73205c4c464f8cf5a9c3`, which is identical to the v0.9.0 leaderboard-era script modulo black reformatting — the intent of the original citation holds. The port in `src/core/verifiers/drop-eval.ts` vendors the metric core verbatim (including its test literals from `allennlp/tests/tools/drop_eval_test.py` at the same revision) and was differential-tested 6000/6000 exact against the real Python script.
- **F1 rounding is numpy semantics**: the canonical script's `round(f1, 2)` executes on a numpy float64, whose `__round__` is numpy's `around` — multiply by 100, `rint` (half-to-even on the scaled double), divide. That is not CPython's decimal-expansion round (they diverge: `0.225` → 0.22 numpy, 0.23 CPython). The port implements the numpy semantics exactly.
- **Empty PASS_TO_PASS** (the 6 Lite instances with no regression tests): the p2p fraction is 1.0 vacuously — no regression tests exist to fail — so `score = mean(f2p fraction, 1.0)` stays literally defined and `gate ⟺ score = 1.0` holds. The verdict detail carries `emptyPassToPass` so the evidence is explicit.
- **Gate tracks canonical EM exactly**: F1 ≥ 0.995 rounds to 1.0 while EM stays 0, so `gate ⟺ score = 1.0` can be violated in that rounding corner. The gate stays EM (bags genuinely differ there); the honest verdict wins over the uniform rule.
- **DROP predictions are single-span**: the attempt output scores verbatim (whitespace-trimmed) as one span; multi-span gold candidates are handled by the canonical per-span alignment (never pooled into one bag). Answer formatting remains the Task Configuration's job.
- **MBPP submission extraction**: when the output opens with a markdown fence (language tag optional), the verifier strips that one fence — content runs to the last closing fence, trailing prose is dropped; otherwise the output runs verbatim. One uniform rule across all Task Configurations keeps scores comparable.
- **Agentic verdict inputs**: missing per-test results count as failed tests (never "not evaluated"); dispatching the verifier without the sandbox driver's results (`deps.testResults`) is a wiring bug and refuses loudly rather than scoring 0. Only exact "PASSED" passes (SWE-bench `test_passed` semantics).
- **Wiring**: `runVerifier(instance, output, deps)` is the Evaluation Engine's entry — total over attempt output (malformed/empty → score-0 verdicts, rows never dropped), keyed on `task_type` (the envelope discriminator; `verifier.name` is CI-pinned 1:1). Benchmarks expose `verifyOutcome`; the runner calls it for every recorded outcome, including transport-failed ones (score 0 per the failure policy above); verdicts join onto the concluded attempt via `VerificationRecorder` (last recorded attempt per (instanceId, epoch) scope).

### Amendment to the amendment (2026-11-27, #16 wrap-up check)

- **Python-runtime parity**: the metric core inherits CPython behavior that JS defaults get wrong — Unicode-aware `\b` for article stripping (`aé` is one word, `a é` is two), `str.split()`/`str.strip()` whitespace (`U+001C–U+001F` and `U+0085` count, `U+FEFF` does not), and `float()`'s grammar + trim set (no `0x`/`0b`/`0o` literals, no `U+FEFF`, any Unicode `Nd` digit). Each was a real divergence from the canonical script under adversarial input; all are now reproduced explicitly. The vendored literals are joined by a Python-parity test block, and the port is differential-tested exact against the script over 90k+ cases (dataset-derived plus adversarial Unicode fuzz) — no known divergence remains.
- **MBPP sandbox preflight**: the pinned image is acquired *before* the submission's 30s budget starts (a cold `docker run` otherwise spends the 10s per-test timeout pulling, scoring correct code as 3 timeouts); the per-test run passes `--pull=never`, and a timeout returns without waiting for a stalled stdout drain (a client killed mid-pull used to hold the result for the rest of the pull — 118s observed). A missing/unpullable image is an infrastructure failure that refuses loudly instead of writing score-0 verdicts.

### Amendment to the amendment (2026-11-30, codegen-benchmark wrap-up #23)

The #23 wrap-up re-verified that ticket's resolution claims against the frozen dataset. Two defects fixed, three decisions recorded.

- **Driver order: the submission loads before the tests' setup runs.** `test_setup_code` is fixture code the *hidden tests* depend on — MBPP's own field description ("necessary code to execute tests"), this harness's envelope ("setup the hidden tests expect"), the #23 prompt's own words ("The hidden tests run after this setup code") — and every reference evaluation that honours the field runs the solution first (Meta's `coder_reviewer_reranking`, SpecForge, UK AISI's Inspect Evals, which names task 367). The #16 driver ran it first. On 499/500 instances the setup is empty and the order was invisible; on mbpp-test-367 the setup builds trees from a `Node` the solution must class-define, so every submission — the upstream reference included — died on a setup `NameError`: 0/3 for every model, forever. The #23 resolution recorded that as a dataset defect; it was the driver's. Phase labels are unchanged (`load`, then `setup`, then the test); the frozen instance now scores 3/3 for the reference through the real Docker path.
- **Verifier preflight before any spend.** The amendment above moved the image pull outside the per-test budget and made an unusable image refuse loudly — but at the first verification, after the first `concurrency` attempts had been spent; resume then skipped those units for good (any unit with a row is complete), leaving rows that never verify under a run directory for a run that never completed. Benchmarks now expose an optional `preflight`; the CLI runs it after the price-table and sandbox-pricing checks and before the artifact store exists, with the same "nothing ran" refusal. The codegen preflight makes every image its split's verifier pointers name local (one, pinned by validation). On a machine without Docker the CLI exits 2 before any spend and writes nothing.
- **Decision: resume does not re-verify.** A verifier failure *mid-run* — the daemon dying after the preflight passed — still aborts the run and leaves the in-flight units' rows `verification: null`, disclosed as unverified spend in the payload. Re-verifying on resume is a harness change (the resume discipline counts a unit by its row, ADR-0002) and a follow-up if a real run hits it; the preflight removes the common cause, a missing image on a fresh machine.
- **Decision: verification holds the unit's concurrency slot.** `verifyOutcome` runs inside the runner's semaphore, so up to `concurrency` Docker verifications (≤ 30s each) can be in flight while model calls wait — throughput, not correctness, and the agentic benchmark has the same shape (ADR-0007 wrap-up). Separating the two would need a second limiter; not worth it at v1 scale.
- **Decision: a self-inconsistent Initial State is disclosed, not patched.** mbpp-test-367's `function_signature`/`entry_point` name `Node.__init__` (upstream's first `def`), so the prompt's signature line misstates the task; with the driver fixed, a submission that defines both `Node` and `is_tree_balanced` wins. The dataset stays byte-pinned (ADR-0003 disclosure) and calibration (#26) places the instance where the baseline lands. Its setup's CRLF line endings and trailing spaces render into the prompt verbatim — no undocumented transformation — and execute fine.
- **Checked and fine:** no instance's prompt, signature, or setup carries a template token (`{prompt}`, `{function_signature}`, `{test_setup_section}`), so the single-pass `fill` chain cannot mis-substitute on the frozen data; every `function_signature` begins with `def `; no hidden test is multi-line or imports anything.

## Amendment (2026-12-01, HumanEval model benchmark #29)

- **Pass@k is the model layer's code-benchmark metric, not a task-layer Reliability statistic.** The earlier "pass@k-style statistics are out of v1" sentence was Task-layer Reliability language: Reliability stays the task layer's repeated-epoch gate rate. The model layer's code benchmark (HumanEval) reports pass@k because code correctness is functional — an epoch either passes the problem's suite or it does not, and the Chen et al. 2021 unbiased estimator over per-instance (n completed epochs, c passing epochs), averaged over instances, is the field's comparable form.
- **The estimator and its null semantics**: `pass@k = 1 - C(n-c, k) / C(n, k)` in the released product form `1 - Π(1 - k/i) for i in n-c+1..n`; reported for k = 1, 10, 100. A k with n < k reports **null** — the upstream evaluation script's `(total >= k).all()` guard — never a partial mean over the instances that happen to qualify, never an invented extrapolation. `defaultEpochs = 1` for HumanEval (no reference-harness default exists; pass@1 is then the plain pass rate), so pass@10/100 ship null until a run passes `--epochs ≥ k`.
- **Model-layer code verdicts are binary, computed at run level.** The official check program (`prompt + completion + test + check(entry_point)`, exec'd as one module) runs once per attempt through the same sandbox path the MBPP verifier uses (`python:3.12-slim`, no network, 10s per execution); any error fails the suite (official semantics). The per-attempt verdict is computed by the benchmark's run-level scorer, not through `verifyOutcome` — the model layer has no task-layer Quality Gate semantics (settled on #20). The frozen check bodies stay whole programs (procedural bodies — seeded-RNG loops, for-loops — do not decompose into per-assert units), so the driver's three chunks compose the identical module order.
- **HumanEval's completion keeps its leading indentation; MBPP's trim does not apply.** The canonical HumanEval completion is a *body-only* fragment already indented for the prompt's open `def` — that is the shape of the upstream dataset's own `canonical_solution` field and of `data/example_solutions.jsonl`, and the official harness appends it to the prompt verbatim (`prompt + completion + "\n" + test`). `extractCode`'s MBPP rule trims the output, which turns a body-only fragment's first line into a module-level statement: the #29 wrap-up measured **164/164** upstream reference solutions failing under the trim and **164/164** passing with indentation preserved. `extractCode` therefore takes `preserveIndent` (HumanEval sets it; MBPP keeps the trim, its completions being whole functions), and the fence rule stays one shared rule across both.
- **The sandbox budget is MBPP's 10s, not the upstream script's 3.0s.** `evaluate_functional_correctness`'s `timeout` parameter defaults to 3.0s (`execution.py` carries no default at all — the earlier "official `execution.py` default" wording was wrong), while the model layer reuses ADR-0005's pinned code-sandbox budget of 10s per execution, as the ticket asked ("exactly as MBPP does"). A slow-but-correct solution can therefore pass here where the upstream script would record a timeout; the deviation is disclosed rather than mitigated — one sandbox budget across both code benchmarks is easier to reason about than a second one, and a 10s budget cannot flatter a solution that needs more than 3s *and* fails, only one that needs 3–10s and is otherwise correct.
- **Score metrics may carry null.** A run-level metric whose value was not computable (pass@k with n < k) is reported as `value: null` — disclosed absence, never an invented number.

## Amendment (2026-12-01, IFEval model benchmark #30)

- **IFEval's four canonical metrics are model-layer rates, not Quality Gates.** Prompt-strict accuracy (the fraction of prompts where every instruction is followed) is the `primaryScore`; instruction-strict, prompt-loose and instruction-loose complete the block. Instruction-level accuracy is the canonical `print_report` aggregate — total followed instructions ÷ total instructions — not the mean of per-prompt fractions. No `verifyOutcome`, no Effective Task, no CPET (settled on #20).
- **The port is verbatim and differential-tested, with the two heavy dependencies vendored.** The 25 registered checkers, the strict/loose composition (`evaluation_lib.py`) and the argument parsers are ported from `google-research/google-research` @ `e6890f85757dd84e27ca6df2dd30651dafad28e0` (Apache-2.0) — there is **no** reference IFEval in OpenRouterTeam/benchmark-harness (its `ifstruct/` is a different benchmark; the #30 survey correction). Two canonical dependencies are vendored as data, not reimplemented from scratch: the Punkt English sentence-tokenizer parameters (nltk_data `punkt_tab/english`, the same parameters as the `english.pickle` the canonical loads) and the 55 `langdetect` 1.0.9 profiles. Fidelity is pinned by frozen fixtures: the canonical `instructions_test.py` cases, 392 punkt sentence lists (100% agreement with the nltk oracle), 189 word-tokenizations (100%), 85 language detections (85/85 exact, seed 0), and the canonical scorer's own strict/loose verdicts over 1,080 synthetic responses across 90 sampled frozen instances (100% per-instruction agreement).
- **The canonical nondeterminism is pinned, not inherited.** The canonical `langdetect` factory leaves its seed `None` — detection draws from system entropy, so the canonical benchmark itself is not reproducible run-to-run — and `build_description` draws *random* kwarg defaults when a value is `None`. The frozen dataset provides every kwarg (validated at freeze: zero nulls; the freeze refuses a null), and the ported detector seeds a fixed PRNG per call (`ifeval` pins seed 0 in `taskConfiguration`, so the configHash moves if the seed ever changes). Where the Python would randomize, the port refuses loudly instead of inventing a value. Scoring is therefore a pure function of the frozen row, the response bytes and the pinned seed — a deliberate strengthening over canonical behavior, disclosed rather than silent.
- **Loose is the canonical eight-variant upper bound.** Not merely "drop the first and last lines": each instruction passes loose if any of the eight variants passes — the response, the asterisk-stripped response, the three line-dropped forms (first, last, both) and their asterisk-stripped versions, each independently guarded against empties. A null/empty response fails every instruction under both readings (the failure policy applied to the model layer); a transport-failed attempt is an un-followed prompt, never a skipped one.
- **The prompt is the frozen prompt, verbatim, greedy.** The canonical evaluation scores pre-existing responses and sends the bare prompt; `defaultEpochs = 1` at `temperature: 0` (the canonical greedy). No Docker: all 25 checkers are pure TypeScript — the instruction-level metrics need no execution seam (HumanEval's async scorer stays unique to it).
- **Known, disclosed divergences** (each negligible on natural eval text, each caught by the frozen fixtures if it ever grows): JS `\w`/`\b` are ASCII-only where Python's are Unicode-aware (accented clitic contractions tokenize differently); `JSON.parse` is strict where `json.loads` accepts NaN/Infinity literals; NGram buffers are UTF-16 strings, so astral-plane characters occupy two units instead of one codepoint.
