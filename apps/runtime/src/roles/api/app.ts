import { checkDb, type DbClient } from "@keel/db";
import { Hono } from "hono";

export interface ApiAppDeps {
  db: DbClient;
  release: string;
  isReady(): boolean;
  /** Health check timeout for the database probe. */
  dbTimeoutMs?: number;
}

/**
 * HTTP surface of the api role. Webhooks, web chat and the admin API are added in M1.
 *
 * - `GET /healthz`: liveness plus a database probe. 200 with `db: "ok"`, or 503.
 * - `GET /readyz`: 200 only after every role started and before shutdown begins.
 */
export function createApiApp(deps: ApiAppDeps): Hono {
  const app = new Hono();

  app.get("/healthz", async (c) => {
    const db = await checkDb(deps.db, deps.dbTimeoutMs ?? 2000);
    const body = {
      status: db.ok ? "ok" : "degraded",
      release: deps.release,
      db: db.ok ? "ok" : "error",
      ...(db.ok ? { dbLatencyMs: db.latencyMs } : {}),
    };
    return c.json(body, db.ok ? 200 : 503);
  });

  app.get("/readyz", (c) => {
    const ready = deps.isReady();
    return c.json({ status: ready ? "ready" : "not_ready" }, ready ? 200 : 503);
  });

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  return app;
}
