import { registerGpqaDiamondBenchmark, type GpqaBenchmarkOptions } from "./gpqa";
import { registerMmluProBenchmark, type MmluProBenchmarkOptions } from "./mmlu-pro";

/**
 * Registers the model layer's benchmarks (Token Economics) in the name-keyed
 * registry: `gpqa_diamond`, `mmlu_pro`. The CLI calls this at startup so
 * `--list` and registry lookups both see them; tests register their own
 * fixture-backed instances through the factories.
 */
export function registerModelBenchmarks(
  options: {
    readonly gpqa?: GpqaBenchmarkOptions;
    readonly mmluPro?: MmluProBenchmarkOptions;
  } = {},
): void {
  registerGpqaDiamondBenchmark(options.gpqa ?? {});
  registerMmluProBenchmark(options.mmluPro ?? {});
}
