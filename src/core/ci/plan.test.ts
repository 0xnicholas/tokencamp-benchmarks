import { describe, expect, test } from "bun:test";
import { expandRunPlan, parseRunPlan, PlanError, type PlanDeps } from "./plan";

const deps: PlanDeps = {
  benchmarkIds: ["gpqa_diamond", "mmlu_pro", "agentic_repo_task"],
  matrixModels: ["deepseek/deepseek-v4-pro", "zhipu/glm-5.3"],
  defaultEpochsOf: (benchmarkId) => (benchmarkId === "agentic_repo_task" ? 3 : 1),
};

function plan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format_version: 1,
    note: "test",
    runs: [{ id: "gpqa", benchmark: "gpqa_diamond", models: "matrix" }],
    ...overrides,
  };
}

describe("parseRunPlan", () => {
  test("fills the defaults the harness CLI would otherwise have to", () => {
    const parsed = parseRunPlan(plan(), deps);
    expect(parsed.entries).toEqual([
      {
        id: "gpqa",
        benchmark: "gpqa_diamond",
        models: ["deepseek/deepseek-v4-pro", "zhipu/glm-5.3"],
        epochs: 1,
        limit: null,
        concurrency: 8,
        maxSpendUsd: null,
        requiresDocker: false,
        fetchModelDatasets: false,
      },
    ]);
  });

  test("epochs default from the registered benchmark, not from a constant", () => {
    const parsed = parseRunPlan(
      plan({ runs: [{ id: "agentic", benchmark: "agentic_repo_task", models: "matrix" }] }),
      deps,
    );
    expect(parsed.entries[0]!.epochs).toBe(3);
  });

  test("an explicit model list is taken as-is; excludeModels trims the matrix", () => {
    const explicit = parseRunPlan(
      plan({ runs: [{ id: "x", benchmark: "gpqa_diamond", models: ["zhipu/glm-5.3"] }] }),
      deps,
    );
    expect(explicit.entries[0]!.models).toEqual(["zhipu/glm-5.3"]);

    const trimmed = parseRunPlan(
      plan({
        runs: [
          {
            id: "x",
            benchmark: "gpqa_diamond",
            models: "matrix",
            excludeModels: ["zhipu/glm-5.3"],
          },
        ],
      }),
      deps,
    );
    expect(trimmed.entries[0]!.models).toEqual(["deepseek/deepseek-v4-pro"]);
  });

  test("refuses a plan the registry or matrix does not back", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [plan({ format_version: 2 }), "format_version"],
      [plan({ runs: [] }), "non-empty runs array"],
      [
        plan({ runs: [{ id: "x", benchmark: "nope", models: "matrix" }] }),
        "not a registered benchmark",
      ],
      [
        plan({ runs: [{ id: "x", benchmark: "gpqa_diamond", models: ["gone/model"] }] }),
        "pinned matrix",
      ],
      [plan({ runs: [{ id: "x", benchmark: "gpqa_diamond", models: [] }] }), "non-empty array"],
      [plan({ runs: [{ id: "x", benchmark: "gpqa_diamond" }] }), "models expects"],
      [plan({ runs: [{ id: "X", benchmark: "gpqa_diamond", models: "matrix" }] }), ".id expects"],
      [
        plan({ runs: [{ id: "x", benchmark: "gpqa_diamond", models: "matrix", epoch: 3 }] }),
        "unknown key",
      ],
      [
        plan({ runs: [{ id: "x", benchmark: "gpqa_diamond", models: "matrix", epochs: 0 }] }),
        "positive integer",
      ],
      [
        plan({
          runs: [
            { id: "x", benchmark: "gpqa_diamond", models: "matrix" },
            { id: "x", benchmark: "mmlu_pro", models: "matrix" },
          ],
        }),
        "duplicate entry id",
      ],
      [
        plan({
          runs: [
            { id: "x", benchmark: "gpqa_diamond", models: ["zhipu/glm-5.3"], excludeModels: ["x"] },
          ],
        }),
        "only applies to",
      ],
      [
        plan({
          runs: [
            {
              id: "x",
              benchmark: "gpqa_diamond",
              models: "matrix",
              excludeModels: ["deepseek/deepseek-v4-pro", "zhipu/glm-5.3"],
            },
          ],
        }),
        "run nothing",
      ],
      [plan({ unknownTopLevel: 1 }), "unknown key"],
    ];
    for (const [input, message] of cases) {
      expect(() => parseRunPlan(input, deps)).toThrow(PlanError);
      expect(() => parseRunPlan(input, deps)).toThrow(message);
    }
  });
});

describe("expandRunPlan", () => {
  test("crosses entries with models into one job per configuration", () => {
    const parsed = parseRunPlan(
      plan({
        runs: [
          { id: "gpqa", benchmark: "gpqa_diamond", models: "matrix", epochs: 10, maxSpendUsd: 3 },
        ],
      }),
      deps,
    );
    const runs = expandRunPlan(parsed, { runStamp: "20261129-42" });
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual({
      planId: "gpqa",
      runId: "20261129-42-gpqa-diamond-deepseek-deepseek-v4-pro",
      benchmark: "gpqa_diamond",
      model: "deepseek/deepseek-v4-pro",
      args: [
        "--benchmark",
        "gpqa_diamond",
        "--model",
        "deepseek/deepseek-v4-pro",
        "--run-id",
        "20261129-42-gpqa-diamond-deepseek-deepseek-v4-pro",
        "--artifact-dir",
        "artifacts",
        "--epochs",
        "10",
        "--concurrency",
        "8",
        "--max-spend-usd",
        "3",
      ],
      requiresDocker: false,
      fetchModelDatasets: false,
      label: "gpqa · deepseek/deepseek-v4-pro",
    });
  });

  test("a dispatch filter narrows the expansion; limit and spend caps override the plan", () => {
    const parsed = parseRunPlan(
      plan({
        runs: [
          {
            id: "gpqa",
            benchmark: "gpqa_diamond",
            models: "matrix",
            limit: 50,
            requiresDocker: true,
            fetchModelDatasets: true,
          },
        ],
      }),
      deps,
    );
    const runs = expandRunPlan(parsed, {
      runStamp: "20261129-42",
      only: { benchmark: "gpqa_diamond", model: "zhipu/glm-5.3" },
      limit: 5,
      maxSpendUsd: 1.5,
      artifactDir: "artifacts/bench",
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.requiresDocker).toBe(true);
    expect(runs[0]!.fetchModelDatasets).toBe(true);
    expect(runs[0]!.args).toContain("artifacts/bench");
    expect(runs[0]!.args.join(" ")).toContain("--limit 5");
    expect(runs[0]!.args.join(" ")).toContain("--max-spend-usd 1.5");
    expect(runs[0]!.args.join(" ")).not.toContain("--limit 50");
  });

  test("a filter that matches nothing refuses instead of producing an empty matrix", () => {
    const parsed = parseRunPlan(plan(), deps);
    expect(() => expandRunPlan(parsed, { runStamp: "s", only: { benchmark: "mmlu_pro" } })).toThrow(
      "expanded to no runs",
    );
    expect(() => expandRunPlan(parsed, { runStamp: "s", only: { model: "zzz/zzz" } })).toThrow(
      "expanded to no runs",
    );
  });

  test("two entries for the same (benchmark, model) cannot share a dispatch", () => {
    const parsed = parseRunPlan(
      plan({
        runs: [
          { id: "full", benchmark: "gpqa_diamond", models: ["zhipu/glm-5.3"] },
          { id: "smoke", benchmark: "gpqa_diamond", models: ["zhipu/glm-5.3"], limit: 5 },
        ],
      }),
      deps,
    );
    expect(() => expandRunPlan(parsed, { runStamp: "20261129-42" })).toThrow("same run id");
  });

  test("a token a shell could mangle refuses before a command line exists", () => {
    const parsed = parseRunPlan(plan(), deps);
    expect(() =>
      expandRunPlan(parsed, { runStamp: "20261129-42", artifactDir: "artifacts/$(rm -rf /)" }),
    ).toThrow("cannot pass safely");
  });
});
