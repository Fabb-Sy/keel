import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_KB_MIN_SCORE,
  DEFAULT_LLM_MODEL,
  loadConfig,
  parseConfig,
} from "../src/index.js";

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
      LLM_EMBEDDING_DIMENSIONS: "768",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:6006/v1/traces",
    });
    expect(config.KEEL_ROLES).toEqual(["api", "worker"]);
    expect(config.PORT).toBe(8080);
    expect(config.LLM_ALLOW_TRAINING_PROVIDERS).toBe(true);
    expect(config.OUTBOUND_ENABLED).toBe(false);
    expect(config.LLM_EMBEDDING_DIMENSIONS).toBe(768);
  });

  it("treats empty optional values as unset", () => {
    const config = loadConfig({
      ...base,
      OTEL_EXPORTER_OTLP_ENDPOINT: "",
      TELEGRAM_BOT_TOKEN: "",
      LLM_DAILY_REQUEST_BUDGET: "",
    });
    expect(config.LLM_DAILY_REQUEST_BUDGET).toBeUndefined();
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

  it.each([
    { DATABASE_URL: "postgres://" },
    { LLM_DAILY_REQUEST_BUDGET: "0" },
    { LLM_EMBEDDING_DIMENSIONS: "384" },
    { LLM_DEFAULT_MODEL: "example-latest" },
    { TELEGRAM_BOT_TOKEN: "first,second" },
    { WHATSAPP_PHONE_NUMBER_ID: "123 456" },
  ])("rejects incompatible configuration %o", (input) => {
    expect(parseConfig({ ...base, ...input }).ok).toBe(false);
  });

  it.each([
    { NODE_ENV: "production" },
    { KEEL_PROFILE: "edge-termux" },
    { KEEL_PROFILE: "vps-docker" },
  ])("requires a release and pseudonym key for %o", (input) => {
    const env = { ...base, ...input };
    const key = "x".repeat(32);
    expect(() => loadConfig({ ...env, KEEL_RELEASE: "v1" })).toThrow("LOG_PSEUDONYM_KEY");
    expect(() => loadConfig({ ...env, LOG_PSEUDONYM_KEY: key })).toThrow("KEEL_RELEASE");
    expect(loadConfig({ ...env, KEEL_RELEASE: "v1", LOG_PSEUDONYM_KEY: key }).KEEL_RELEASE).toBe(
      "v1",
    );
  });

  it("keeps invalid credentials out of config errors", () => {
    const result = parseConfig({
      ...base,
      LOG_PSEUDONYM_KEY: "private-value",
      TELEGRAM_BOT_TOKEN: "private-value,second",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).not.toContain("private-value");
  });

  it("parses the retrieval threshold and staff chat, empty meaning the defaults", () => {
    const defaults = loadConfig({ ...base, KB_MIN_SCORE: "", TELEGRAM_STAFF_CHAT_ID: "" });
    expect(defaults.KB_MIN_SCORE).toBe(DEFAULT_KB_MIN_SCORE);
    expect(defaults.TELEGRAM_STAFF_CHAT_ID).toBeUndefined();
    const set = loadConfig({
      ...base,
      KB_MIN_SCORE: "0.015",
      TELEGRAM_STAFF_CHAT_ID: "-1001234567890",
    });
    expect(set.KB_MIN_SCORE).toBe(0.015);
    expect(set.TELEGRAM_STAFF_CHAT_ID).toBe("-1001234567890");
    expect(
      loadConfig({ ...base, TELEGRAM_STAFF_CHAT_ID: "@demo_staff" }).TELEGRAM_STAFF_CHAT_ID,
    ).toBe("@demo_staff");
    for (const bad of [
      { KB_MIN_SCORE: "-0.1" },
      { KB_MIN_SCORE: "high" },
      { KB_MIN_SCORE: "2" },
      { KB_MIN_SCORE: "0x0" },
    ]) {
      expect(parseConfig({ ...base, ...bad }).ok).toBe(false);
    }
    for (const invalid of [
      "staff room",
      "0",
      "-0",
      "01",
      "4503599627370496",
      "-99999999999999999",
      "@ab",
      "@staff,@other",
    ]) {
      expect(parseConfig({ ...base, TELEGRAM_STAFF_CHAT_ID: invalid }).ok).toBe(false);
    }
  });
});
