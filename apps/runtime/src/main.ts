import { type Config, ConfigError, loadConfig } from "@keel/config";
import { runMigrations } from "@keel/db";
import { TrainingPolicyError } from "@keel/llm";
import { createLogger, type Logger } from "@keel/observability";
import { resolveMigrationsFolder } from "./migrations-path.js";
import { startRuntime } from "./runtime.js";
import { runSelfCheck } from "./self-check.js";

const SHUTDOWN_TIMEOUT_MS = 15_000;
const EX_USAGE = 64;
const EX_CONFIG = 78;

/** Allowlisted startup failure codes, each with a static message (foundation QA #7). */
const STARTUP_FAILURES = {
  config_invalid: "configuration is invalid",
  training_policy: "refusing to start: a configured provider may train on prompt data",
  database_unavailable: "database is unreachable or rejected the connection",
  migration_failed: "applying migrations failed",
  dbos_launch_failed: "the durable workflow engine failed to start",
  startup_failed: "keel failed to start",
} as const;
type StartupFailure = keyof typeof STARTUP_FAILURES;

/** Network errors and SQLSTATE classes that mean "database not reachable or not accepting us". */
const DATABASE_CODES =
  /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|CONNECT_TIMEOUT|08\w{3}|28\w{3}|3D000|57P0\d)$/;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? code : undefined;
}

function classify(error: unknown, phase: "start" | "migrate"): StartupFailure {
  if (error instanceof ConfigError) return "config_invalid";
  if (error instanceof TrainingPolicyError) return "training_policy";
  const code = errorCode(error);
  if (code && DATABASE_CODES.test(code)) return "database_unavailable";
  if (phase === "migrate") return "migration_failed";
  if (error instanceof Error && error.constructor.name.startsWith("DBOS"))
    return "dbos_launch_failed";
  return "startup_failed";
}

/**
 * Writes one structured startup-failure event. Only a static message and allowlisted failure
 * category can reach the logs. Even error codes and validation messages are untrusted.
 */
function reportStartupFailure(
  error: unknown,
  phase: "start" | "migrate",
  logger?: Logger,
): StartupFailure {
  const failure = classify(error, phase);
  const fields = {
    event: "startup_failed",
    failure,
  };
  if (logger) {
    logger.fatal(fields, STARTUP_FAILURES[failure]);
  } else {
    process.stderr.write(
      `${JSON.stringify({ level: "fatal", time: new Date().toISOString(), ...fields, msg: STARTUP_FAILURES[failure] })}\n`,
    );
  }
  return failure;
}

/**
 * Entry point.
 * - `node dist/main.js` starts the roles in `KEEL_ROLES`.
 * - `node dist/main.js migrate` applies pending migrations and exits.
 * - `node dist/main.js --self-check` checks config, database, migrations, vector backend, flags and
 *   the DBOS schema, prints a JSON report and exits 0 or 1. It never launches DBOS (QA #33).
 */
async function main(argv: readonly string[]): Promise<void> {
  const command = argv.includes("--self-check") ? "self-check" : (argv[0] ?? "start");

  let config: Config;
  try {
    config = loadConfig();
  } catch (error) {
    reportStartupFailure(error, "start");
    process.exit(error instanceof ConfigError ? EX_CONFIG : 1);
  }

  const logger = createLogger({ level: config.LOG_LEVEL, release: config.KEEL_RELEASE });

  switch (command) {
    case "self-check": {
      const report = await runSelfCheck({ config, migrationsFolder: resolveMigrationsFolder() });
      process.stdout.write(`${JSON.stringify(report)}\n`);
      process.exit(report.ok ? 0 : 1);
      return;
    }
    case "migrate": {
      const folder = resolveMigrationsFolder();
      logger.info("applying migrations");
      try {
        await runMigrations(config.DATABASE_URL, folder);
      } catch (error) {
        reportStartupFailure(error, "migrate", logger);
        process.exit(1);
      }
      logger.info("migrations applied");
      return;
    }
    case "start": {
      let runtime: Awaited<ReturnType<typeof startRuntime>>;
      try {
        runtime = await startRuntime(config, logger);
      } catch (error) {
        reportStartupFailure(error, "start", logger);
        process.exit(1);
      }
      const shutdown = (signal: NodeJS.Signals) => {
        const timer = setTimeout(() => {
          logger.error({ signal }, "graceful shutdown timed out, exiting");
          process.exit(1);
        }, SHUTDOWN_TIMEOUT_MS);
        timer.unref();
        runtime.stop(signal).then(
          () => process.exit(0),
          () => {
            logger.error("shutdown failed");
            process.exit(1);
          },
        );
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
      return;
    }
    default:
      process.stderr.write('Unknown command. Use "start", "migrate" or "--self-check".\n');
      process.exit(EX_USAGE);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  reportStartupFailure(error, "start");
  process.exit(1);
});
