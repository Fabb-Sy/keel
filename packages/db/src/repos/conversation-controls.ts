import type { ChannelKind } from "@keel/core";
import type { Queryable } from "./queryable.js";

export type ConversationMode = "agent" | "human";

export interface SetConversationModeInput {
  conversationId: string;
  channel: ChannelKind;
  chatId: string;
  mode: ConversationMode;
  setBy: string;
  reason: string;
}

export interface ConversationControlsRepo {
  /** Upserts the mode. Returns the previous mode (`agent` when there was no row). */
  setMode(input: SetConversationModeInput): Promise<ConversationMode>;
  /** Current mode; a conversation without a row is under agent control. */
  getMode(conversationId: string): Promise<ConversationMode>;
}

/** Repository over `app.conversation_controls` (human takeover per conversation). */
export function createConversationControlsRepo(deps: { sql: Queryable }): ConversationControlsRepo {
  const { sql } = deps;
  async function getMode(conversationId: string): Promise<ConversationMode> {
    const [row] = await sql<{ mode: ConversationMode }[]>`
      select mode from app.conversation_controls where conversation_id = ${conversationId}`;
    return row?.mode ?? "agent";
  }

  return {
    getMode,

    async setMode(input) {
      const [row] = await sql<{ previous: ConversationMode | null }[]>`
        with previous as (
          select mode from app.conversation_controls
          where conversation_id = ${input.conversationId}
          for update
        ), upsert as (
          insert into app.conversation_controls
            (conversation_id, channel, chat_id, mode, set_by, reason, updated_at)
          values
            (${input.conversationId}, ${input.channel}, ${input.chatId}, ${input.mode},
             ${input.setBy}, ${input.reason}, now())
          on conflict (conversation_id) do update
            set mode = excluded.mode, set_by = excluded.set_by, reason = excluded.reason,
                updated_at = excluded.updated_at
        )
        select (select mode from previous) as previous`;
      return row?.previous ?? "agent";
    },
  };
}
