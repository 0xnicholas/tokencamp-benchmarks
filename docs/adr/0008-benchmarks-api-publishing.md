# Benchmarks API: public static JSON on GitHub Pages, not a backend service

The Task Economics Report renders on tokencamp-www's benchmarks page; this repo ships the machine-readable layer that page renders from. Resolved through grilling (issue #17); the report assembler and CI pipeline build tickets implement it. The API is public, read-only, unauthenticated, and served as static JSON from GitHub Pages — a versioned `report.json` contract, not harness internals — with every published run retained forever.

## Contract

- `/runs.json` — append-only runs index (`runId`, `date`, `gitSha`, `configHash`, `reportUrl`) plus a `latest` pointer. Never rewritten; new runs append.
- `/runs/<runId>/report.json` — the Report Payload, schema versioned by `format_version`: header KPI facts (headline CPET, effective tasks, waste share, frontier configs, per-type CPET range), model layer (quality / value / speed per matrix model, tier badges), task layer (per type: Pareto frontier, cost ranking, efficiency diagnosis, optimization suggestions), every score carrying ⚙/$/⧉ evidence refs to the run's artifacts.
- `/runs/<runId>/manifest.json`, `/runs/<runId>/summary.json`, `/runs/<runId>/results.jsonl` — public, immutable evidence records linked from scores.
- Consumers depend on `report.json` alone; `summary.json` stays a harness-shaped artifact exposed as evidence, free to evolve internally.

## Origin

Default origin `0xnicholas.github.io/tokencamp-benchmarks/`; a custom `benchmarks.<tokencamp domain>` lands once the tokencamp domain decision is made — an origin swap with paths unchanged, so published links survive.

## Considered options

- tokencamp-pro-hosted `/feed/benchmarks` — rejected for v1: real backend work (storage, upload API, endpoint) for no public-access gain; revisit if the portal wants to surface CPET.
- Raw artifact passthrough (`summary.json` as the contract) — rejected: harness internals become a breaking API; `report.json` is the stable seam (#13's assembler).
- Object storage (R2/S3) behind the same domain — the scale-out path if evidence files outgrow Pages; URL contract identical.
- Gated access — rejected: the feeds and the www site are public; auth would force the tokencamp-pro option.

## Consequences

- #8's standalone HTML artifact is retired; its agreed format becomes tokencamp-www's design spec (prototype branch `prototype/task-economics-report-format` is the reference).
- The report assembler consumes `summary.json` + manifest and emits `report.json` + the runs index (build ticket, blocked by the cost-module and evaluation-engine builds).
- The CI pipeline build ticket (run + publish to Pages) graduates the map's CI-infrastructure fog; runner requirements per ADR-0007.
- GLOSSARY: Benchmarks API and Report Payload added.

## Amendment (2026-11-28, report-assembler build #21)

Decisions made while implementing the assembler (`src/core/report/`, `scripts/assemble-report.ts`, commit e58078b):

- **Granularity**: one report per harness run (one `manifest.json` + `summary.json` pair). The payload's sections are plural-shaped — `taskLayer[].configs[]` across a type's configurations, `modelLayer[]` across matrix models — so a run covering several configurations fills them out without a schema change; today's runner produces one config per run, and the payload never invents cross-run data. Cross-run composition (the matrix leaderboard) is the runs index consumer's job.
- **Payload shape (format_version 1)**: top-level run identity (`runId`, `date`, `gitSha`, `configHash`, `benchmarkId`, `layer`, `epochs`, `temperature`) plus `evidence` — relative URLs into the run directory (`manifest.json`, `summary.json`, `results.jsonl`, `verifications.jsonl` when present) that survive the origin swap. A task-layer run renders `header` (headline flagship, effective tasks, waste share, frontier configs, per-type CPET range strip) and `taskLayer` (per type: configs with quality/taskSuccessRate/reliability/CPET/spend/effective/attempts/waste, `onFrontier` flag, `frontier`, `costRanking`, `diagnosis`, `suggestions`); a model-layer run renders `modelLayer` (tier badge, quality = primary score, value = quality per settled USD, `speed: null` until summary carries throughput, run cost, run-level metrics). `speed` stays null in v1: `summary.json` holds no throughput data, and the assembler consumes only summary + manifest.
- **Headline flagship rule**: the highest-quality frontier config, ties → cheapest CPET. A frontier config, so the headline cost is achievable without losing quality to a dominated config.
- **Money and rates round to 4dp** in the payload (display-contract precision); full precision stays in the published evidence files.
- **Diagnosis and suggestions are mechanical**: deterministic rules over the summary's own aggregates (waste split, attempts per effective task, per-tier CPET spread, unverified-spend and settle-gap disclosure; tier-exclusion economics and frontier-domination suggestions). Every number is traceable to a payload/evidence fact; suggestions are `[]` when nothing clears the bar — never invented. Tier facts are emitted only when the run covers exactly one task type (`byDifficultyTier` is run-wide, not per type).
- **Runs index entries** gain two additive fields beyond ADR-0008's `{runId, date, gitSha, configHash, reportUrl}`: `layer` and `benchmarkId`, so consumers route a report into the right leaderboard tab without fetching every `report.json`.
- **CI ordering enforced, not assumed**: the assembler verifies the run's evidence files are already copied into the publish tree and byte-identical (sha256) to the artifact source before writing anything — a report whose evidence links 404 or disagrees with the source is refused. Copy evidence → then assemble.
- **Refusals (loud, no payload)**: summary/manifest across different runs or disagreeing configHashes; a model-layer run with no `scores` block; a model outside the pinned matrix; a model-layer summary covering several models (run-level scores cannot be attributed per model); a `runs.json` duplicate runId, unsupported format version, or malformed body; `report.json` payload shape changes are caught by a whole-payload literal test.

## Amendment (2026-11-28, report-assembler wrap-up #21)

The wrap-up check (full suite, typecheck, lint, format, datasets green at HEAD) found nine defects under the fixtures — three on the publish path, six in the payload's own claims — plus one latent inconsistency, all fixed. The publish path now refuses before it writes and writes atomically; the payload refuses unsupported shapes and no longer publishes statements its numbers do not support.

Publish integrity (`scripts/assemble-report.ts`, `runs-index.ts`, new `atomic-write.ts`):

- **A refused publish could rewrite a published report.** The assembler wrote `report.json` *before* appending `runs.json`, so publishing the same run twice overwrote the already-published report (new `generatedAt`) and only then exited 2 on the duplicate — "a run publishes exactly once" held for the index alone. The duplicate/index check now runs before every write: a refused publish writes nothing, and the published report's bytes and inode stay untouched.
- **Writes were not atomic.** `writeFileSync` truncates in place: a crash mid-write leaves a truncated `runs.json`, which every later append then refuses forever (no repair path), or a truncated `report.json` served as the contract. Both artifacts now go to a same-directory temp file and rename over the target (POSIX-atomic).
- **A renamed/copied run directory published a stranded report.** The report is written under `--run-id` but indexed under `manifest.runId`; when they disagreed the report landed at a URL nothing listed, and the index's `reportUrl` 404'd. The assembler now refuses a manifest whose `runId` disagrees with the run id, before writing.

Payload truth (`src/core/report/payload.ts`):

- **The summary was not version-gated.** The manifest was; the summary was not. A `format_version: 2` summary published a v1 payload derived from fields the assembler does not understand, and a summary missing `configs` (or a group's `money`) crashed with a `TypeError` — exit 1 and a stack trace instead of a refusal. `requireSummary`/`requireMoney`/`requireGroup` refuse loudly, and an unsupported summary version joins the refusal list. (The malformed scores block got the same gate: it previously published a model entry with `undefined` fields dropped by `JSON.stringify`.)
- **A layer-less manifest published an empty payload.** `configSnapshot.layer` outside `task|model` rendered `header: null, taskLayer: null, modelLayer: null` and put the bogus layer on the index entry; it is now refused.
- **The tier-exclusion suggestion mispriced the exclusion when tiers do not partition the run.** `byDifficultyTier` skips rows with a null tier, so the remaining tiers' own spend ÷ effective is not "the run minus the excluded tier". The published CPET was wrong by the untiered share. The suggestion now subtracts the excluded tier from the run's aggregates — identical numbers when the tiers partition (as every fixture had), correct when they do not.
- **The domination sentence was false at equal quality.** Domination is quality ≥ and CPET ≤ with one strict; the message always said "higher quality (0.900 vs 0.900)" for the equal-quality case, which is reachable whenever two configurations pass every attempt. The message now names the axis that is actually better.
- **Exact ties were dropped from the frontier** although the documented rule (one strict improvement required) makes them non-dominated, and the tie silently produced a bogus domination claim. Ties now stay on the frontier.
- **The spend split counted unverified spend as gate-passing.** `wasteShare` excludes unverified spend from both sides, but `1 − wasteShare` was labelled gate-passing. The share now nets the unverified spend out; runs with no unverified spend are unchanged.

Latent: **the multi-type header named the wrong task type** — the headline's `taskType` read `entries[0]` rather than the flagship config's type. A run carries one benchmark id, so it could not fire today; fixed because the payload is deliberately plural-shaped.

Findings that are decisions, not defects:

- **Every pinned dataset carries `difficulty: null`** (SWE-bench Lite is pre-calibration, ADR-0003), so `byDifficultyTier` is `{}` in every real run and the per-tier diagnosis and tier-exclusion suggestion are inert until calibration (#26). The rules are exercised only by synthetic fixtures and will start firing when tiers land; no fake tier facts are emitted meanwhile.
- **`latest` means "last appended", not "newest by date"** — backfilling an older run moves the pointer backwards. Append order is publish order.
- **`generatedAt` is wall-clock**, so `report.json` is not byte-reproducible across assemblies. The payload shape (not its bytes) is pinned by the schema test; the duplicate-publish refusal is what keeps a published report from being regenerated.
- **Header `effectiveTasks` is run-wide.** The prototype's KPI card shows the flagship configuration's effective tasks against the run's best; the payload keeps the honest run-wide number and carries per-config `effectiveTasks` in the task layer, so www can render the ratio without a schema change.
- **Config ordering inherits `summary.configs` insertion order** (row append order, concurrency-dependent). Harmless at one configuration per run; array order is not part of the contract.
