# Runbook: opt-out and human takeover

Use this when a user asked to stop receiving messages, when a user asked for a person, or when staff want to take over a chat or hand it back to the agent.

## How it works

Both controls are applied at **intake**, in the same transaction as the inbox insert (ADR 0005). They are checked again **immediately before every send** (ADR 0006), so a request that arrives while a reply is being generated still stops that reply.

| Control | Triggered by | Stored in | Effect |
|---|---|---|---|
| Opt-out | A whole message that is only an opt-out phrase, in Indonesian or English (`stop`, `berhenti`, `unsubscribe`, `jangan hubungi saya`, `do not message me`, …). Courtesy words around it are allowed. "jangan berhenti belajar" does **not** opt out. | `app.suppressions`, unique on `(channel, chat_id)`, `reason = 'opt_out_keyword'`, `source = 'intake'` | Later inbound messages get `dispatch_state = 'skipped_suppressed'`. Every send to that chat is `cancelled` with reason `suppressed`. |
| Human takeover | A request for a person ("talk to a human", "bicara dengan admin", "cs dong", …) | `app.conversation_controls` with `mode = 'human'`, `set_by = 'intake'`, `reason = 'user_requested_human'` | Later inbound messages get `skipped_human`. Agent sends to that conversation are `cancelled` with reason `human_control`. |

The patterns live in `packages/channels/src/intent.ts`. Opt-out is checked first, so a message that matches both opts out.

IDs used below:

- `channel` is `web`, `telegram` or `whatsapp`.
- `chat_id` is the Telegram chat ID, the WhatsApp `wa_id`, or the web chat session ID.
- The conversation ID is `<channel>:<chat_id>`.

## Check a user's state

Use the database shell from the [README](README.md).

```sql
select channel, chat_id, reason, source, created_at
from app.suppressions where channel = '<channel>' and chat_id = '<chat_id>';

select conversation_id, mode, set_by, reason, updated_at
from app.conversation_controls where conversation_id = '<channel>:<chat_id>';

-- What happened to their recent messages (no bodies)
select received_at, dispatch_state, event_key
from app.inbox_events where conversation_id = '<channel>:<chat_id>'
order by received_at desc limit 20;
```

## Record an opt-out received outside the chat (email, phone call)

```sql
insert into app.suppressions (channel, chat_id, reason, source)
values ('<channel>', '<chat_id>', 'opt_out_staff', 'staff:<initials>')
on conflict (channel, chat_id) do nothing;
```

The suppression takes effect at the next send check, with no restart.

## Remove an opt-out

Only do this when the user explicitly asks to receive messages again. Keep the evidence (the message, date and channel) outside the database.

```sql
delete from app.suppressions where channel = '<channel>' and chat_id = '<chat_id>';
```

The user's next inbound message is handled normally. Messages that were skipped while they were opted out are **not** replayed. An admin endpoint with an audit trail for this is **planned**.

## Take over a chat as staff

```sql
insert into app.conversation_controls (conversation_id, channel, chat_id, mode, set_by, reason, updated_at)
values ('<channel>:<chat_id>', '<channel>', '<chat_id>', 'human', 'staff:<initials>', 'staff_takeover', now())
on conflict (conversation_id) do update
  set mode = 'human', set_by = excluded.set_by, reason = excluded.reason, updated_at = now();
```

Then reply to the user from the channel yourself.

The staff Telegram flow (handoff alerts and a takeover button) is **planned**. Today, alerts are `staff-alerts` log lines.

## Hand a chat back to the agent

```sql
update app.conversation_controls
   set mode = 'agent', set_by = 'staff:<initials>', reason = 'handback', updated_at = now()
 where conversation_id = '<channel>:<chat_id>' and mode = 'human';
```

Only messages that arrive after the handback are answered by the agent. Messages received during the takeover stay `skipped_human` and are not replayed, so make sure staff answered them.

## Stop all outbound quickly

If something looks wrong across many chats, stop all sending first and investigate afterwards.

```sh
keel_admin PUT /admin/flags/outbound_enabled '{"value":false}'                    # every agent
keel_admin PUT /admin/flags/outbound_enabled:retention '{"value":false}'          # one agent
keel_admin GET /admin/flags
```

Sends are effective only when the env `OUTBOUND_ENABLED`, the global flag and the agent flag are all on. A send blocked by a flag is `cancelled` with reason `outbound_disabled`. It is never queued for later. Turn the flags back on with `'{"value":true}'`.

## After a restore

A restored database can predate an opt-out or a takeover. Keep `OUTBOUND_ENABLED=false` until you have re-applied any opt-outs and takeovers recorded after the backup was taken (see [backup-and-restore.md](backup-and-restore.md)).
