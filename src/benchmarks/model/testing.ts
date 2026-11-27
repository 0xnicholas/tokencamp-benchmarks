import type { GenerateCall, GenerateResult, GenerationResolver } from "../../core/types";

/**
 * A deterministic resolver for model-benchmark tests: it never touches the
 * network and answers from a callback keyed on the call. Test-only — production
 * resolvers live in `core/adapters`.
 */
export function makeStubResolver(
  options: {
    readonly contentFor?: (call: GenerateCall) => string | null;
    readonly latencyMs?: number;
  } = {},
): { resolver: GenerationResolver; calls: GenerateCall[] } {
  const calls: GenerateCall[] = [];
  const resolver: GenerationResolver = {
    providerFor: () => "stub",
    generate: async (call: GenerateCall): Promise<GenerateResult> => {
      calls.push(call);
      const content = options.contentFor?.(call) ?? "";
      return {
        content,
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 0,
          reasoningTokens: 0,
        },
        finishReason: "stop",
        latencyMs: options.latencyMs ?? 5,
        providerResponseId: `stub-${calls.length}`,
        traceId: `${call.runId}.${call.epoch}.${call.instanceId}.1`,
        taskId: null,
        costAttribution: null,
        toolCalls: [],
      };
    },
  };
  return { resolver, calls };
}
