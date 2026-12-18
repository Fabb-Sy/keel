import type { DbClient } from "@keel/db";
import { describe, expect, it } from "vitest";
import { createApiApp } from "../src/roles/api/app.js";

const unusedDb = {} as DbClient;

describe("GET /readyz", () => {
  it("reflects readiness", async () => {
    let ready = false;
    const app = createApiApp({ db: unusedDb, release: "test", isReady: () => ready });
    expect((await app.request("/readyz")).status).toBe(503);
    ready = true;
    const response = await app.request("/readyz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ready" });
  });

  it("returns JSON 404 for unknown routes", async () => {
    const app = createApiApp({ db: unusedDb, release: "test", isReady: () => true });
    const response = await app.request("/nope");
    expect(response.status).toBe(404);
  });
});
