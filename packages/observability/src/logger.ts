import { type DestinationStream, type Logger, type LoggerOptions, pino } from "pino";
import { redactValue, scrubPhoneNumbers } from "./redact.js";

export type { Logger } from "pino";

export interface LoggerConfig {
  level: string;
  service?: string;
  release?: string;
}

/**
 * Structured JSON logger. Message bodies, contact fields and phone numbers never reach the output:
 * sensitive keys are replaced and phone-like sequences are masked in every string, including the
 * log message. Use `pseudonymize` for identifiers you need to correlate.
 */
export function createLogger(config: LoggerConfig, destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level: config.level,
    base: { service: config.service ?? "keel", release: config.release },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: "msg",
    formatters: {
      level: (label) => ({ level: label }),
      log: (object) => redactValue(object) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        const scrubbed = args.map((arg) =>
          typeof arg === "string" ? scrubPhoneNumbers(arg) : arg,
        );
        method.apply(this, scrubbed as Parameters<typeof method>);
      },
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
