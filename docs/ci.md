# CI: benchmark runs and the Benchmarks API

Two workflows, both in `.github/workflows/`, both gated on the same quality check.

| workflow                | trigger                     | what it does                                                                                                                                                  |
| ----------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml` (`quality.yml`) | push to `main`, pull request | `bun run datasets:validate`, `bun run check`, `bun test` (with the Docker fixtures pulled so the sandbox suites run), actionlint over the workflow files.        |
| `benchmarks.yml`         | manual dispatch only        | quality gate → expand `ci/plan.json` → one job per (benchmark, model) → publish the API tree → deploy GitHub Pages.                                             |

Benchmark runs cost real money and published artifacts are append-only, so nothing
runs or publishes without a human dispatching it.

**Status (2026-12-01): publishing is deferred.** v1 development stops at implemented
benchmarks plus this pipeline. Nothing is dispatched, no run is published, no Pages
origin exists, and the owner-side setup below is deliberately not done — read the rest
of this file as the reference runbook for a resumed publish (ADR-0008 deferral
amendment). The quality workflows (`ci.yml` / `quality.yml`) are unaffected and run on
every push and pull request.

## One-time setup (repo owner — deferred, reference only)

1. **Enable Pages**: Settings → Pages → Build and deployment → Source: **GitHub Actions**.
   Default origin: `https://0xnicholas.github.io/tokencamp-benchmarks/`.
2. **Let the workflow push the publish branch**: Settings → Actions → General →
   Workflow permissions → **Read and write permissions**. Without it the publish job
   stops at its "Verify publish access" preflight and names this setting.
3. **Secret** `TOKENCAMP_API_KEY` — the `benchmarks-runs` workspace key (ticket #15).
4. **Variables** (Settings → Secrets and variables → Actions → Variables):

   | variable                | required | meaning                                                                    |
   | ----------------------- | -------- | -------------------------------------------------------------------------- |
   | `TOKENCAMP_BASE_URL`    | yes      | The tokencamp API base URL (the job refuses before spending without it).    |
   | `TOKENCAMP_VERSION`     | no       | Gateway version pinned into each run's manifest (null when unset).          |
   | `SWEBENCH_IMAGE_PREFIX` | no       | Docker registry mirror prefix for sandbox images (ADR-0007).                |
   | `BENCH_RUNNER`          | no       | Runner label for benchmark jobs (default `ubuntu-latest`).                  |
   | `BENCH_MIN_DISK_GB`     | no       | Free-disk floor for Docker entries (default 100).                           |

No publish branch is created by hand: the first publish creates `benchmarks-api`,
dry runs create `benchmarks-api-dryrun`.

## Dispatching

Actions → **benchmarks** → Run workflow.

- `mode`: `dry-run` (default) or `publish`.
- `benchmark`, `model`: narrow the plan (empty = every entry in `ci/plan.json`).
- `limit`: per-run instance limit, for a smoke dispatch.
- `max_spend_usd`: per-run spend cap override.

A **dry run** writes fixture runs to the `benchmarks-api-dryrun` branch and uploads
the resulting tree as the `benchmarks-api-tree` artifact. It never spends, never
touches Pages, and never writes to the public API. Use it to prove a workflow change.

A **publish** run executes the plan, appends every finished run to the publish tree,
and deploys it. The `maxSpendUsd` values in `ci/plan.json` are safety valves, not
estimates: a run that hits its cap still publishes, with partial coverage — raise the
cap rather than accept a truncated run.

`ci/plan.json` is the run set, reviewed like code. Adding a benchmark to a wave is a
one-line diff there, not a workflow edit.

## What publishes

`runs.json` plus `runs/<runId>/{report.json, manifest.json, summary.json,
results.jsonl[, verifications.jsonl]}` on the publish branch — the tree Pages serves.

Append-only: a run publishes once. `scripts/publish-runs.ts` skips a run already in
the index, and refuses to overwrite published evidence whose bytes differ from the
artifact source (ADR-0008).

## When it goes red

- **Publish job red, some runs published** — read the refusal lines. A run with no
  `summary.json` (cancelled, crashed) cannot publish; the runs that finished still do.
  The Pages deploy is skipped, so the branch can be ahead of the live site until the
  next successful publish.
- **Run job red** — the harness aborted that run (systemic 4xx, environment). Its
  partial artifacts are uploaded under the run id for diagnosis; the run itself does not
  publish.
- **Docker preflight red** — the runner cannot hold the sandbox images. Point
  `BENCH_RUNNER` at a larger or self-hosted runner (the 50-image SWE-bench subset needs
  far more than a hosted runner's ~14 GB).
- **"datasets/pins.json changed beyond generated_at"** — upstream data moved. Re-freeze
  deliberately (`bun run datasets:fetch --model-only`), review the diff, commit it. CI
  will not re-freeze silently.
