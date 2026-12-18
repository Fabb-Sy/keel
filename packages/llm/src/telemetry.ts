/** Span metadata is allowlisted: these four keys only. Message bodies are never recorded. */
export interface LlmTelemetryMetadata {
  agent: string;
  promptVersion: string;
  model: string;
  route: "primary" | "fallback" | "embedding";
}

/**
 * AI SDK telemetry options. In `ai` v7 `telemetry` replaces the deprecated `experimental_telemetry`
 * alias; the allowlisted metadata travels as runtime context with every other key excluded.
 */
export function telemetryOptions(functionId: string, metadata: LlmTelemetryMetadata) {
  return {
    telemetry: {
      isEnabled: true,
      recordInputs: false,
      recordOutputs: false,
      functionId,
      includeRuntimeContext: { agent: true, promptVersion: true, model: true, route: true },
    },
    runtimeContext: {
      agent: metadata.agent,
      promptVersion: metadata.promptVersion,
      model: metadata.model,
      route: metadata.route,
    },
  } as const;
}
