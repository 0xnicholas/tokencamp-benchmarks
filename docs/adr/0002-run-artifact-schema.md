# Run artifact: attempt-level JSONL plus manifest, not folded parquet

Every published score must link back to its evidence, so the run artifact is the harness's output contract. OpenRouter's harness (our structural reference) writes one versioned parquet per run, one row per sample×epoch with retries folded in, and writes nothing until the run completes — a crash loses everything. We decided instead on a run directory `<artifact-dir>/<runId>/` holding three files: `manifest.json` (`format_version`, `configHash` over the config snapshot, price-table ref, params, git sha, run id, date), `results.jsonl` (one line per attempt — instance id, epoch, attempt index, status, output, usage including cache tokens, cost, trace id, latency, provider response id, verification (gate, score, per-unit detail — ADR-0005) — appended as attempts complete), and `summary.json` (aggregates, rewritten at run end and on resume).

CPET is defined as total spend across all attempts ÷ effective tasks, so attempt-level rows are required data, not a nicety — folding retries into one row loses them. JSONL is append-only: a crashed run keeps its completed attempts, and `--resume-id` reopens the same directory, refuses on `configHash` mismatch, and skips completed instance ids. Parquet written as one buffer can do none of that. We kept the reference's `format_version` and reproducibility discipline in the manifest.

**Considered options**: mirror the reference exactly (one folded parquet per run) — rejected, it drops the attempt granularity CPET needs and persists nothing until completion. Attempt-level parquet — rejected for v1, since a whole-buffer write needs a stream writer to resume, for no gain at v1 scale; revisit when the dataset volume outgrows JSONL.

## Amendment (2026-11-26, cost-module build #13)

Two clarifications from implementing the artifact store:

- **configHash contents**: the hash is sha256 over the canonical (key-sorted) JSON of what defines the run — benchmark id, layer, model, temperature, params (excluding `artifactDir`/`resumeId`, which are artifact identity, not config), the price-table ref (`prices/prices.json@sha256:<hex>`), git sha, tokencamp version, and the catalog snapshot hash. `runId` and wall-clock date stay in the manifest unhashed: hashing them would make any later-day resume refuse on mismatch, contradicting the resume discipline above. Resume recomputes the hash from current config and refuses on drift (price-table pin included, per ADR-0006).
- **Verification layout**: attempt rows append to `results.jsonl` the moment they are recorded (crash-safety, cost complete) — but verification runs after recording. Verdicts therefore live in a second append-only stream, `verifications.jsonl` (lines of `{instanceId, epoch, attempt, verification}`), joined onto rows by `(instanceId, epoch, attempt)` at read time; the attempt row's `verification` field (ADR-0005) is satisfied on disk and in memory. The Evaluation Engine writes verdicts through `RunArtifactStore.appendVerification`.

**Consequences**: this schema is the input contract for the Task Economics Report prototype (#8) and for the Benchmarks API (fog). Accuracy aggregation is fixed in ADR-0005 and CPET is #9's; `summary.json`'s assembler stays pluggable.

## Amendment (2026-11-27, model-layer score seam, slice #28 of #20)

`summary.json` gains a nullable **`scores`** block — `{primary: {value, weight} | null, runLevel: [{name, metrics}]}` — holding the model layer's run-level scores (overall accuracy, per-category accuracy; pass@k joins it with the HumanEval slice). `RunArtifactStore.writeSummary(scores)` writes it from the benchmark's `runLevelScores`/`primaryScore` hooks, computed over **every stored row** through `core/scores.ts`, so a resumed run's summary covers the attempts it resumed from rather than only the slice it re-ran.

Task-layer quality stays where it was (`quality`/`configs`, ADR-0005): a Model Benchmark has no Quality Gate, no Effective Task and no CPET (GLOSSARY keeps those task-layer), so `verifyOutcome` stays null for model benchmarks and the two aggregates are never merged. The block is additive; `format_version` stays 1.
