/**
 * Seeds the synthetic Demo Academy cohort into the `sis` schema of DATABASE_URL.
 *
 *   pnpm exec tsx --env-file-if-exists=.env scripts/seed/seed.ts [--dir <seed dir>]
 *     [--reference-date YYYY-MM-DD] [--prune] [--json]
 *
 * Deterministic and idempotent: a second run reports 0 inserted and 0 updated rows.
 * Run migrations first (`pnpm db:migrate`).
 */
import { parseArgs } from "node:util";
import { createDb } from "@keel/db";
import { runSeed } from "../../apps/runtime/src/commands/index.js";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: "examples/demo-academy/seed" },
    "reference-date": { type: "string" },
    prune: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});

const url = process.env.DATABASE_URL;
if (!url) {
  process.stderr.write("DATABASE_URL is required (see .env.example)\n");
  process.exit(78);
}

const client = createDb(url, { max: 2, applicationName: "keel-seed" });
try {
  const started = performance.now();
  const report = await runSeed({
    db: client.db,
    dir: values.dir,
    prune: values.prune,
    ...(values["reference-date"] ? { referenceDate: values["reference-date"] } : {}),
  });
  const ms = Math.round(performance.now() - started);
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ...report, durationMs: ms }, null, 2)}\n`);
  } else {
    const { pruned, ...tables } = report.tables;
    process.stdout.write(
      `seeded Demo Academy cohort (reference date ${report.referenceDate}) in ${ms} ms\n`,
    );
    console.table(tables);
    if (Object.keys(pruned).length > 0) console.table({ pruned });
    console.table({ cohort: report.summary });
  }
} catch (error) {
  const detail =
    error instanceof Error && error.message.startsWith("seed conflict in ")
      ? error.message
      : "check the seed input, database and migrations";
  process.stderr.write(`Seed failed. ${detail}\n`);
  process.exitCode = 1;
} finally {
  await client.close();
}
