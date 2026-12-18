import { defineConfig } from "drizzle-kit";

// Generating migrations needs no database. `drizzle-kit migrate` is not used: run
// `pnpm db:migrate` (scripts/db-migrate.ts) or `node dist/main.js migrate` instead.
export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/schema/app.ts", "./src/schema/sis.ts"],
  out: "./drizzle",
  schemaFilter: ["app", "sis"],
  casing: "snake_case",
  strict: true,
  verbose: true,
});
