import type { z } from "zod";
import { type Config, envSchema } from "./env.js";

/** Thrown when the environment is invalid. The message lists every problem, one per line. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.issues = issues;
  }
}

export type EnvSource = Record<string, string | undefined>;

function formatIssue(issue: z.core.$ZodIssue): string {
  const key = issue.path.length > 0 ? issue.path.join(".") : "(env)";
  return `${key}: ${issue.message}`;
}

/** Parses and validates the environment. Returns a discriminated result, never throws. */
export function parseConfig(
  env: EnvSource,
): { ok: true; value: Config } | { ok: false; error: ConfigError } {
  const result = envSchema.safeParse(env);
  if (result.success) return { ok: true, value: Object.freeze(result.data) };
  return { ok: false, error: new ConfigError(result.error.issues.map(formatIssue)) };
}

/** Parses `process.env` (or the given source) once at boot and throws `ConfigError` if invalid. */
export function loadConfig(env: EnvSource = process.env): Config {
  const result = parseConfig(env);
  if (!result.ok) throw result.error;
  return result.value;
}
