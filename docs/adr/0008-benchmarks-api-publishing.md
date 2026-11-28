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
