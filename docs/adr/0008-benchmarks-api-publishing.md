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

## Amendment (2026-11-29, CI pipeline build #22)

The pipeline that runs the benchmark layers and publishes this API landed as
`.github/workflows/` (`quality.yml`, `ci.yml`, `benchmarks.yml`), `ci/plan.json`, and
four CLI seams: `scripts/ci-plan.ts` (expand the plan), `scripts/ci-fixture.ts` (dry-run
artifacts), `scripts/publish-runs.ts` (evidence copy → assemble), and the CLI's new
`--run-id`. Operational guide: `docs/ci.md`.

- **The publish tree is a branch** (`benchmarks-api`), not a `pages/` directory on
  `main` and not a rebuild-from-the-live-site. Each publish clones the branch, appends
  the run directories and `runs.json`, commits and pushes, then deploys that tree to
  Pages (`actions/deploy-pages`, Pages source = GitHub Actions). Append-only is then a
  property of git history, `main` stays free of generated artifacts, published evidence
  is auditable, and the custom-subdomain swap changes only the Pages configuration.
  The job clones or creates the branch itself; nothing is created by hand.
- **Dry-run is a dispatch mode, not a separate pipeline.** `mode: dry-run` (the
  default) generates fixture runs (`src/core/ci/fixture.ts`, typed against
  `RunSummary`/`ArtifactAttemptRow`) and publishes them to the scratch
  `benchmarks-api-dryrun` branch. It spends nothing, touches no public artifact, and
  exercises the same copy → assemble → index → commit path a real publish does.
  Fixtures are validated by the real assembler, and `scripts/publish-runs.test.ts` keeps
  that true — the public API never carries invented numbers.
- **`publish-runs` owns the CI ordering** ADR-0008 requires (copy evidence → then
  assemble), as one command for every run a dispatch produced: already-indexed runs are
  skipped (a retried publish job rewrites nothing), published evidence whose bytes
  differ from the artifact source refuses loudly, and each remaining run is copied then
  handed to the assembler, which stays the write authority. The assembler keeps its
  "verify, never copy" contract.
- **The run plan is a reviewed file** (`ci/plan.json`), not workflow YAML: entry =
  benchmark, model set (`"matrix"` minus exclusions), epochs, concurrency, spend cap,
  and the runner requirements (`requiresDocker`, `fetchModelDatasets`). `ci-plan.ts`
  validates it against the registry and the pinned matrix and expands it into the job
  matrix, so a typo fails the dispatch before a runner spends. `ci-plan.ts` reads
  registration lazily: expanding the plan does not load any dataset.
- **Run ids are readable and deterministic in CI** — `<yyyymmdd>-<github run id>-
  <benchmark>-<model>` via the new `--run-id` — because the run id is the published URL
  segment (`runs/<runId>/report.json`). `src/core/run-id.ts` constrains the shape to
  `[A-Za-z0-9][A-Za-z0-9._-]*`, so a run id can never leave its directory. Local runs
  keep the random UUID, and `--run-id` + `--resume-id` together are a usage error.
- **Same-day re-dispatches append rather than overwrite.** The run id carries the
  GitHub run id, so dispatching the same plan twice publishes two runs. The index's
  `latest` (append order) chooses between them; consumers select by `benchmarkId`/
  `layer` and take the latest. This is honest — two executions are two runs — and it is
  the reason a run id never contains anything but its own identity.
- **Runners**: `BENCH_RUNNER` repo variable (default `ubuntu-latest`), Docker required
  by entries that declare it, and `SWEBENCH_IMAGE_PREFIX` as ADR-0007's registry mirror.
  A Docker entry runs a preflight against `BENCH_MIN_DISK_GB` (default 100) because the
  50-instance SWE-bench subset pulls ~1–2 GB images per instance and cannot fit a hosted
  runner's ~14 GB; the refusal names the variable to change. `agentic` runs at
  concurrency 4, not 8, so four 4-CPU sandboxes do not oversubscribe a runner (the
  ADR-0007 wrap-up's Tool Cost contention note).
- **The quality gate is shared** (`quality.yml`, reusable): `datasets:validate` first
  (named in the UI), then `bun run check`, then the Docker fixtures pulled so the
  sandbox suites execute instead of skipping, then `bun test`, then actionlint over the
  workflow files. `ci.yml` calls it on push/PR; `benchmarks.yml` calls it as the first
  job of every dispatch, which is what puts the frozen-dataset gate (#14) between a
  stale pin and a published report.
- **GPQA (#28) is fetched in the job**, since it is fetched-not-vendored and absent from
  a fresh runner: `datasets:fetch --model-only`, then `datasets:validate`, then a
  refusal if `datasets/pins.json` changed beyond its `generated_at` stamp — upstream
  data moving is a deliberate re-freeze, never a CI side effect.
- **Publish semantics on failure**: runs publish independently, so one aborted cell does
  not withhold the runs that finished, but the publish job still goes red and the Pages
  deploy is skipped. The branch can therefore be ahead of the live site until the next
  successful dispatch — deliberate: the branch is the durable record, the site is a
  projection of it. A publish job also refuses up front when the workflow token cannot
  push, naming the repository setting.
- **Dispatch is manual only** (`workflow_dispatch`, `mode` defaults to `dry-run`), and
  the workflow serialises publishes under one concurrency group
  (`cancel-in-progress: false`): the index is append-only, so two publishers racing on
  the branch would conflict.
- **Recorded, not fixed**: `pins.json`'s `generated_at` is wall-clock, so the fetch
  comparison ignores that one line; `agentic_repo_task_single_shot` is calibration-only
  (#19/#26) and stays out of the plan; the plan's `maxSpendUsd` values are safety valves
  to review before the first real dispatch, and a capped run publishes partial coverage
  (raise the cap rather than accept a truncated run); the first real published run is a
  follow-up ticket, because it needs the owner's one-time repo setup (Pages, workflow
  permissions, secrets) and the task-layer benchmarks still being built (#23–#25).

## Amendment (2026-11-29, CI pipeline proof #22)

What the build actually proved before the ticket resolved, and what it deliberately
leaves unproven:

- **The publish path is proven with fixtures, end to end against a real git remote.**
  Three simulated dispatches mirroring the publish job's shell: the first created the
  orphan publish branch and wrote two runs, the second appended two more (`latest`
  advanced, all four reports present), and a replay of the second changed nothing and
  pushed nothing. The evidence copy → assemble → index → commit chain is therefore
  exercised, not assumed.
- **The publish rules are pinned by tests**, not by the workflow's shell:
  `scripts/publish-runs.test.ts` covers both layers, byte-identical evidence,
  idempotent replay (report bytes *and* inode unchanged), a tampered artifact source
  after publishing, an unfinished sibling run that refuses while the finished run
  publishes, a corrupted published copy, and a run id that tries to escape the tree.
  Fixture runs are written by `src/core/ci/fixture.ts` — compiler-checked against
  `RunSummary`/`ArtifactAttemptRow`, with aggregates that agree with their own rows —
  and validated by the real assembler, so a dry run exercises the same path a publish
  does.
- **The workflow files are linted** (actionlint, pinned image) as part of the quality
  gate, so the YAML that spends money is checked on every push instead of trusted by
  review.
- **A read-only workflow token fails at the top of the publish job**, naming
  "Read and write permissions" — this repository's default is `read`, and the
  alternative is failing at the final push of a long run.
- **Not proven here, by design**: Pages enablement, the repository's workflow
  permissions, the API secrets, and a real published run. They need the owner's
  one-time setup and a paid dispatch, and the task-layer benchmarks (#23–#25) have not
  landed — so the first real run, and the `ci/plan.json` entries for the remaining task
  benchmarks, are a follow-up ticket (`docs/ci.md` is the runbook).

## Amendment (2026-11-30, CI pipeline wrap-up #22)

The wrap-up check (full suite, typecheck, lint, format, datasets green at HEAD,
actionlint over all three workflows; every resolution claim re-verified against the
code) found two run-identity seams that bypassed their contracts, fixed at the seam:

- **`--resume-id` skipped the run-id shape gate.** Every other seam that accepts a run
  id (`--run-id`, publish-runs' `--run-id`, discovered artifact-directory names)
  asserts the `[A-Za-z0-9][A-Za-z0-9._-]*` shape; `--resume-id` joined its value into
  the artifact path raw, so `--resume-id ../x` could reopen a directory outside
  `--artifact-dir` — contradicting the invariant this amendment records ("a run id can
  never leave its directory"). The publish path was never reachable from this
  (publish-runs re-asserts every name it discovers), so the fix is defense-in-depth on
  the local seam, at the same gate `--run-id` already sits behind.
- **A CI run with `TOKENCAMP_VERSION` unset published `tokencampVersion: ""` into its
  manifest**, where `docs/ci.md` documents "null when unset": GitHub Actions renders an
  env mapping from an unset repository variable as `""`, and the CLI's `?? null` only
  converts `undefined`. The normalization now lives with the manifest contract
  (`tokencampVersionFromEnv` in `src/core/artifacts.ts`, pinned by tests): unset,
  empty, and whitespace-only all mean null.

Decision, considered on #15's facts and declined: **full settlement is not a publish
precondition.** The payload discloses settle gaps mechanically (`settleCoverage` →
"N of M attempts lack a settled cost"), so a partially settled run publishes honestly
labelled rather than being withheld; a gate would trade a whole run's evidence for a
settle hiccup, and the append-only tree would carry a hole nothing later fills.
Disclosure is the gate; consumers judge coverage from the payload.

Checked and fine: a dispatch where every run dies before writing artifacts downloads
zero artifacts, and `publish-runs.ts`'s own refusal ("no finished runs in artifacts")
is what goes red — no opaque tool error on that path.

## Amendment (2026-12-01, publishing deferred — operator decision)

No run is dispatched and nothing is published in v1 development. The contract at the
top of this ADR is unchanged; it stands as the design a resumed publish must satisfy,
not as a description of the current state. What actually exists today:

- **No publish branch, no Pages, no published tree.** No workflow has ever run
  (`main` is local-only), so there is no `runs.json`, no `runs/<runId>/` directory, and
  no origin serving anything. The `benchmarks-api` / `benchmarks-api-dryrun` branches
  described above are uncreated.
- **The pipeline, `ci/plan.json` and `scripts/publish-runs.ts` stay as built and
  reviewed.** `bun run ci:fixture` still writes the two fixture runs (a task-layer and a
  model-layer report) into a local artifact directory — that local tree is the only
  form the publish payload takes for now, and it never carries invented numbers into a
  public URL.
- **The owner-side prerequisites are deliberately not done** — Pages source, workflow
  write permission, `TOKENCAMP_API_KEY`, `TOKENCAMP_BASE_URL` and the optional
  variables. They stay on the repository-configuration ticket, and the pipeline keeps
  failing fast, naming the missing setting, if anything is ever dispatched.
- **`ci/plan.json`'s `maxSpendUsd` values are unreviewed safety valves, not agreed
  limits**, and no `BENCH_RUNNER` is chosen for the agentic layer — both were decisions
  that only had meaning alongside a dispatch.
- **ADR-0005's quality/CPET arithmetic that the report renders is now exercised only by
  fixtures and tests**, so its first contact with real run data is deferred with the
  publishing. That is a coverage gap to remember, not a defect: filling it needs a run.

The reason is scope, not capability. The effort's current definition of done stops at
implemented benchmarks plus a publish path that can be pointed at them; the contract
above remains the target for whoever resumes.
