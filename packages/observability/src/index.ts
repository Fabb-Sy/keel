export { createLogger, type Logger, type LoggerConfig } from "./logger.js";
export { createPseudonymizer, type Pseudonymizer, pseudonymize } from "./pseudonymize.js";
export {
  PHONE_REDACTED,
  REDACTED,
  redactValue,
  SENSITIVE_KEYS,
  scrubPhoneNumbers,
} from "./redact.js";
export { setupTelemetry, type Telemetry, type TelemetryConfig } from "./telemetry.js";
