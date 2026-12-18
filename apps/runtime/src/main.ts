import { ConfigError, loadConfig } from "@keel/config";
import { runMigrations } from "@keel/db";
import { createLogger } from "@keel/observability";
import { resolveMigrationsFolder } from "./migrations-path.js";
import { startRuntime } from "./runtime.js";

const SHUTDOWN_TIMEOUT_MS = 15_000;

/**
 * Entry point. `node dist/main.js` starts the roles in `KEEL_ROLES`;
 * `node dist/main.js migrate` applies pending migrations and exits.
 */
async function main(argv: readonly string[]): Promise<void> {
  const command = argv[0] ?? "start";

  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(78); // EX_CONFIG
    }
    throw error;
  }

  const logger = createLogger({ level: config.LOG_LEVEL, release: config.KEEL_RELEASE });

  switch (command) {
    case "migrate": {
      const folder = resolveMigrationsFolder();
      logger.info({ folder }, "applying migrations");
      await runMigrations(config.DATABASE_URL, folder);
      logger.info("migrations applied");
      return;
    }
    case "start": {
      const runtime = await startRuntime(config, logger);
      const shutdown = (signal: NodeJS.Signals) => {
        const timer = setTimeout(() => {
          logger.error({ signal }, "graceful shutdown timed out, exiting");
          process.exit(1);
        }, SHUTDOWN_TIMEOUT_MS);
        timer.unref();
        runtime.stop(signal).then(
          () => process.exit(0),
          (error: unknown) => {
            logger.error({ err: error }, "shutdown failed");
            process.exit(1);
          },
        );
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
      return;
    }
    default:
      process.stderr.write(`Unknown command "${command}". Use "start" or "migrate".\n`);
      process.exit(64); // EX_USAGE
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `keel failed to start: ${error instanceof Error ? error.stack : String(error)}\n`,
  );
  process.exit(1);
});
