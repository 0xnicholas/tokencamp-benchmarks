# tokencamp-benchmarks

English | [简体中文](#简体中文)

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

---

# 简体中文

[English](#tokencamp-benchmarks) | 简体中文

一个衡量智能资源两种经济性的基准平台，全部通过 tokencamp API 运行：

- **Token Economics（令牌经济学）** — 每单位花费能买到多少模型能力。由 **Model Benchmark（模型基准）** 衡量：对能力数据集的单次模型调用（质量、成本、速度）。
- **Task Economics（任务经济学）** — 智能转化为业务成果的效率。由 **Task Benchmark（任务基准）** 衡量：完整的任务配置（模型 + 提示词 + 工具 + 智能体循环 + 运行时）对任务数据集，用确定性质量门（Quality Gate）评分，以 **CPET**（每有效任务成本，Cost Per Effective Task）计价。

术语在 [GLOSSARY.md](GLOSSARY.md) 中有精确定义；设计决策见 [docs/adr/](docs/adr/)。

> **状态（v1，2026-12）：** 所有基准与 harness 均已实现；发布暂缓（ADR-0008）。尚未发起任何跑分，也没有发布任何结果。质量 CI 在每次推送时运行；跑分有真实成本，仅在手动触发时执行。

## 基准

每次运行都经过 tokencamp API（ADR-0004）。成本来自 tokencamp 的按请求结算，并以[固定价格表](prices/prices.json)锚定，保证可复现。

### 模型层（单次调用）

| id | 数据集 | 规模 | 评分方式 |
|---|---|---|---|
| `mmlu_pro` | MMLU-Pro 测试集 | 12,032 | 5-shot CoT，精确匹配 |
| `human_eval` | HumanEval | 164 | 无网络沙箱内跑单元测试，pass@k |
| `ifeval` | IFEval | 541 | 25 个约束检查器，四项标准指标 |
| `gpqa_diamond` | GPQA-Diamond（不入库 — 上游受限） | 198 | 精确匹配；用 `bun scripts/fetch-datasets.ts --model-only` 获取 |

### 任务层

| id | 数据集 | 规模 | 说明 |
|---|---|---|---|
| `code_generation_mbpp` | MBPP 测试集 | 500 | 沙箱内单元测试验证器 |
| `corpus_qa` | DROP dev，分层抽样 | 300 | 答案类型：片段 / 数字 / 日期 |
| `structured_extraction` | ExtractBench 切片 + 自研合成数据 | 100 + 150 | 确定性字段匹配 |
| `agentic_repo_task` | SWE-bench Lite | 300（首份报告：50） | 完整智能体循环；仓库快照即 Docker 评测镜像；50 条子集驱动首份报告 |

数据集来源、派生规则、许可证与重新冻结流程：[datasets/README.md](datasets/README.md)。

## 模型矩阵

[models/matrix.json](models/matrix.json) 固定了九个矩阵模型（tokencamp 目录 id，带日期 — 不用滚动别名），分三个价格档位：**Budget（低成本）**、**Standard（标准成本）**、**Premium（高性能、高成本）**。每个矩阵模型都要跑模型基准，且是任何任务配置中的合法模型。矩阵之外的模型不能跑。固定校准配置为 `zhipu/glm-5.3-flash`（最便宜的 Budget 档模型，单次调用）。

## 使用 harness

需要 [Bun](https://bun.sh)。在环境中设置 `TOKENCAMP_API_KEY` 和 `TOKENCAMP_BASE_URL`（本地 `.env` 即可）。

```bash
bun install

# 用一个矩阵模型跑一个基准
bun run bench -- --benchmark mmlu_pro --model zhipu/glm-5.3 --limit 100
bun run bench -- --list          # 列出所有已注册的基准 id

# 常用参数：--epochs --concurrency --artifact-dir --run-id / --resume-id
#               --max-spend-usd（到达预算即停止花费）

# 数据集
bun run datasets:validate        # CI 门禁：数据信封 + pins.json 的 sha256/数量/许可证
bun run datasets:fetch           # 将种子数据重新冻结到 .cache/datasets
bun run datasets:pin-digests     # 解析 SWE-bench 镜像 digest（需要可访问的 registry）

# 质量
bun run check                    # 类型检查 + lint + 格式化 + 数据集校验
bun test
```

每次运行都会写入不可变的 **Run Artifact（运行产物）**（清单、逐次尝试记录、汇总 — ADR-0002），每个已发布的分数都能回溯到它。

## CI 与发布

两个 GitHub Actions 工作流（细节与操作手册：[docs/ci.md](docs/ci.md)）：

- **quality**（`ci.yml` / `quality.yml`）— 每次推送与 PR：数据集校验、`bun run check`、`bun test`、actionlint。
- **benchmarks**（`benchmarks.yml`）— 仅手动触发。将 [ci/plan.json](ci/plan.json)（经评审的跑分计划：基准 × 模型 × 轮次 × 花费上限）展开为每个配置一个任务，然后把只追加的 **Benchmarks API** 树发布到 `benchmarks-api` 分支和 GitHub Pages。`dry-run` 模式用 fixture 在 `benchmarks-api-dryrun` 分支上走完整发布路径，不花一分钱。

## 仓库结构

```
src/            harness：核心引擎 + 各基准实现
scripts/        数据集冻结、报告组装、发布、CI 辅助脚本
datasets/       冻结的任务/模型数据集 + schema + pins.json
models/         固定的模型矩阵
prices/         固定的价格表
ci/             plan.json — 经评审的跑分计划
docs/adr/       架构决策记录（0001–0008）
GLOSSARY.md     领域术语的精确定义
```

## 许可证

[MIT](LICENSE)。
