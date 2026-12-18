import { type DestinationStream, type Logger, type LoggerOptions, pino } from "pino";
import { redactValue } from "./redact.js";

export type { Logger } from "pino";

export interface LoggerConfig {
  level: string;
  service?: string;
  release?: string;
}

/**
 * Structured JSON logger. Message bodies, contact fields and phone numbers never reach the output:
 * sensitive keys are replaced and phone-like sequences are masked in every string, including the
 * log message. Use static messages and `pseudonymize` for identifiers you need to correlate.
 */
export function createLogger(config: LoggerConfig, destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level: config.level,
    base: { service: config.service ?? "keel", release: config.release },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: "msg",
    formatters: {
      level: (label) => ({ level: label }),
    },
    hooks: {
      logMethod(args, method) {
        // Sanitize before Pino interpolates objects or copies an error message into msg.
        const scrubbed = args.map((arg) => redactValue(arg));
        method.apply(this, scrubbed as Parameters<typeof method>);
      },
      streamWrite(line) {
        // Child bindings bypass logMethod and the log formatter.
        const { msg, ...fields } = JSON.parse(line) as Record<string, unknown>;
        const safe = redactValue(fields) as Record<string, unknown>;
        return `${JSON.stringify({ ...safe, msg: redactValue(msg) })}\n`;
      },
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
