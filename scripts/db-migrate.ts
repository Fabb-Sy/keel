/**
 * Applies pending Drizzle migrations from packages/db/drizzle to DATABASE_URL.
 * Usage: `pnpm db:migrate` (reads .env if present). Bundled releases use `node dist/main.js migrate`.
 */
import { runMigrations, sourceMigrationsFolder } from "@keel/db";

const url = process.env.DATABASE_URL;
if (!url) {
  process.stderr.write("DATABASE_URL is required (see .env.example)\n");
  process.exit(78);
}

const started = performance.now();
await runMigrations(url, sourceMigrationsFolder);
process.stdout.write(
  `migrations applied from ${sourceMigrationsFolder} in ${Math.round(performance.now() - started)} ms\n`,
);
