import type { PrivacyConfig, ProviderConfig } from "./config.js";
import { parseModelSpec } from "./model-spec.js";

export class TrainingPolicyError extends Error {
  override readonly name = "TrainingPolicyError";
}

/**
 * Startup guard (RND 3.5): a provider that may train on prompts is allowed only when
 * `LLM_ALLOW_TRAINING_PROVIDERS=true`, the data is synthetic and WhatsApp is not in production.
 * Throws so the process refuses to start; it never silently drops a route.
 */
export function assertTrainingPolicy(input: {
  providers: Readonly<Record<string, ProviderConfig>>;
  privacy: PrivacyConfig;
  /** Model specs that will actually be called. */
  specs: readonly string[];
}): void {
  const { privacy } = input;
  const reasons: string[] = [];
  if (privacy.allowTrainingProviders !== true) reasons.push("LLM_ALLOW_TRAINING_PROVIDERS=false");
  if (privacy.dataClass !== "synthetic") reasons.push("PRIVACY_DATA_CLASS=real");
  if (privacy.whatsappMode !== "test") reasons.push("WHATSAPP_MODE=production");

  const offending = input.specs.filter((spec) => {
    const { provider } = parseModelSpec(spec);
    const trains = Object.hasOwn(input.providers, provider)
      ? input.providers[provider]?.trainsOnData
      : undefined;
    if (typeof trains !== "boolean")
      throw new TrainingPolicyError(`unknown training policy for ${provider}`);
    return trains && reasons.length > 0;
  });
  if (offending.length > 0) {
    throw new TrainingPolicyError(
      `refusing to start: ${offending.join(", ")} may train on prompt data, which is not allowed when ${reasons.join(" or ")}`,
    );
  }
}
