import { type ChannelKind, GuardianId, StudentId } from "@keel/core";
import type { Queryable } from "./queryable.js";

/** Who a chat belongs to: the student themself, or a guardian of the student. */
export type IdentityMatch =
  | { kind: "student"; studentId: StudentId }
  | { kind: "guardian"; guardianId: GuardianId; studentId: StudentId };

export type BindResult = "bound" | "already_bound" | "conflict" | "not_found";

export interface IdentityRepo {
  /**
   * Resolves a chat to the students it may act for. Telegram matches `telegram_chat_id`; WhatsApp
   * matches the sender `wa_id` against `phone_e_164`; web chat sessions are anonymous. A guardian
   * of several students returns one match per student. Deleted rows never match.
   */
  resolve(channel: ChannelKind, chatId: string): Promise<IdentityMatch[]>;
  /**
   * Binds a Telegram chat to a student or guardian after verification (for example a one-time
   * code). Never overwrites a different existing binding: that returns `conflict`.
   */
  bindTelegramChat(
    subject: { kind: "student"; id: StudentId } | { kind: "guardian"; id: GuardianId },
    chatId: string,
  ): Promise<BindResult>;
}

const WA_ID = /^\+?[1-9]\d{6,14}$/;

/** Chat user to student binding over the `sis` schema. */
export function createIdentityRepo(deps: { sql: Queryable }): IdentityRepo {
  const { sql } = deps;

  async function matchBy(column: "telegram_chat_id" | "phone_e_164", value: string) {
    const rows = await sql<
      { kind: "student" | "guardian"; studentId: string; guardianId: string | null }[]
    >`
      select 'student' as kind, s.id as "studentId", null as "guardianId"
      from sis.students s
      where s.${sql(column)} = ${value} and s.deleted_at is null
      union all
      select 'guardian' as kind, g.student_id as "studentId", g.id as "guardianId"
      from sis.guardians g join sis.students s on s.id = g.student_id
      where g.${sql(column)} = ${value} and g.deleted_at is null and s.deleted_at is null
      order by kind desc, "studentId"`;
    return rows.map(
      (row): IdentityMatch =>
        row.kind === "guardian" && row.guardianId !== null
          ? {
              kind: "guardian",
              guardianId: GuardianId(row.guardianId),
              studentId: StudentId(row.studentId),
            }
          : { kind: "student", studentId: StudentId(row.studentId) },
    );
  }

  return {
    async resolve(channel, chatId) {
      switch (channel) {
        case "telegram":
          return matchBy("telegram_chat_id", chatId);
        case "whatsapp":
          return WA_ID.test(chatId) ? matchBy("phone_e_164", `+${chatId.replace(/^\+/, "")}`) : [];
        case "web":
          return [];
      }
    },

    async bindTelegramChat(subject, chatId) {
      const table = subject.kind === "student" ? sql`sis.students` : sql`sis.guardians`;
      // A pool releases a SELECT FOR UPDATE lock before the next statement.
      // Claim an unbound row atomically, then distinguish a replay from a conflict.
      const bound = await sql`update ${table} set telegram_chat_id = ${chatId}
        where id = ${subject.id} and deleted_at is null and telegram_chat_id is null
        returning id`;
      if (bound.length > 0) return "bound";
      const [row] = await sql<{ current: string | null }[]>`
        select telegram_chat_id as current from ${table}
        where id = ${subject.id} and deleted_at is null`;
      if (!row) return "not_found";
      return row.current === chatId ? "already_bound" : "conflict";
    },
  };
}
