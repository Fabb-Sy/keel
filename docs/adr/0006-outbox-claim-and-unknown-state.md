# ADR 0006: Outbox claim and the `unknown` state

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

A send to Telegram or WhatsApp is a side effect that Keel cannot undo, and it is often impossible to know whether it happened. A response timeout, a reset connection or a 5xx can all mean that the provider accepted the message and the reply was lost. Telegram has no idempotency key. WhatsApp only lets us attach our own correlation value (`biz_opaque_callback_data`), which comes back in later status callbacks.

A naive retry after an ambiguous failure can therefore send the same message twice. For a consent-sensitive business that is worse than a missing reply, which staff can still follow up by hand.

There are two more traps. A DBOS step timeout does not stop the attempt that is running, so a timed-out send could overlap with its own retry. And a retry only helps if it can actually send again, which means the previous claim on the message must have been released.

## Options considered

1. **At-least-once with retries on any error.** Simple, but it produces duplicates on exactly the failures that are most common on mobile networks.
2. **At-most-once with no retries.** Never duplicates, but it gives up even when the request provably never left (connection refused, DNS failure, 429).
3. **Outbox claim with a four-way classification and an explicit `unknown` state** (chosen).

## Decision

Every send has an `app.outbox_messages` row with a unique business key (`reply:<inbox_event_id>`, `retention:<student_id>:<period>`) and goes through **one DBOS step** (`apps/runtime/src/roles/worker/send.ts`). The step config is `maxAttempts: 3`, `intervalSeconds: 2`, `backoffRate: 2`, and deliberately **no `timeoutMS`**. Each attempt runs these parts:

1. **Claim.** Set `pending → sending` with a fresh `attempt_id`, and commit before any network I/O. If zero rows change, return without sending.
2. **Recheck the dispatch guards** immediately before the call: training policy, suppression, human takeover, service window, budget slice (proactive sends only), and the outbound switches (env `OUTBOUND_ENABLED`, the global flag and the per-agent flag). If any guard fails, persist `cancelled` with the reason.
3. **Call the provider** with the key as its correlation field. Timeouts sit on the HTTP call (5 s to connect, 10 s for the response), and client retries are off.
4. **Classify the outcome:**
   - Definite success: `sent`, with the provider message ID.
   - Definite rejection (a 4xx other than 429): `failed`.
   - **Known pre-send failure** (connection refused, `ENOTFOUND`, `EAI_AGAIN`, TLS handshake failure, connect timeout, HTTP 429, documented throughput codes): release the claim back to `pending` in the same attempt, then throw a retryable error marked `claimReleased`. If the release itself fails, throw a non-retryable error. The row stays `sending` for the reconciler.
   - **Anything else** (response timeout, reset after write, any 5xx, an unparseable body): `unknown`. Return without retrying.

`shouldRetry` accepts only errors with `claimReleased`, and it rejects step timeouts. If the retries run out, the row becomes `failed` with reason `pre_send_retries_exhausted`, not `unknown`, because nothing was sent.

A **reconciler** cron (every 5 minutes, idle while draining) does three things:

- It moves `sending` rows older than 2 minutes to `unknown`.
- It resolves `unknown` rows from `app.status_events` (by outbox key or provider message ID).
- It escalates what is left to staff as an `unknown_send_review` pending action. This happens at once on channels without delivery evidence (Telegram), and after 30 minutes on channels with it.

**`unknown` is never resent automatically.**

## Consequences

- No duplicate sends from retries. The price is that some replies wait for a person, which is the right trade for customer messaging.
- Staff need a clear procedure and an alert for `unknown` rows (see `docs/runbooks/stuck-or-unknown-sends.md`). Until the Telegram staff channel is wired, staff alerts go to the structured log.
- Every send path needs single-call tests: lost response, kill after accept, programmer error, refused-then-success, failed release, step timeout.
- Adding a channel means classifying its errors into these four cases before it can send.
