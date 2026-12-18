import { type Clock, systemClock } from "@keel/core";
import type { Queryable, TransactionalSql } from "./queryable.js";

/** Drain flag (RND 6.5). Stored durably so a crash or restart keeps the runtime drained. */
export const DRAIN_FLAG = "drain";
/** Global outbound switch stored in the database (ANDed with the `OUTBOUND_ENABLED` env). */
export const OUTBOUND_FLAG = "outbound_enabled";
/** Per-agent outbound switch: `outbound_enabled:<agent>`. */
export const agentOutboundFlag = (agent: string): string => `${OUTBOUND_FLAG}:${agent}`;

const AGENT_NAME = /^[a-z][a-z0-9_-]{0,62}$/;

/** True for flag names the admin API may write directly (`drain` has its own endpoints). */
export function isWritableFlagName(name: string): boolean {
  if (name === OUTBOUND_FLAG) return true;
  const prefix = `${OUTBOUND_FLAG}:`;
  return name.startsWith(prefix) && AGENT_NAME.test(name.slice(prefix.length));
}

export interface RuntimeFlag {
  name: string;
  value: unknown;
  release: string | null;
  setAt: Date;
}

export type ClearDrainResult =
  | { cleared: true }
  | { cleared: false; reason: "drain_changed" }
  | { cleared: false; reason: "held_rows_remain"; held: number };

export interface RuntimeFlagsRepo {
  get(name: string): Promise<RuntimeFlag | undefined>;
  list(): Promise<RuntimeFlag[]>;
  set(name: string, value: unknown, release: string | null): Promise<void>;
  /** Creates the `drain` row (false) if missing, so intake's `FOR SHARE` always has a row to lock. */
  ensureDefaults(release: string | null): Promise<void>;
  /** Fresh read of the drain flag, without locks. */
  isDraining(): Promise<boolean>;
  /**
   * Reads the drain flag with `FOR SHARE`. Call inside the intake transaction: setting the flag
   * waits for in-flight intake transactions, so no row is written as dispatched after the flag is
   * set and none is written as held after it is cleared.
   */
  readDrainForShare(): Promise<boolean>;
  /** PostgreSQL row version changes on every drain command, including a repeated drain. */
  lockDrain(): Promise<{ draining: boolean; version: string }>;
  /** Sets the drain flag. Waits for intake transactions that hold the row `FOR SHARE`. */
  setDrain(release: string | null): Promise<void>;
}

interface RawFlag {
  name: string;
  value: unknown;
  release: string | null;
  setAt: Date | string;
}

/** The shared client is wrapped by drizzle, which returns timestamps as strings. */
const toFlag = (raw: RawFlag): RuntimeFlag => ({
  ...raw,
  setAt: raw.setAt instanceof Date ? raw.setAt : new Date(raw.setAt),
});

export function createRuntimeFlagsRepo(deps: { sql: Queryable }): RuntimeFlagsRepo {
  const { sql } = deps;

  async function set(name: string, value: unknown, release: string | null): Promise<void> {
    await sql`
      insert into app.runtime_flags (name, value, release, set_at)
      values (${name}, ${JSON.stringify(value)}::jsonb, ${release}, now())
      on conflict (name) do update
        set value = excluded.value, release = excluded.release, set_at = excluded.set_at`;
  }

  async function ensureDefaults(release: string | null) {
    await sql`
      insert into app.runtime_flags (name, value, release)
      values (${DRAIN_FLAG}, 'false'::jsonb, ${release})
      on conflict (name) do nothing`;
  }

  async function lockDrain() {
    const read = () => sql<{ value: unknown; version: string }[]>`
      select value, xmin::text as version from app.runtime_flags where name = ${DRAIN_FLAG} for share`;
    let [row] = await read();
    if (!row) {
      await ensureDefaults(null);
      [row] = await read();
    }
    if (typeof row?.value !== "boolean") throw new Error("Missing or invalid drain flag");
    return { draining: row.value, version: row.version };
  }

  return {
    set,

    async get(name) {
      const [row] = await sql<RawFlag[]>`
        select name, value, release, set_at as "setAt" from app.runtime_flags
        where name = ${name}`;
      return row ? toFlag(row) : undefined;
    },

    async list() {
      const rows = await sql<RawFlag[]>`
        select name, value, release, set_at as "setAt" from app.runtime_flags order by name`;
      return rows.map(toFlag);
    },

    ensureDefaults,
    lockDrain,

    async isDraining() {
      const [row] = await sql<{ value: unknown }[]>`
        select value from app.runtime_flags where name = ${DRAIN_FLAG}`;
      return row?.value === true;
    },

    async readDrainForShare() {
      return (await lockDrain()).draining;
    },

    async setDrain(release) {
      await set(DRAIN_FLAG, true, release);
    },
  };
}

/**
 * Clears the drain flag only when no held inbox rows remain (RND 6.5 step 8, QA #29).
 *
 * Runs at READ COMMITTED on purpose: the held-row check is a separate statement after the
 * `FOR UPDATE` lock, so it takes a fresh snapshot that includes any intake transaction that held
 * the row `FOR SHARE` while this one waited. Under REPEATABLE READ the check would miss that row.
 */
export async function clearDrainIfNoHeldRows(
  sql: TransactionalSql,
  release: string | null,
  expectedVersion?: string,
): Promise<ClearDrainResult> {
  return sql.begin("isolation level read committed", async (tx) => {
    const [flag] = await tx<
      { version: string }[]
    >`select xmin::text as version from app.runtime_flags where name = ${DRAIN_FLAG} for update`;
    if (expectedVersion !== undefined && flag?.version !== expectedVersion) {
      return { cleared: false, reason: "drain_changed" } as const;
    }
    const [held] = await tx<{ count: number }[]>`
      select count(*)::int as count from app.inbox_events
      where dispatch_state = 'held_for_drain'`;
    const count = held?.count ?? 0;
    if (count > 0) {
      return { cleared: false, reason: "held_rows_remain", held: count } as const;
    }
    await tx`
      insert into app.runtime_flags (name, value, release, set_at)
      values (${DRAIN_FLAG}, 'false'::jsonb, ${release}, now())
      on conflict (name) do update
        set value = excluded.value, release = excluded.release, set_at = excluded.set_at`;
    return { cleared: true } as const;
  });
}

export interface RuntimeFlagsCacheOptions {
  repo: RuntimeFlagsRepo;
  /** Value of the `OUTBOUND_ENABLED` env: a hard switch the database cannot turn back on. */
  envOutboundEnabled: boolean;
  /** Snapshot lifetime. Defaults to 5 s. */
  ttlMs?: number;
  clock?: Clock;
}

export interface RuntimeFlagsCache {
  /**
   * Effective outbound switch: env AND global DB flag AND per-agent DB flag. Missing DB flags
   * count as on. Served from a short-lived snapshot, so it is cheap enough to call before every
   * send; a restored database cannot re-enable outbound while the env says false (RND 6.6).
   */
  outboundEnabled(agent?: string): Promise<boolean>;
  /** Always a fresh read: drain checks must never see a stale value. */
  isDraining(): Promise<boolean>;
  invalidate(): void;
}

/** Cheap reads of runtime flags for dispatch guards and handlers. */
export function createRuntimeFlagsCache(options: RuntimeFlagsCacheOptions): RuntimeFlagsCache {
  const ttlMs = options.ttlMs ?? 5_000;
  const clock = options.clock ?? systemClock;
  let snapshot: { at: number; flags: Map<string, unknown> } | undefined;
  let loading: Promise<Map<string, unknown>> | undefined;

  async function flags(): Promise<Map<string, unknown>> {
    const now = clock.now().getTime();
    if (snapshot && now - snapshot.at < ttlMs) return snapshot.flags;
    if (loading) return loading;
    const current = options.repo
      .list()
      .then((rows) => {
        const map = new Map(rows.map((row) => [row.name, row.value]));
        if (current === loading) snapshot = { at: now, flags: map };
        return map;
      })
      .finally(() => {
        if (current === loading) loading = undefined;
      });
    loading = current;
    return current;
  }

  const isOn = (map: Map<string, unknown>, name: string) => map.get(name) !== false;

  return {
    async outboundEnabled(agent) {
      if (!options.envOutboundEnabled) return false;
      const map = await flags();
      if (!isOn(map, OUTBOUND_FLAG)) return false;
      return agent === undefined || isOn(map, agentOutboundFlag(agent));
    },
    isDraining: () => options.repo.isDraining(),
    invalidate() {
      snapshot = undefined;
      loading = undefined;
    },
  };
}
