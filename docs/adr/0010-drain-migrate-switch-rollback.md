# ADR 0010: Drain, migrate, atomic switch and rollback for releases

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

DBOS recovers a workflow only on a process that runs the same `applicationVersion` (ADR 0003). If a new release starts while workflows of the old release are `PENDING` or `ENQUEUED`, those workflows can be stranded. If a webhook arrives mid-deploy and its work is enqueued under the wrong version, it is never picked up.

The phone has one process, no orchestrator and no blue/green slot. A deploy is therefore a stop and a start, and it has to be safe to abort at any step. The new release must not change anything before we know it can run on Android's runtime (Bionic libc, `process.platform === "android"`).

## Options considered

1. **Restart in place and let DBOS recover.** Simple, but work from the old version can be stranded or run by the wrong code.
2. **Blue/green with two processes.** Zero downtime, but it doubles RAM and connections on the phone, and two executors would compete for the same queues.
3. **Stop intake at the tunnel during deploys.** Providers retry, but some of them give up or back off for long periods, and the web chat would just fail.
4. **A persisted drain flag, expand-only migrations, an atomic symlink switch, a health gate with automatic rollback, and an ordered relay** (chosen).

## Decision

**Drain flag.** The flag is a row in `app.runtime_flags` (`name = 'drain'`), so it survives a crash or restart. While it is set:

- Intake records new events as `held_for_drain` and acknowledges them.
- Every cron handler does nothing.

It is changed through the loopback admin API: `POST /admin/drain`, `POST /admin/undrain`, and `GET /admin/drain` for the status.

**Release protocol** (`infra/termux/deploy.sh` runs `deploy-remote.sh` on the phone):

1. **Pre-checks, with nothing changed yet.** The checksum is verified. For URLs, the build attestation is checked with `gh attestation verify` when `gh` is installed. The archive is inspected (regular files only, no path escapes) and staged. `node main.js --self-check` runs against the live database, and it never launches DBOS.
2. **Set the drain flag** on the release that is serving.
3. **Wait up to 120 s** until no `dbos.workflow_status` row of any version is `PENDING` or `ENQUEUED`. On timeout, undrain and abort. The old release keeps serving.
4. **Stop the service and re-check.** If work appeared during the stop, restart the old release, undrain and abort.
5. **Migrate** with the new release (`main.js migrate`). Migrations are **expand-only**, so the old release stays compatible with the new schema.
6. **Switch atomically.** Update `~/keel/previous`, then rename a temporary symlink over `~/keel/current`. The run script derives `KEEL_RELEASE` from the link target, so the code and its version identity switch together.
7. **Health gate.** `/healthz` must report the new release within 60 s. Otherwise, roll back: stop, switch the links back, start the previous release and verify it.
8. **Relay and undrain.** The serving release re-checks the guards on each held row, in inbox order per conversation, and enqueues the ones that pass. Then, in one transaction, it locks the flag `FOR UPDATE`, confirms no held rows remain, and clears it.

`deploy.sh --rollback` runs the same protocol with the previous release. A release directory is never overwritten. `--dry-run` runs only the pre-checks. A file lock on the phone allows one deployment at a time.

## Consequences

- Deploys can be aborted at every step, and the old release keeps serving until the switch.
- Messages are delayed for the duration of a deploy, but none are lost or reordered.
- Migrations must stay expand-only: no dropping or renaming a column that the previous release reads. Contract steps ship one release later.
- One orphaned workflow (from a removed release, or a renamed workflow or queue) times out every drain. `GET /admin/drain` lists the blockers by version, queue and name, and `docs/runbooks/drain-and-deploy.md` explains how to resolve them.
- Not built yet:
  - The release CI job that publishes the archive with an attestation. Today `scripts/release/pack.sh` builds it locally.
  - A `keel drain` CLI wrapper around the admin API.
