# ADR 0005: Transactional inbox and enqueue in one transaction

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

Telegram and WhatsApp redeliver webhooks whenever they do not get a timely `200`, so the same message can arrive twice. The web chat client can resend after a network blip. Keel must answer each message exactly once.

Two failure windows matter:

- The inbox row is committed but the work is never enqueued, for example because the process dies between the two steps. The user is never answered.
- The work is enqueued but the inbox write rolls back. The provider retries, and the user gets two answers.

Message IDs are also unique only inside one chat. Two Telegram chats can both send `message_id = 42`.

## Options considered

1. **Insert into the inbox, then enqueue in a second call.** Simple, but it has both failure windows above.
2. **Insert into the inbox and let a poller enqueue pending rows.** Correct, but it adds latency and another loop to run.
3. **Enqueue only, deduplicated by workflow ID.** No inbox to query, and nowhere to apply opt-out, takeover and drain decisions before work starts.
4. **Insert the inbox row and enqueue the workflow in the same database transaction** (chosen). This works because DBOS keeps its queue in the same Postgres database.

## Decision

The api role handles every inbound event as follows (`apps/runtime/src/roles/api/intake.ts`):

1. Check size limits, then verify the channel's signature or secret, then parse with Zod. An LLM is never called inside the request handler.
2. Derive `event_key = <chat_id>:<message_id>`. A Telegram button press uses `cb-<callback_query_id>` as its message part. The conversation ID is `<channel>:<chat_id>`.
3. In **one transaction**:
   - Read the drain flag with `FOR SHARE`.
   - Insert into `app.inbox_events`, which is unique on `(channel, account_id, event_key)`. A duplicate is acknowledged and nothing else happens.
   - Apply the control intents: an opt-out writes `app.suppressions`, and a request for a human sets the conversation's mode to `human`.
   - Set `dispatch_state` to `skipped_suppressed`, `skipped_human`, `held_for_drain` or `dispatched`.
   - For `dispatched`, call `dbos.enqueue_workflow` on the same connection, with workflow ID `<channel>:<chat_id>:<message_id>`, queue `chat`, partition key set to the conversation ID, and `app_version` set explicitly to `KEEL_RELEASE`.
4. Commit, then respond `200`. If the commit fails, respond `500` so the provider retries.

Each deployment configures one account per channel (config rejects more than one bot token or phone number ID), so `account_id` does not need to be part of the workflow ID. Delivery receipts go to `app.status_events` and never start chat work.

## Consequences

- A duplicate webhook is a no-op at two levels: the inbox unique key and the DBOS workflow ID.
- An inbox row is never committed without its decision: either the work was enqueued or the reason it was not is recorded.
- Opt-out and takeover take effect before any model call, and they are checked again before every send (ADR 0006).
- Intake depends on the DBOS SQL enqueue function and its argument list, which is pinned with the SDK version and covered by integration tests.
- A multi-account deployment would need a new ADR to add `account_id` to the workflow ID.
