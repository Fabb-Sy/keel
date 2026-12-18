import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createLogger,
  createPseudonymizer,
  pseudonymize,
  scrubPhoneNumbers,
  setupTelemetry,
} from "../src/index.js";

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(JSON.parse(String(chunk)));
      callback();
    },
  });
  return { lines, stream };
}

describe("logger", () => {
  it("redacts message bodies and phone numbers", () => {
    const { lines, stream } = capture();
    const logger = createLogger({ level: "info", release: "test" }, stream);
    logger.info(
      { body: "Halo, saya mau daftar", phone: "+6281234567890", nested: { text: "secret" }, n: 3 },
      "inbound from +62 812 3456 7890 handled",
    );
    const line = lines[0];
    expect(line).toBeDefined();
    const serialized = JSON.stringify(line);
    expect(serialized).not.toContain("daftar");
    expect(serialized).not.toContain("81234567890");
    expect(serialized).not.toContain("812 3456 7890");
    expect(line?.body).toBe("[redacted]");
    expect(line?.n).toBe(3);
    expect(line?.msg).toBe("inbound from [phone] handled");
    expect(line?.level).toBe("info");
  });

  it("keeps non-sensitive numbers", () => {
    expect(scrubPhoneNumbers("took 1234 ms, port 3000")).toBe("took 1234 ms, port 3000");
    expect(scrubPhoneNumbers("call 081234567890 now")).toBe("call [phone] now");
  });
});

describe("pseudonymize", () => {
  it("is stable for the same key and differs across keys", () => {
    const key = "k".repeat(32);
    expect(pseudonymize("+6281234567890", key)).toBe(pseudonymize("+6281234567890", key));
    expect(pseudonymize("+6281234567890", key)).not.toBe(
      pseudonymize("+6281234567890", "x".repeat(32)),
    );
    expect(pseudonymize("a", key)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("falls back to a random key when none is configured", () => {
    expect(createPseudonymizer(undefined).stable).toBe(false);
    expect(createPseudonymizer("k".repeat(32)).stable).toBe(true);
  });
});

describe("setupTelemetry", () => {
  it("is a no-op without an endpoint", async () => {
    const telemetry = setupTelemetry({ endpoint: undefined, serviceName: "keel", release: "test" });
    expect(telemetry.enabled).toBe(false);
    await telemetry.shutdown();
  });
});
