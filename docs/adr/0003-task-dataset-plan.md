# Task dataset plan: seeds, derivation rules, contamination policy

The v1 task layer runs against a frozen, in-repo Task Dataset: MBPP for code generation (500), a stratified DROP sample for corpus Q&A (300), SWE-bench Lite for the agentic repo task (all 300 adopted, 50 pinned for the first report), and a synthetic generator plus an ExtractBench real slice for structured extraction (150 + 100). Kleister is rejected outright (no license on either repo, official test labels never released, 2021-era contamination). Difficulty is derived post-hoc from a Calibration Run's baseline pass rate — three tiers per task type — and contamination is handled by mandatory per-dataset disclosure, not by dataset selection.

## Seeds and instance counts

| Task type | Seed | License | Instances |
|---|---|---|---|
| Code generation | MBPP, test split (IDs 11–510), pinned commit | Apache-2.0 | 500 |
| Corpus Q&A | DROP dev, stratified by answer type (span / number / date), fixed random seed | CC BY-SA 4.0 | 300 |
| Agentic repo task | SWE-bench Lite — all 300 adopted; a pinned 50-instance subset runs the first report | MIT | 300 / 50 |
| Structured extraction | In-house synthetic generator + ExtractBench (LlamaIndex) exact-match slice | in-house + Apache-2.0 | 150 + 100 |

## Derivation rules

- **Initial State**: codegen = prompt + function signature; Q&A = paragraph + question; agentic = repo at `base_commit` + `problem_statement`; extraction = document text + key list.
- **Expected Outcome** (Golden Answer): codegen = hidden tests (3 per MBPP problem); Q&A = gold answer(s); agentic = `test_patch` / FAIL_TO_PASS; extraction = golden key→value JSON (exact-match fields only on the ExtractBench slice).
- **Difficulty**: no adopted seed labels difficulty per instance, so it is derived from a Calibration Run — the cheapest pinned configuration × 3 attempts per instance (models pinned in the model-matrix ticket). Tiers per task type by baseline pass rate: hard < ⅓ ≤ medium ≤ ⅔ < easy. Difficulty is a reported attribute, not a selection gate; it ships null and is filled post-calibration.

## Contamination policy

All public seeds are pre-2023 and heavily trained on, except the ExtractBench slice. v1 accepts this (reproducibility over novelty) and mandates disclosure: every published score and every report carries per-dataset contamination disclosure. Contamination-controlled datasets (LiveCodeBench-class) are post-v1.

## Vendoring and schema

- Frozen JSONL in-repo: `datasets/<type>/<seed>/instances.jsonl`, with `datasets/pins.json` (per-file sha256, source commit, license) and a reproducible fetch script. The repo is public, so every vendored dataset's license must permit redistribution (it does: Apache-2.0 / CC BY-SA with attribution / MIT).
- Task Instance envelope — the "A. Task Dataset" block, first defined here: `id`, `task_type`, `seed {name, version, license, source_url}`, `initial_state`, `expected_outcome`, `verifier {name, params}` (semantics fixed in ADR-0005; here only a pointer), `difficulty {tier, baseline_pass_rate, calibrated_at}` (null pre-calibration), `contamination {disclosed, notes}`. Run-level reproducibility rides on the harness configHash (ADR-0002).
- SWE-bench repo snapshots are not vendored; the harness clones at `base_commit` inside the sandbox.

## Considered options

- **Kleister (NDA + Charity) for extraction** — the canonical KIE benchmark, but rejected: neither repo declares a license (default all rights reserved), the official test labels were never released, and the data is 2021-era. Other extraction candidates: SROIE (license unverifiable at source), FUNSD (non-commercial terms), CORD (CC BY 4.0 but OCR image input), KVP10k (CDLA-Permissive-2.0 but image input + free key discovery, wrong shape), FieldBench (heterogeneous document licenses), ContextualAI extract-bench (MIT, too small). ExtractBench won the real-document slice on license + freshness + text-derivable input.
- **Full-size agentic set for the first report** — rejected for cost; Lite is adopted in full, but the first report runs a pinned 50-instance subset.
- **Contamination-controlled dataset selection** — rejected for v1: only LiveCodeBench offers it (codegen only), and it trades away reproducibility by being a moving target.

## Consequences

- The mechanical work — fetching, pinning, deriving, writing JSONL, the schema file, and the calibration run — lives in the "Freeze and vendor the v1 task datasets" task ticket; the calibration phase waits on the model matrix and the harness core.
- DROP's CC BY-SA requires attribution and share-alike: the vendored slice keeps its license notice in `pins.json`.
- Published scores before calibration carry no difficulty; after calibration they carry tiers and baseline pass rates.

## Amendment (2026-11-30, codegen-benchmark build #23)

The derivation rule above reads "codegen = prompt + function signature"; the frozen schema (#14) and the MBPP benchmark's Task Configuration (#23) refine it: the codegen Initial State also carries `test_setup_code` (empty on 499/500 instances), and the prompt template renders it as a setup section only when non-empty. The output rule — the model returns the complete function definition and nothing else — is part of the prompt template, pinned via `taskConfiguration` so a wording change moves the configHash (ADR-0002).

### Amendment to the amendment (2026-11-30, codegen-benchmark wrap-up #23)

Dataset disclosure, no re-freeze: mbpp-test-367 — the one instance with a non-empty `test_setup_code` — carries `function_signature: "def __init__(self, data)"` and `entry_point: "__init__"`, upstream's first `def` in a reference solution that class-defines `Node` before `is_tree_balanced`; the hidden tests call `is_tree_balanced`. The prompt's signature line therefore misstates the task, and the instance is winnable only by a submission that defines both. The #23 resolution's "structurally unwinnable as vendored" verdict was the verifier driver's execution order, not the data's (corrected in ADR-0005's #23 wrap-up amendment); the setup's CRLF line endings are upstream bytes and render verbatim. Disclosed here; the file stays byte-pinned, and calibration (#26) places the instance where the baseline pass rate lands.

## Amendment (2026-11-30, extraction-benchmark build #24)

The structured-extraction Task Benchmark (#24) registers **one benchmark id, `structured_extraction`, for both vendored seeds**. The ticket left the id structure open (two ids, or one id with a seed parameter); the deciding facts: both seeds share one Task Configuration — the same prompt template, the same verifier (`golden_fields_exact`), the same single-shot form — so a second registry id would duplicate the configHash (ADR-0002) rather than distinguish it; the summary/report/ledger tables group by benchmark id, and a task type is defined by its verification method (GLOSSARY), so one id keeps extraction one published aggregate; and the CI run plan (#32) and the Calibration Run (#26) name the task singular. The instance set is the union of the two frozen files, composed by one loader per seed in a pinned order — `extractbench-short-exact` first (the real-document exact-match slice; its 100 ids span the short and medium splits), `synthetic-v1` second (150 generated business documents) — so `--start/--end/--limit` slicing is stable across refreezes; instance ids stay seed-prefixed (`extractbench-*`, `synthetic-ext-*`). The prompt template renders the document plus one bullet per `initial_state.keys` key and pins the output format — one JSON object with exactly the listed keys, each value a string exactly as it appears in the document, no prose, no markdown fences — because ADR-0005 scores the raw output verbatim: formatting is the Task Configuration's job, and a fence-wrapped answer fails as malformed output (score 0, gate fail, attempt still counted). The verifier is pure and in-process, so this benchmark declares no preflight.

### Amendment to the amendment (2026-11-30, extraction-benchmark wrap-up #24)

The wrap-up check (540 tests, typecheck/lint/format/datasets green at HEAD) re-verified the #24 resolution's claims against the frozen seeds. Two prompt defects fixed, one dataset claim corrected; the scoring rule is unchanged.

**Flat keys.** The ExtractBench seed flattens nested schemas to dotted paths — 14 of the 100 instances carry them and 131 of the 1,346 golden fields, e.g. `vendor.address.street` — and the golden `expected_outcome.fields` keys are those literal dotted strings. The #24 template listed them as bare keys without saying so, so a model that emitted the conventional nested object failed every dotted key and, since the gate requires every key, those 14 instances. The template now states that the listed keys are literal, flat JSON keys: a key containing a dot is one key, not a nested object.

**Literal wording.** The #24 template asked for each value "exactly as it appears in the document". That is unsatisfiable for 164 of the 1,346 golden values (12.2%), spread over 72 of the 100 real-document instances: the freeze admitted a document when at least three kept values survived a punctuation/whitespace-insensitive `squash` check, while ADR-0005's verifier trims and compares case- and punctuation-sensitively. Of the 164, 46 become literal after collapsing whitespace (PDF line breaks), 26 differ only in whitespace placement, 81 need punctuation or character changes (line-joined addresses whose annotation carries a comma: `38 PARK AVENUE\nRUTHERFORD, NJ 07070` → `38 PARK AVENUE, RUTHERFORD, NJ 07070`; OCR variants such as `P 0`/`P.O.`), and 11 differ only in case. The 150 synthetic instances are unaffected (all 1,590 of their golden values are literal). The template now asks for values taken from the document without paraphrasing, with any line breaks inside a value joined into one line; it no longer claims a literal span. The prompt wording quoted in the #24 build amendment above is superseded by this template.

**Provenance corrigendum.** The seed directory and the table call this the "exact-match slice", but the freeze kept fields by upstream comparator whitelist, not by the exact comparator: across the 1,346 frozen fields the upstream `field_rules` comparators are `case_insensitive` 1,055, `address` 199, `name` 49, `enum` 31, `phone` 3, `exact` 9. All 164 non-literal values carry upstream `source_policy: "verbatim"`, so the gap is PDF text extraction (`unpdf`) versus the visual annotation, not computed fields. No re-freeze: the files stay byte-pinned and the exact comparison stands (ADR-0005 unchanged); calibration (#26) places the affected instances, and a future re-freeze can either tighten admission to literal presence or adopt a normalised extraction comparison (a scoring change that needs its own ADR-0005 amendment). `scripts/fetch-datasets.ts` and the extractbench pin's derivation now say string-comparator fields rather than exact-match fields.

## Amendment (2026-11-30, corpus-qa-benchmark build #25)

The corpus Q&A Task Benchmark (#25) registers **one benchmark id, `corpus_qa`**, for the frozen stratified DROP sample: one seed, one Task Configuration (prompt template + dataset path pinned verbatim, so a wording change moves the configHash, ADR-0002), and the summary/report tables group by benchmark id — the #24 reasoning applies unchanged, and the out-of-scope variants (multi-hop, open-corpus) would need their own ids and an ADR amendment if ever adopted. The prompt renders `initial_state.passage` + `initial_state.question` and pins the output format — the shortest exact span, or the number or date the question asks for, alone, no explanation — because ADR-0005 scores the raw output verbatim (whitespace-trimmed) against every gold candidate; the benchmark performs no answer normalization, and a verbose full-sentence answer scores its real partial F1 rather than being repaired. The verifier (`drop_em_f1`) is pure and in-process, so this benchmark declares no preflight.

**Strata on the tier seam.** The artifact row's only instance-level slice field is `difficultyTier` (ADR-0002), filled through the harness's `instanceTiers` seam, whose contract is "difficulty tier from the frozen dataset" — but calibration has not run, so every DROP row's `difficulty` is null and that contract yields an empty map. Ticket #25 names the dataset's stratification variable — the instance's `answer_types` (span / number / date) — as corpus Q&A's reporting slice, and the benchmark therefore exposes each instance's stratum through the tier seam (`"span"`, `"number"`, `"date"`; multi-type rows join with `+` in stored order), so summary's `byDifficultyTier` grouping reports corpus Q&A per stratum. This deliberately repurposes a seam named for Difficulty with a non-Difficulty attribute: pre-calibration it loses nothing (no tiers exist to displace), and GLOSSARY now carries **Stratum** for the concept. **When calibration (#26) fills Difficulty, the tier seam must carry difficulty again on every benchmark; for corpus Q&A the stratum slice then either moves to a dedicated seam, coexists in a compound label, or is dropped from rows — a reporting decision #26 must make explicitly, recorded here so the switch back is loud, not silent.**

## Amendment (2026-12-01, calibration fill #26)

The Calibration Run's fill path is `scripts/fetch-datasets.ts --difficulty <run-id>` (pure rule in `src/core/difficulty.ts`): it reads the run's `verifications.jsonl`, derives each instance's **Baseline Pass Rate** = gate-passing attempts ÷ attempts per instance (the run manifest's `params.epochs` — the Calibration Configuration's 3), tiers it per the thresholds above, and rewrites the frozen files in place. The thresholds compare as the exact doubles `1/3` and `2/3`, so rates computed as k/3 land inclusively: 1/3 and 2/3 are medium, and the reachable tiers at three attempts are 0→hard, 1/3→medium, 2/3→medium, 1→easy. `calibrated_at` is the run manifest's `updatedAt`.

**Fill contract.** Only instances the run verified get rewritten; a line not covered by the run keeps its exact bytes, so a file's sha256 moves only when its difficulty actually changes (a loop-form agentic run fills only the first-report 50; instances it never touched stay null — difficulty ships null until calibrated). The fill refuses loudly — for the whole run, before anything is written — when a covered instance's verification rows don't add up (wrong count, or an attempt without a verdict), when a run instance exists in none of the benchmark's files (config drift), or when the run's benchmark is model-layer (model instances carry no difficulty). Touched files are re-pinned in `pins.json` with `difficulty_calibration {run_id, calibrated_at, model, attempts_per_instance}` beside their new sha256; instances and Golden Answers stay byte-identical otherwise. Benchmark id → files is pinned in the script: `code_generation_mbpp` (1 file), `corpus_qa` (1), `structured_extraction` (both seeds), `agentic_repo_task` / `agentic_repo_task_single_shot` (both share instance ids across the full 300 and the first-report 50, so one single-shot run fills both).

**The tier seam is Difficulty's again.** The #25 amendment required this decision to be made explicitly when calibration filled: the `instanceTiers` seam returns to `instanceTiersOf` (difficulty from the frozen dataset) on **every** benchmark. Corpus Q&A's stratum slice **moves to a dedicated seam** — a new additive `Benchmark.instanceStrata` → artifact row `stratum` field (ADR-0002 amendment), carrying the same `answer_types` labels (`span` / `number` / `date`, multi-type joined with `+`). The compound-label option is rejected (composite keys would corrupt the published `byDifficultyTier` grouping it was meant to feed); dropping the slice is rejected (#25's per-stratum reporting survives at zero cost to the tier semantics). Only `corpus_qa` declares `instanceStrata`; the other task benchmarks expose difficulty only.

## Amendment (2026-12-01, calibration deferred — operator decision, #26)

v1 development stops before the Calibration Run. The derivation rule above is unchanged — a tier still comes only from a Calibration Run's baseline pass rate, written by the fill path in the amendment above — but the run is not executed, so the frozen datasets ship with what they have:

| seed | instances | difficulty |
|---|---|---|
| Corpus Q&A (DROP dev, stratified) | 300 | calibrated: 75 hard / 47 medium / 178 easy (`calibration.corpus-qa-20261201d`) |
| Code generation (MBPP test) | 500 | null |
| Structured extraction (synthetic + ExtractBench) | 150 + 100 | null |
| Agentic repo task (SWE-bench Lite) | 300 / first-report 50 | null |
| Model layer (MMLU-Pro) | 12,032 | null — model instances carry no difficulty at all |

Nothing is invented to cover the gap: no static heuristic (file size, test count, prompt length), no proxy tier, no extrapolation from the one calibrated run. A tier that did not come from a pass rate is not a tier, and mixing the two would make `byDifficultyTier` incomparable across columns.

Consequences downstream, all already the schema's default behaviour: attempt rows for the uncalibrated task types carry `difficultyTier: null`; `summary.json`'s `byDifficultyTier` **omits** null-tier rows (never bucketed as a fake tier), so a fully uncalibrated run reports no tier groups and the report's per-tier lines are absent rather than invented; published scores for those types report no difficulty; and per-tier comparisons have nothing to select on until calibration resumes (the resume recipe lives on #26). The tier/stratum split above is a schema decision, not a calibration outcome — it stands unchanged.
