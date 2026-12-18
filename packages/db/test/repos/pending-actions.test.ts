import { randomUUID } from "node:crypto";
import { startTestPostgres, type TestPostgres } from "@keel/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type DbClient } from "../../src/client.js";
import { runMigrations, sourceMigrationsFolder } from "../../src/migrate.js";
import {
  createPendingActionsRepo,
  type PendingActionsRepo,
} from "../../src/repos/pending-actions.js";

describe("pending actions repo against real Postgres", () => {
  let pg: TestPostgres;
  let client: DbClient;
  let repo: PendingActionsRepo;

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.url, sourceMigrationsFolder);
    client = createDb(pg.url, { max: 3 });
    repo = createPendingActionsRepo({ db: client.db });
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await pg?.stop();
  }, 60_000);

  const create = (deadlineAt: Date, businessKey = `approval:${randomUUID()}`) =>
    repo.create({
      businessKey,
      kind: "retention_approval",
      deadlineAt,
      payload: { draft: "Halo, kami rindu kamu di kelas!" },
    });

  it("creates once per business key", async () => {
    const key = `approval:${randomUUID()}`;
    const first = await create(new Date(Date.now() + 60_000), key);
    const second = await create(new Date(Date.now() + 120_000), key);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.action.id).toBe(first.action.id);
    expect(second.action.payload).toEqual({ draft: "Halo, kami rindu kamu di kelas!" });
  });

  it("applies a transition once: a double-pressed approval approves once", async () => {
    const { action } = await create(new Date(Date.now() + 60_000));
    const [a, b] = await Promise.all([
      repo.transition(action.id, "approve", { resolvedBy: "staff:1" }),
      repo.transition(action.id, "approve", { resolvedBy: "staff:2" }),
    ]);
    expect([a, b].filter((row) => row !== null)).toHaveLength(1);
    const stored = await repo.get(action.id);
    expect(stored?.state).toBe("approved");
    expect(stored?.resolvedAt).toBeInstanceOf(Date);
    expect(await repo.transition(action.id, "expire")).toBeNull();
    expect((await repo.transition(action.id, "complete"))?.state).toBe("completed");
  });

  it("lists only open overdue rows, oldest deadline first", async () => {
    const now = new Date();
    const older = await create(new Date(now.getTime() - 120_000));
    const newer = await create(new Date(now.getTime() - 60_000));
    const future = await create(new Date(now.getTime() + 60_000));
    const resolved = await create(new Date(now.getTime() - 90_000));
    await repo.transition(resolved.action.id, "reject");

    const ids = (await repo.listOverdue(now, 100)).map((row) => row.id);
    expect(ids).toContain(older.action.id);
    expect(ids).toContain(newer.action.id);
    expect(ids).not.toContain(future.action.id);
    expect(ids).not.toContain(resolved.action.id);
    expect(ids.indexOf(older.action.id)).toBeLessThan(ids.indexOf(newer.action.id));
  });

  it("cannot expire a future action and never approves at the deadline", async () => {
    const deadline = new Date(Date.now() + 120_000);
    const { action } = await create(deadline);
    expect(await repo.transition(action.id, "expire")).toBeNull();
    expect(await repo.transition(action.id, "approve", { at: deadline })).toBeNull();
    expect((await repo.transition(action.id, "expire", { at: deadline }))?.state).toBe("expired");
  });

  it("does not approve an expired action", async () => {
    const { action } = await create(new Date(Date.now() - 1000));
    expect((await repo.transition(action.id, "expire"))?.state).toBe("expired");
    expect(await repo.transition(action.id, "approve")).toBeNull();
  });
});
