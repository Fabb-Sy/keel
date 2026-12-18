/**
 * Loads the Markdown knowledge base into `app.kb_documents` / `app.kb_chunks`.
 *
 *   pnpm exec tsx --env-file-if-exists=.env scripts/seed/ingest.ts [--dir <kb dir>] [--fake-embedder]
 *
 * Uses LLM_EMBEDDING_MODEL / LLM_EMBEDDING_DIMENSIONS from the environment. `--fake-embedder`
 * uses the offline hashing embedder (no network, no quota) for smoke runs; re-run without it to
 * get real embeddings (chunks whose embedding model changed are re-embedded).
 */
import { parseArgs } from "node:util";
import { createDb } from "@keel/db";
import {
  ConfigError,
  createIngestEmbedder,
  loadConfig,
  runIngest,
} from "../../apps/runtime/src/commands/index.js";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: "examples/demo-academy/kb" },
    "fake-embedder": { type: "boolean", default: false },
  },
});

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    process.stderr.write(`${error.message}\n`);
    process.exit(78);
  }
  throw error;
}

const client = createDb(config.DATABASE_URL, { max: 2, applicationName: "keel-ingest" });
try {
  if (values["fake-embedder"])
    process.stderr.write(
      "Offline smoke test only. Re-ingest with the configured provider before serving queries.\n",
    );
  const embedder = createIngestEmbedder(config, { fake: values["fake-embedder"] });
  const started = performance.now();
  const result = await runIngest({
    db: client.db,
    embedder,
    dir: values.dir,
    vectorBackend: config.KB_VECTOR_BACKEND,
  });
  if (!result.ok) {
    process.stderr.write(
      `ingest failed with ${result.error.issues.length} invalid document issues\n`,
    );
    process.exitCode = 1;
  } else {
    const report = result.value;
    process.stdout.write(
      `ingested ${values.dir} with ${embedder.model} in ${Math.round(performance.now() - started)} ms\n`,
    );
    console.table({
      published: report.published.length,
      unchanged: report.unchanged.length,
      deleted: report.deleted.length,
      skipped: report.skipped.length,
      reviewOverdue: report.reviewOverdue.length,
      chunksEmbedded: report.chunksEmbedded,
      chunksReused: report.chunksReused,
    });
  }
} catch {
  process.stderr.write(
    "Ingest failed. Check the database, embedding provider and privacy configuration.\n",
  );
  process.exitCode = 1;
} finally {
  await client.close();
}
