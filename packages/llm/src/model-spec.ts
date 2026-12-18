/** A model reference in `provider:modelId` form, for example `groq:<model>` or `ollama:<name>:<tag>`. */
export interface ModelSpec {
  /** Provider name as declared in `LlmConfig.providers`. */
  provider: string;
  /** Exact provider model ID. May itself contain `:` (Ollama tags). */
  modelId: string;
}

/** Splits on the first `:` only, so `ollama:name:tag` is provider `ollama`, model `name:tag`. */
export function parseModelSpec(spec: string): ModelSpec {
  const index = spec.indexOf(":");
  const provider = index > 0 ? spec.slice(0, index).trim() : "";
  const modelId = index > 0 ? spec.slice(index + 1).trim() : "";
  if (provider === "" || modelId === "") {
    throw new Error(`invalid model spec "${spec}": expected "provider:modelId"`);
  }
  if (/[-:]latest$/i.test(modelId)) throw new Error("model must use a pinned ID");
  return { provider, modelId };
}

export function formatModelSpec(spec: ModelSpec): string {
  return `${spec.provider}:${spec.modelId}`;
}
