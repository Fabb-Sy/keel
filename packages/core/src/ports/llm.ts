import type { Result } from "../result.js";

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

export interface LlmCallMeta {
  agent: string;
  promptVersion: string;
  /** Trace id for correlation; message bodies are never recorded on spans. */
  traceId?: string;
}

export type LlmError =
  | { kind: "refused"; detail: string }
  | { kind: "invalid_output"; detail: string }
  | { kind: "budget_exhausted" }
  | { kind: "context_too_long" };

/**
 * Model access behind routing, fallbacks and budgets. The model is chosen from config, never by
 * the caller. Transient provider failures are thrown as `RetryableError`.
 */
export interface LlmPort {
  /** Structured output: `parse` validates the model JSON (typically a Zod schema's `parse`). */
  generateObject<T>(input: {
    messages: readonly LlmMessage[];
    schemaName: string;
    jsonSchema: Record<string, unknown>;
    parse: (value: unknown) => T;
    meta: LlmCallMeta;
  }): Promise<Result<{ object: T; model: string; usage: LlmUsage }, LlmError>>;

  /** Embeds texts with the configured embedding model and dimensions (L2-normalised). */
  embed(input: {
    texts: readonly string[];
    purpose: "query" | "document";
    meta: LlmCallMeta;
  }): Promise<Result<{ vectors: number[][]; model: string; usage: LlmUsage }, LlmError>>;
}
