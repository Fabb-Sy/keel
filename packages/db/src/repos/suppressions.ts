import type { ChannelKind } from "@keel/core";
import type { Queryable } from "./queryable.js";

export interface SuppressionInput {
  channel: ChannelKind;
  chatId: string;
  /** For example `opt_out_keyword`. */
  reason: string;
  /** Where it came from, for example `intake` or `admin`. */
  source: string;
}

export interface SuppressionsRepo {
  /** Records an opt-out. Idempotent: returns `false` when the chat was already suppressed. */
  add(input: SuppressionInput): Promise<boolean>;
  isSuppressed(channel: ChannelKind, chatId: string): Promise<boolean>;
  /** Removes an opt-out (an explicit re-subscribe). Returns `true` when a row was deleted. */
  remove(channel: ChannelKind, chatId: string): Promise<boolean>;
}

/** Repository over `app.suppressions`, checked at intake and again before every send. */
export function createSuppressionsRepo(deps: { sql: Queryable }): SuppressionsRepo {
  const { sql } = deps;
  return {
    async add(input) {
      const rows = await sql`
        insert into app.suppressions (channel, chat_id, reason, source)
        values (${input.channel}, ${input.chatId}, ${input.reason}, ${input.source})
        on conflict (channel, chat_id) do nothing
        returning id`;
      return rows.length > 0;
    },

    async isSuppressed(channel, chatId) {
      const rows = await sql`
        select 1 from app.suppressions where channel = ${channel} and chat_id = ${chatId}`;
      return rows.length > 0;
    },

    async remove(channel, chatId) {
      const result = await sql`
        delete from app.suppressions where channel = ${channel} and chat_id = ${chatId}`;
      return result.count > 0;
    },
  };
}
