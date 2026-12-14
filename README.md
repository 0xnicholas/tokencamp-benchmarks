# tokencamp-benchmarks

English | [简体中文](README_cn.md)

A benchmark platform that measures the two economics of intelligence resources, through the tokencamp API:

- **Token Economics** — what capability a model delivers per unit of spend. Measured by **Model Benchmarks**: single-shot model calls (quality, cost, speed) against capability datasets.
- **Task Economics** — how efficiently intelligence converts into finished work. Measured by **Task Benchmarks**: complete Task Configurations (model + prompt + tools + agent loop + runtime) against task datasets, scored with a deterministic Quality Gate and priced in **CPET** (Cost Per Effective Task).

Terminology is defined precisely in [GLOSSARY.md](GLOSSARY.md); design decisions live in [docs/adr/](docs/adr/).

> **Status (v1, 2026-12):** all benchmarks and the harness are implemented; publishing is deferred (ADR-0008). Nothing has been dispatched, and no run is published yet. The quality CI runs on every push; benchmark runs cost real money and only happen on a manual dispatch.

## Benchmarks

Every run goes through the tokencamp API (ADR-0004). Costs come from tokencamp's per-request settle, anchored against a [pinned price table](prices/prices.json) for reproducibility.

### Model layer (single-shot)

| id | dataset | size | scoring |
|---|---|---|---|
| `mmlu_pro` | MMLU-Pro test split | 12,032 | 5-shot CoT, exact match |
| `human_eval` | HumanEval | 164 | unit tests, pass@k in a no-network sandbox |
| `ifeval` | IFEval | 541 | 25 constraint checkers, the four canonical metrics |
| `gpqa_diamond` | GPQA-Diamond (not vendored — gated upstream) | 198 | exact match; fetch with `bun scripts/fetch-datasets.ts --model-only` |

### Task layer

| id | dataset | size | notes |
|---|---|---|---|
| `code_generation_mbpp` | MBPP test split | 500 | unit-test verifier in the sandbox |
| `corpus_qa` | DROP dev, stratified | 300 | span / number / date answers |
| `structured_extraction` | ExtractBench slice + in-house synthetic | 100 + 150 | deterministic field matching |
| `agentic_repo_task` | SWE-bench Lite | 300 (first report: 50) | full agent loop; repo snapshot is a Docker eval image; 50-instance subset drives the first report |

Dataset provenance, derivation rules, licenses, and re-freezing: [datasets/README.md](datasets/README.md).

## Model matrix

[models/matrix.json](models/matrix.json) pins the nine matrix models (tokencamp catalog ids, dated — no rolling aliases) across three Price Tiers: **Budget**, **Standard**, **Premium**. Every matrix model runs the model benchmarks and is a legal model inside any task configuration. Nothing outside the matrix runs. The pinned calibration configuration is `zhipu/glm-5.3-flash` (cheapest Budget-tier model, single-shot).

## Using the harness

Requires [Bun](https://bun.sh). Set `TOKENCAMP_API_KEY` and `TOKENCAMP_BASE_URL` in the environment (a local `.env` works).

```bash
bun install

# run one benchmark against one matrix model
bun run bench -- --benchmark mmlu_pro --model zhipu/glm-5.3 --limit 100
bun run bench -- --list          # all registered benchmark ids

# useful flags: --epochs --concurrency --artifact-dir --run-id / --resume-id
#               --max-spend-usd (stop spending at the budget)

# datasets
bun run datasets:validate        # CI gate: envelopes + pins.json sha256/counts/licenses
bun run datasets:fetch           # re-freeze seeds into .cache/datasets
bun run datasets:pin-digests     # resolve SWE-bench image digests (needs a registry)

# quality
bun run check                    # typecheck + lint + format + dataset validation
bun test
```

Each run writes an immutable **Run Artifact** (manifest, per-attempt rows, summary — ADR-0002) that every published score links back to.

## CI and publishing

Two GitHub Actions workflows (details and runbook: [docs/ci.md](docs/ci.md)):

- **quality** (`ci.yml` / `quality.yml`) — on every push and PR: dataset validation, `bun run check`, `bun test`, actionlint.
- **benchmarks** (`benchmarks.yml`) — manual dispatch only. Expands [ci/plan.json](ci/plan.json) (the reviewed run wave: benchmark × model × epochs × spend cap) into one job per configuration, then publishes the append-only **Benchmarks API** tree to the `benchmarks-api` branch and GitHub Pages. `dry-run` mode exercises the whole publish path with fixtures against `benchmarks-api-dryrun`, spending nothing.

## Repository layout

```
src/            harness: core engine + benchmark implementations
scripts/        dataset freeze, report assembly, publishing, CI helpers
datasets/       frozen Task/Model datasets + schema + pins.json
models/         the pinned model matrix
prices/         the pinned price table
ci/             plan.json — the reviewed benchmark run wave
docs/adr/       architecture decision records (0001–0008)
GLOSSARY.md     the domain vocabulary, precisely defined
```

## License

[MIT](LICENSE).
