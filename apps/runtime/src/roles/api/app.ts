import { checkDb, type DbClient } from "@keel/db";
import { Hono } from "hono";
import { createWebChatRoutes, type WebChatRouteDeps } from "./webchat.js";
import { createWebhookRoutes, type WebhookRouteDeps } from "./webhooks.js";

export interface ApiAppDeps {
  db: DbClient;
  release: string;
  isReady(): boolean;
  /** Health check timeout for the database probe. */
  dbTimeoutMs?: number;
  /** Provider webhooks under `/webhooks`. Omit to serve health endpoints only. */
  webhooks?: WebhookRouteDeps;
  /** Public web chat under `/chat` (and `/webchat`, the UI's default paths). */
  webChat?: WebChatRouteDeps;
}

/**
 * HTTP surface of the api role. The admin API is a separate app on its own loopback port.
 *
 * - `GET /healthz`: liveness plus a database probe. 200 with `db: "ok"`, or 503.
 * - `GET /readyz`: 200 only after every role started and before shutdown begins.
 * - `POST /webhooks/telegram`, `GET|POST /webhooks/whatsapp`: provider webhooks.
 * - `GET /chat`, `POST /chat/session`, `POST /chat/messages`, `GET /chat/stream`: web chat.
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

  if (deps.webhooks) {
    app.route("/webhooks", createWebhookRoutes(deps.webhooks));
  }

  if (deps.webChat) {
    // One set of routes (and limits) shared by both prefixes.
    const chat = createWebChatRoutes("/chat", deps.webChat);
    app.route("/chat", chat);
    app.route("/webchat", chat);
  }

  // Avoid the framework's default raw exception logging on public routes.
  app.onError((_error, c) => {
    (deps.webChat?.logger ?? deps.webhooks?.logger)?.error("API request failed");
    return c.json({ error: "request_failed" }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));

  return app;
}
