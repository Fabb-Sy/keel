# ADR 0007: Long waits stored as data instead of sleeping workflows

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

Several flows wait a long time:

- A retention message waits for staff approval in Telegram, and the approval expires.
- A sales follow-up waits up to 3 days for a reply.
- An `unknown` send waits for a staff decision.

A durable workflow engine can express these as a `sleep` or a wait-for-event in the middle of a workflow. Those waits are a problem here:

- A workflow that is waiting stays `PENDING`, and the deploy drain (ADR 0010) waits for zero `PENDING` workflows, so one 3-day wait would block every deploy.
- Recovering a sleeping workflow needs the same code version that started it, which ties old releases to the phone for days.
- Memory-free suspension of waiting workflows is not part of the open-source DBOS feature set we use.

## Options considered

1. **`DBOS.sleep` or `recv` inside the workflow.** The most readable option, but it causes the drain and versioning problems above.
2. **External scheduler** (cron in the OS, a hosted scheduler). It moves state out of Postgres and adds a moving part on the phone.
3. **Rows with deadlines, plus short workflows for each transition** (chosen).

## Decision

- A long wait is a row in `app.pending_actions`, with:
  - `business_key` (unique), `kind`, `subject_ref` and `payload`
  - `deadline_at`
  - `state`: `open`, then `approved`, `rejected`, `expired`, `completed` or `cancelled`
- The workflow that created the row **ends**.
- Each transition starts a new short workflow with a deterministic ID, `pending:<pending_action_id>:<transition>`, on the `pending` queue. The transitions are:
  - a staff button press (signed callback data, checked against `STAFF_TELEGRAM_USER_IDS`)
  - a user reply
  - the deadline sweep
- The **deadline sweep** is a DBOS cron every 5 minutes in "when active" mode. Missed ticks are not backfilled, and the next sweep picks up every overdue row. It does nothing while the drain flag is set.
- State changes are conditional updates (`where state = 'open'`). Together with the deterministic workflow ID, a repeated press or sweep is harmless.

## Consequences

- No workflow lives longer than one turn, so drains finish in seconds and a release can be removed as soon as it stops serving.
- Waits survive restarts, deploys and restores, because they are ordinary rows that can be inspected and fixed with SQL.
- Each flow is split across several small workflows. Reading a flow means following its `pending_actions` row instead of one function.
- A deadline is honoured within one sweep interval (up to about 5 minutes late), which is fine for approval and follow-up windows.
