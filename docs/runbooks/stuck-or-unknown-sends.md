# Runbook: stuck or `unknown` sends

Use this when one of these happens:

- A `staff-alerts` log line says `kind: "unknown_send"`.
- An outbox row is `unknown` or stuck in `sending`.
- A user says they got a reply twice, or got no reply at all.

**Rule: never resend an `unknown` message blindly.** `unknown` means the provider may already have delivered it. The design is in ADR 0006.

## Outbox states in one minute

| State | Meaning | Who moves it next |
|---|---|---|
| `pending` | Created, not yet claimed | The send step (it claims the row) |
| `sending` | Claimed by an attempt, and the request may be in flight | The same attempt. If it died, the reconciler moves the row to `unknown` after 2 minutes. |
| `sent` | The provider accepted it | Nobody (delivery receipts only update `delivery_status`) |
| `failed` | Definitely rejected, or `pre_send_retries_exhausted` (nothing was sent) | Staff hand-off |
| `cancelled` | A dispatch guard stopped it before the call. The reason is in `reason`. | Nobody |
| `unknown` | Ambiguous outcome: timeout after write, reset, 5xx, or an unparseable reply | The reconciler (from evidence) or staff. **Never an automatic resend.** |

The reconciler runs every 5 minutes and does nothing while drained. It:

- moves `sending` rows older than 2 minutes to `unknown` (`reason = 'sending_timeout'`)
- resolves `unknown` rows from `app.status_events` (WhatsApp callbacks that carry the outbox key or the provider message ID)
- opens one `app.pending_actions` row of kind `unknown_send_review` for each row it cannot resolve, with business key `unknown-send:<outbox key>` and a deadline 24 h later. Telegram rows are escalated at once. Channels with delivery receipts are escalated after 30 minutes.

## 1. Inspect

Open a database shell: `psql -X keel` on the phone, or the compose `psql` on the laptop (see the [README](README.md)).

```sql
-- Overview
select state, channel, count(*) from app.outbox_messages group by 1, 2 order by 1, 2;

-- Rows that need a human, oldest first (no message bodies in the output)
select o.key, o.channel, o.chat_id, o.purpose, o.state, o.reason, o.attempt_id,
       o.claimed_at, o.updated_at, p.state as review_state, p.deadline_at
from app.outbox_messages o
left join app.pending_actions p on p.business_key = 'unknown-send:' || o.key
where o.state in ('unknown', 'sending')
   or (o.state = 'failed' and o.reason = 'pre_send_retries_exhausted')
order by o.updated_at;

-- Rows stuck in sending longer than the reconciler window (reconciler not running?)
select key, channel, claimed_at from app.outbox_messages
where state = 'sending' and claimed_at < now() - interval '10 minutes';

-- Evidence the reconciler would use
select channel, provider_message_id, status, occurred_at, outbox_key
from app.status_events where outbox_key = '<outbox key>' order by occurred_at;
```

To see what a row would have said, read `body` for that one key only. Do not paste it into tickets or chat.

```sql
select body from app.outbox_messages where key = '<outbox key>';
```

If rows sit in `sending` for more than about 10 minutes, the reconciler is not running. Check:

- Is the runtime drained? Run `keel_admin GET /admin/drain`.
- Is the worker role up? Look for `worker role started` in the log.
- Is the `outbox-reconciler` schedule firing? Check the log for errors.

## 2. Decide using evidence

Find out whether the user actually received the message:

- **WhatsApp:** a later `app.status_events` row with this `outbox_key`, or the conversation in WhatsApp Manager.
- **Telegram:** there is no idempotency key and no delivery receipt. Ask the user in the chat, or check whether their next message clearly reacts to the reply.
- **Web chat:** ask the user. The session is short-lived, so it is usually simplest to treat the reply as not delivered.

## 3. Resolve, conditionally and with an audit reason

Each update is conditional on the row still being `unknown`, so it cannot overwrite a late resolution by the reconciler. Replace `<initials>` with your own.

**Delivered:**

```sql
begin;
update app.outbox_messages
   set state = 'sent', reason = 'reconciled:staff:<initials>:delivered', updated_at = now()
 where key = '<outbox key>' and state = 'unknown';
update app.pending_actions
   set state = 'completed', resolved_at = now(), resolved_by = 'staff:<initials>', updated_at = now()
 where business_key = 'unknown-send:<outbox key>' and state = 'open';
commit;
```

**Not delivered:**

1. Mark the row `failed`, so nobody mistakes it for sent:

   ```sql
   begin;
   update app.outbox_messages
      set state = 'failed', reason = 'reconciled:staff:<initials>:not_delivered', updated_at = now()
    where key = '<outbox key>' and state = 'unknown';
   update app.pending_actions
      set state = 'completed', resolved_at = now(), resolved_by = 'staff:<initials>', updated_at = now()
    where business_key = 'unknown-send:<outbox key>' and state = 'open';
   commit;
   ```

2. Reply to the user **by hand** in the channel, after re-checking the guards yourself. Has the user opted out (see [opt-out-and-human-takeover.md](opt-out-and-human-takeover.md))? Is the chat under human control? Is the WhatsApp 24-hour window still open?

Do not set a row back to `pending` to make Keel send it again. Its workflow has finished, so nothing would pick it up, and a later fix could send it twice. A staff "resend" action with a guard recheck is **planned**.

**`failed` with `pre_send_retries_exhausted`:** nothing was sent. Treat it like "not delivered" (step 2 above).

A staff resolve command, and Telegram buttons for the `unknown_send_review` row, are **planned**. Until they exist, use the SQL above.

## 4. Escalate

Escalate to the maintainer, and open an incident with [incident-checklist.md](incident-checklist.md), if any of these happen:

- More than 3 `unknown` rows in an hour, which suggests a provider or network problem.
- Any confirmed duplicate delivery. A duplicate is a release blocker.
- A row in `sending` that the reconciler does not move.
- An `unknown` row for a user who had opted out.
