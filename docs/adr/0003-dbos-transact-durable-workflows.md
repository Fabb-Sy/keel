# ADR 0003: DBOS Transact on Postgres for durable workflows

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

An agent turn is a short sequence of side-effecting steps: load the conversation, call a model (maybe twice), write an outbox row, send through a channel. The process can die at any point. On a phone, Android may kill it. On a laptop, it is often a deploy or a restart. After a crash, the steps that already finished must not run again (that would cost quota or send twice), and the unfinished ones must resume on their own.

The production host is a phone with about 2.7 GiB of free RAM and a 20-connection Postgres. Every extra server process costs memory we do not have. Postgres is already required for the inbox, the outbox, the knowledge base and the student data.

## Options considered

1. **pg-boss.** A Postgres job queue with per-key strict FIFO (`key_strict_fifo`) and dependent jobs. It is a solid fallback, but a job is the unit of retry. A multi-step turn would need hand-written checkpoints between steps.
2. **Temporal, or Hatchet as a server.** Mature durable execution, but each one is a separate service with its own database and a RAM footprint that does not fit next to Postgres on the phone.
3. **Hosted workflow services.** They need an account and a public callback, and they put a third party in the path of every turn.
4. **Hand-rolled state machine tables.** Full control, but we would be re-implementing step checkpointing, recovery and queues ourselves.
5. **DBOS Transact** (chosen).

## Decision

- **DBOS Transact** (TypeScript SDK, pinned) runs inside the runtime process. Its system tables live in schema `dbos` of the same `keel` database (`systemDatabaseSchemaName`), next to `app` and `sis`. DBOS was chosen for **function-level checkpointing**: a turn stays one readable function, and completed steps are not redone after a crash.
- The worker sets `applicationVersion` from `KEEL_RELEASE` through `DBOS.setConfig`, before `DBOS.launch()`. We do not use the `DBOS__APPVERSION` variable or the source-hash default. `edge-termux`, `vps-docker` and `NODE_ENV=production` refuse to start without `KEEL_RELEASE` (`packages/config`).
- Queues (`apps/runtime/src/roles/worker/dbos.ts`):
  - `chat`: partitioned by conversation with partition concurrency 1, so a conversation runs one turn at a time in arrival order.
  - `pending`, `retention` and `ingest`: concurrency 1 each.
- The DBOS system pool is 6 connections, out of a budget of 20.
- Intake enqueues work with `dbos.enqueue_workflow` in the same SQL transaction as the inbox insert (ADR 0005).
- Long waits are rows, not sleeping workflows (ADR 0007).
- Maintenance crons (outbox reconciler, pending-action sweeper) run every 5 minutes in "when active" mode, so missed ticks are not backfilled.
- One retry layer: only DBOS step retries. SDK and HTTP-client retries are off. Send steps follow the stricter rules in ADR 0006.
- If DBOS has to be replaced, the fallback order is pg-boss, then Hatchet Lite.

## Consequences

- Recovery is automatic, but each step must be idempotent or protected by the outbox claim.
- Recovery depends on the release that is running, so deploys must drain work across releases first (ADR 0010). One orphaned `PENDING` row from a release that is gone blocks every drain, so the runbooks cover how to find it and cancel it.
- `dbos.workflow_status` and the step outputs grow with traffic. A retention job that deletes completed records older than 14 days is planned.
- The worker is coupled to one SDK's SQL schema. Upgrades are pinned and tested against the drain and recovery integration tests.
