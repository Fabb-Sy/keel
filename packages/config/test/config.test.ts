import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_LLM_MODEL, loadConfig, parseConfig } from "../src/index.js";

const base = { DATABASE_URL: "postgres://keel:keel@localhost:5432/keel" };

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const config = loadConfig(base);
    expect(config.NODE_ENV).toBe("development");
    expect(config.KEEL_ROLES).toEqual(["api", "worker", "mcp"]);
    expect(config.PORT).toBe(3000);
    expect(config.PRIVACY_DATA_CLASS).toBe("synthetic");
    expect(config.LLM_ALLOW_TRAINING_PROVIDERS).toBe(false);
    expect(config.OUTBOUND_ENABLED).toBe(false);
    expect(config.LLM_DEFAULT_MODEL).toBe(DEFAULT_LLM_MODEL);
    expect(config.LLM_EMBEDDING_DIMENSIONS).toBe(768);
    expect(config.KB_VECTOR_BACKEND).toBe("pgvector");
    expect(config.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
  });

  it("parses roles, numbers and booleans from strings", () => {
    const config = loadConfig({
      ...base,
      KEEL_ROLES: " api , worker,api ",
      PORT: "8080",
      LLM_ALLOW_TRAINING_PROVIDERS: "true",
      OUTBOUND_ENABLED: "0",
      LLM_EMBEDDING_DIMENSIONS: "384",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:6006/v1/traces",
    });
    expect(config.KEEL_ROLES).toEqual(["api", "worker"]);
    expect(config.PORT).toBe(8080);
    expect(config.LLM_ALLOW_TRAINING_PROVIDERS).toBe(true);
    expect(config.OUTBOUND_ENABLED).toBe(false);
    expect(config.LLM_EMBEDDING_DIMENSIONS).toBe(384);
  });

  it("treats empty optional values as unset", () => {
    const config = loadConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "", TELEGRAM_BOT_TOKEN: "" });
    expect(config.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(config.TELEGRAM_BOT_TOKEN).toBeUndefined();
  });

  it("fails fast with a readable message listing every problem", () => {
    const run = () =>
      loadConfig({ KEEL_ROLES: "api,cron", PORT: "abc", PRIVACY_DATA_CLASS: "secret" });
    expect(run).toThrow(ConfigError);
    try {
      run();
    } catch (error) {
      const message = (error as ConfigError).message;
      expect(message).toMatch(/^Invalid configuration:/);
      expect(message).toContain("DATABASE_URL: is required");
      expect(message).toContain("KEEL_ROLES");
      expect(message).toContain("PORT");
      expect(message).toContain("PRIVACY_DATA_CLASS");
    }
  });

  it("rejects invalid booleans instead of guessing", () => {
    const result = parseConfig({ ...base, OUTBOUND_ENABLED: "maybe" });
    expect(result.ok).toBe(false);
  });

  it("refuses training-enabled providers with real data", () => {
    const result = parseConfig({
      ...base,
      PRIVACY_DATA_CLASS: "real",
      LLM_ALLOW_TRAINING_PROVIDERS: "true",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.issues.join("\n")).toContain(
        "LLM_ALLOW_TRAINING_PROVIDERS: must be false when PRIVACY_DATA_CLASS=real",
      );
    }
  });

  it("allows real data when training providers are disabled", () => {
    const config = loadConfig({
      ...base,
      PRIVACY_DATA_CLASS: "real",
      LLM_ALLOW_TRAINING_PROVIDERS: "false",
    });
    expect(config.PRIVACY_DATA_CLASS).toBe("real");
  });

  it("refuses training-enabled providers with production WhatsApp", () => {
    const result = parseConfig({
      ...base,
      WHATSAPP_MODE: "production",
      LLM_ALLOW_TRAINING_PROVIDERS: "true",
    });
    expect(result.ok).toBe(false);
  });

  it("rejects a non-postgres database URL", () => {
    expect(parseConfig({ DATABASE_URL: "mysql://localhost/keel" }).ok).toBe(false);
  });
});
