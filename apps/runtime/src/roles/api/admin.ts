import { createHash, timingSafeEqual } from "node:crypto";
import {
  createInboxRepo,
  createRuntimeFlagsRepo,
  DRAIN_FLAG,
  isWritableFlagName,
  type RuntimeFlagsCache,
  type TransactionalSql,
} from "@keel/db/repos";
import type { Logger } from "@keel/observability";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type RelayResult, runRelay } from "./relay.js";

export interface AdminAppDeps {
  sql: TransactionalSql;
  release: string;
  /** Bearer token (`ADMIN_TOKEN`), at least 32 characters. */
  token: string;
  logger: Logger;
  /** Invalidated after a flag write so this process sees it at once. */
  flagsCache?: RuntimeFlagsCache;
  /** Swappable for tests. */
  relay?: typeof runRelay;
}

function tokenMatches(header: string | undefined, expected: string): boolean {
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
  if (!match?.[1]) return false;
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(match[1]), digest(expected));
}

const flagBody = z.object({ value: z.boolean() });

/**
 * Admin API, served on its own port bound to 127.0.0.1 and protected by a bearer token.
 *
 * - `GET /admin/flags`: every runtime flag.
 * - `PUT /admin/flags/:name` `{ "value": boolean }`: `outbound_enabled` or
 *   `outbound_enabled:<agent>`. The drain flag is only changed through the drain endpoints.
 * - `GET /admin/drain`: flag state and the number of held inbox rows (`keel drain status`).
 * - `POST /admin/drain`: sets the flag; waits for in-flight intake transactions.
 * - `POST /admin/undrain`: relays held rows in inbox order, then clears the flag once none remain
 *   (`keel drain off`). Returns 409 if intake kept adding held rows and the flag stayed set.
 */
export function createAdminApp(deps: AdminAppDeps): Hono {
  if (deps.token.length < 32) throw new Error("ADMIN_TOKEN must be at least 32 characters");
  const relay = deps.relay ?? runRelay;
  const flags = createRuntimeFlagsRepo({ sql: deps.sql });
  const app = new Hono();

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!tokenMatches(c.req.header("authorization"), deps.token)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });
  app.use(
    "*",
    bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: "too_large" }, 413) }),
  );

  const drainStatus = async () => {
    const flag = await flags.get(DRAIN_FLAG);
    const held = await createInboxRepo({ sql: deps.sql }).countHeld();
    const [schema] = await deps.sql<{ ready: boolean }[]>`
      select to_regclass('dbos.workflow_status') is not null as ready`;
    const blockers = schema?.ready
      ? await deps.sql`
      select application_version as version, queue_name as queue, name, status, count(*)::int as count
      from dbos.workflow_status
      where status in ('PENDING', 'ENQUEUED', 'DELAYED')
      group by application_version, queue_name, name, status
      order by application_version, queue_name, name, status`
      : null;
    return {
      blockers,
      draining: flag?.value === true,
      setAt: flag?.setAt.toISOString() ?? null,
      release: flag?.release ?? null,
      heldInboxRows: held,
    };
  };

  app.get("/admin/flags", async (c) => {
    const rows = await flags.list();
    return c.json({
      flags: rows.map((row) => ({ ...row, setAt: row.setAt.toISOString() })),
    });
  });

  app.put("/admin/flags/:name", async (c) => {
    const name = c.req.param("name");
    if (!isWritableFlagName(name)) return c.json({ error: "unknown_flag" }, 404);
    const parsed = flagBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    await flags.set(name, parsed.data.value, deps.release);
    deps.flagsCache?.invalidate();
    deps.logger.info({ flag: name, value: parsed.data.value }, "runtime flag set");
    return c.json({ name, value: parsed.data.value });
  });

  app.get("/admin/drain", async (c) => c.json(await drainStatus()));

  app.post("/admin/drain", async (c) => {
    await flags.setDrain(deps.release);
    deps.flagsCache?.invalidate();
    deps.logger.warn("drain flag set");
    return c.json(await drainStatus());
  });

  app.post("/admin/undrain", async (c) => {
    let result: RelayResult;
    try {
      result = await relay({ sql: deps.sql, release: deps.release, clearDrain: true });
    } catch {
      deps.logger.error("relay failed");
      return c.json({ error: "relay_failed" }, 500);
    }
    deps.flagsCache?.invalidate();
    deps.logger.info({ ...result }, "relay finished");
    return c.json({ ...result, ...(await drainStatus()) }, result.drain?.cleared ? 200 : 409);
  });

  app.onError((_error, c) => {
    deps.logger.error("admin request failed");
    return c.json({ error: "request_failed" }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  return app;
}
