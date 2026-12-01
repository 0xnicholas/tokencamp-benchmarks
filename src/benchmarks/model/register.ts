import { registerGpqaDiamondBenchmark, type GpqaBenchmarkOptions } from "./gpqa";
import { registerHumanEvalBenchmark, type HumanEvalBenchmarkOptions } from "./human-eval";
import { registerIfEvalBenchmark, type IfEvalBenchmarkOptions } from "./ifeval";
import { registerMmluProBenchmark, type MmluProBenchmarkOptions } from "./mmlu-pro";

/**
 * Registers the model layer's benchmarks (Token Economics) in the name-keyed
 * registry: `gpqa_diamond`, `mmlu_pro`, `human_eval`, `ifeval`. The CLI calls
 * this at startup so `--list` and registry lookups both see them; tests
 * register their own fixture-backed instances through the factories.
 */
export function registerModelBenchmarks(
  options: {
    readonly gpqa?: GpqaBenchmarkOptions;
    readonly mmluPro?: MmluProBenchmarkOptions;
    readonly humanEval?: HumanEvalBenchmarkOptions;
    readonly ifeval?: IfEvalBenchmarkOptions;
  } = {},
): void {
  registerGpqaDiamondBenchmark(options.gpqa ?? {});
  registerMmluProBenchmark(options.mmluPro ?? {});
  registerHumanEvalBenchmark(options.humanEval ?? {});
  registerIfEvalBenchmark(options.ifeval ?? {});
}
