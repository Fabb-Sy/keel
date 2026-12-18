import { and, asc, eq, gt, inArray, lte, ne, sql } from "drizzle-orm";
import type { Database } from "../client.js";
import { type PENDING_ACTION_STATES, pendingActions } from "../schema/app.js";

export type PendingActionState = (typeof PENDING_ACTION_STATES)[number];

/**
 * Transitions a pending action can take. Each is conditional on the current state, so a
 * double-pressed approval button or a late sweep cannot apply twice (RND 6.4, QA #40).
 */
export const PENDING_TRANSITIONS = {
  approve: { from: ["open"], to: "approved" },
  reject: { from: ["open"], to: "rejected" },
  expire: { from: ["open"], to: "expired" },
  cancel: { from: ["open", "approved"], to: "cancelled" },
  complete: { from: ["approved"], to: "completed" },
} as const satisfies Record<
  string,
  { from: readonly PendingActionState[]; to: PendingActionState }
>;

export type PendingTransition = keyof typeof PENDING_TRANSITIONS;

export interface PendingAction {
  id: string;
  businessKey: string;
  kind: string;
  state: PendingActionState;
  subjectRef: string | null;
  payload: Record<string, unknown>;
  deadlineAt: Date;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  createdAt: Date;
}

export interface PendingActionsRepo {
  /** Idempotent on `businessKey`: a second create returns the existing row with `created: false`. */
  create(input: {
    businessKey: string;
    kind: string;
    deadlineAt: Date;
    subjectRef?: string | null;
    payload?: Record<string, unknown>;
  }): Promise<{ created: boolean; action: PendingAction }>;
  get(id: string): Promise<PendingAction | null>;
  getByBusinessKey(businessKey: string): Promise<PendingAction | null>;
  /** Applies `transition` if the row is in an allowed source state; returns the updated row or `null`. */
  transition(
    id: string,
    transition: PendingTransition,
    options?: { resolvedBy?: string; at?: Date },
  ): Promise<PendingAction | null>;
  /** Uses the database clock unless a test clock is provided. */
  listOverdue(now: Date | undefined, limit: number): Promise<PendingAction[]>;
}

function toAction(row: typeof pendingActions.$inferSelect): PendingAction {
  return {
    id: row.id,
    businessKey: row.businessKey,
    kind: row.kind,
    state: row.state as PendingActionState,
    subjectRef: row.subjectRef,
    payload: row.payload,
    deadlineAt: row.deadlineAt,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedBy,
    createdAt: row.createdAt,
  };
}

export function createPendingActionsRepo(deps: { db: Database }): PendingActionsRepo {
  const { db } = deps;
  const getByBusinessKey = async (businessKey: string) => {
    const [row] = await db
      .select()
      .from(pendingActions)
      .where(eq(pendingActions.businessKey, businessKey));
    return row ? toAction(row) : null;
  };

  return {
    async create(input) {
      const [inserted] = await db
        .insert(pendingActions)
        .values({
          businessKey: input.businessKey,
          kind: input.kind,
          deadlineAt: input.deadlineAt,
          subjectRef: input.subjectRef ?? null,
          payload: input.payload ?? {},
        })
        .onConflictDoNothing({ target: pendingActions.businessKey })
        .returning();
      if (inserted) return { created: true, action: toAction(inserted) };
      const existing = await getByBusinessKey(input.businessKey);
      if (!existing) {
        throw new Error(`pending action ${input.businessKey} conflicted but cannot be read`);
      }
      return { created: false, action: existing };
    },

    async get(id) {
      const [row] = await db.select().from(pendingActions).where(eq(pendingActions.id, id));
      return row ? toAction(row) : null;
    },

    getByBusinessKey,

    async transition(id, transition, options = {}) {
      const rule = PENDING_TRANSITIONS[transition];
      const at = options.at ?? sql`clock_timestamp()`;
      const resolving = rule.to !== "completed";
      const [row] = await db
        .update(pendingActions)
        .set({
          state: rule.to,
          updatedAt: at,
          ...(resolving ? { resolvedAt: at, resolvedBy: options.resolvedBy ?? null } : {}),
        })
        .where(
          and(
            eq(pendingActions.id, id),
            transition === "approve" || transition === "reject"
              ? ne(pendingActions.kind, "send_retry")
              : undefined,
            transition === "approve" ? gt(pendingActions.deadlineAt, at) : undefined,
            transition === "expire" ? lte(pendingActions.deadlineAt, at) : undefined,
            inArray(pendingActions.state, [...rule.from] as PendingActionState[]),
          ),
        )
        .returning();
      return row ? toAction(row) : null;
    },

    async listOverdue(now, limit) {
      const rows = await db
        .select()
        .from(pendingActions)
        .where(
          and(
            eq(pendingActions.state, "open"),
            lte(pendingActions.deadlineAt, now ?? sql`statement_timestamp()`),
          ),
        )
        .orderBy(asc(pendingActions.deadlineAt), asc(pendingActions.id))
        .limit(limit);
      return rows.map(toAction);
    },
  };
}
