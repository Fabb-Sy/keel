import type { LlmError, LlmMessage, LlmPort, LlmUsage, Result } from "@keel/core";
import { z } from "zod";

/** A Zod output schema with its JSON Schema rendered once at module load. */
export interface StructuredOutput<T> {
  name: string;
  schema: z.ZodType<T>;
  jsonSchema: Record<string, unknown>;
}

export function structuredOutput<T>(name: string, schema: z.ZodType<T>): StructuredOutput<T> {
  return { name, schema, jsonSchema: z.toJSONSchema(schema) as Record<string, unknown> };
}

/**
 * One structured call through the LLM port. Routing, the single repair retry and budgets live in
 * `packages/llm`; a returned error is permanent here and the agent turns it into a safe decision.
 */
export function generateStructured<T>(
  llm: LlmPort,
  input: {
    output: StructuredOutput<T>;
    messages: readonly LlmMessage[];
    agent: string;
    promptVersion: string;
  },
): Promise<Result<{ object: T; model: string; usage: LlmUsage }, LlmError>> {
  return llm.generateObject({
    messages: input.messages,
    schemaName: input.output.name,
    jsonSchema: input.output.jsonSchema,
    parse: (value) => input.output.schema.parse(value),
    meta: { agent: input.agent, promptVersion: input.promptVersion },
  });
}
