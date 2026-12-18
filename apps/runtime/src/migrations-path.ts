import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceMigrationsFolder } from "@keel/db";

/**
 * Bundled releases ship migrations next to `main.js` (`dist/migrations`). A source checkout
 * (tsx dev) falls back to `packages/db/drizzle`. `KEEL_MIGRATIONS_DIR` overrides both.
 */
export function resolveMigrationsFolder(): string {
  const override = process.env.KEEL_MIGRATIONS_DIR;
  if (override) return override;
  const bundled = join(dirname(fileURLToPath(import.meta.url)), "migrations");
  return existsSync(join(bundled, "meta", "_journal.json")) ? bundled : sourceMigrationsFolder;
}
