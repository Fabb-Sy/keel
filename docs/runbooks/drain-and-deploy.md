# Runbook: drain and deploy

Use this to ship a release to the phone, to understand where a deploy stopped, or to drain and undrain by hand. The design is explained in ADR 0010. The admin helper `keel_admin` is defined in the runbooks [README](README.md).

## Normal deploy

```sh
pnpm build && scripts/release/pack.sh v0.1.1
./infra/termux/deploy.sh --host phone --dry-run v0.1.1 dist/release/keel-v0.1.1.tar.gz
./infra/termux/deploy.sh --host phone v0.1.1 dist/release/keel-v0.1.1.tar.gz
```

Watch the `[keel-deploy@phone]` lines. A good deploy ends with `Release v0.1.1 is live (previous: v0.1.0)`.

Before you start:

- [ ] All migrations in the release are **expand-only**: no dropped or renamed columns that the running release reads.
- [ ] The release name is new. A release directory is never overwritten, so a rebuilt artifact needs a new version.
- [ ] Nobody else is deploying. A file lock enforces this, but tell the team anyway.
- [ ] You have a terminal open on the phone with the runtime log (see [edge-termux.md](edge-termux.md), section 5).

## What the script does, and what to do when it stops

| # | Step | Failure message | State after failure | What to do |
|---|---|---|---|---|
| 1 | Checksum, attestation, archive inspection, staging, `main.js --self-check` | `SHA-256 mismatch`, `attestation verification failed`, `archive contains links…`, `self-check failed with exit N; nothing was changed` | Unchanged | Fix the artifact or the env. Read the self-check JSON for the failing check. Exit 64 means the release has no `--self-check`. |
| 2 | Set the drain flag on the serving release (`POST /admin/drain`) | `could not set the drain flag`, `The runtime admin drain API is unavailable` | Unchanged | Make sure the runtime is up and `ADMIN_TOKEN` is in the env file. The script fails closed and never deploys without a drain. |
| 3 | Wait 120 s for zero `PENDING` or `ENQUEUED` workflows | `drain timed out; the old release keeps serving` | Old release serving, undrained by the script | See [Drain times out](#drain-times-out). |
| 4 | Stop the service and re-check | `N workflow(s) appeared before the stop completed` | Old release restarted and undrained | Retry the deploy. If it repeats, check for a cron or relay that keeps enqueuing. |
| 5 | `main.js migrate` with the new release | `migration failed` | Old release restarted (expand-only migrations keep it compatible) and undrained | Read the log. A partly applied migration must be fixed forward with a new release. |
| 6–7 | Switch `current` and start, then `/healthz` must report the new release within 60 s | `health gate failed for <release>` | Links switched back, previous release started and verified, undrained | Read `$PREFIX/var/log/sv/keel-runtime/current` for `startup_failed` and its `failure` code. |
| 8 | Relay held rows and clear the flag (`POST /admin/undrain`, up to 5 tries) | `Release X is serving but still drained` (exit 2) | New release serving, **still drained** | Run `keel_admin POST /admin/undrain` on the phone. Repeat until it returns 200. |

If you see `CRITICAL: previous release … is not healthy`, the rollback also failed. Go to [incident-checklist.md](incident-checklist.md).

## Manual drain status, drain and undrain

Run these on the phone (or on the laptop with `pnpm dev` and `ADMIN_TOKEN` set):

```sh
keel_admin GET  /admin/drain      # {"draining":..,"heldInboxRows":..,"blockers":[..],"setAt":..,"release":..}
keel_admin POST /admin/drain      # set the flag (waits for in-flight intake transactions)
keel_admin POST /admin/undrain    # relay held rows in inbox order, then clear; 409 if held rows remain
```

While drained:

- Webhooks and web chat messages are stored as `held_for_drain` and acknowledged.
- Crons (reconciler, deadline sweep) do nothing.

A drain that stays set for more than 15 minutes is an incident. Undrain, or finish the deploy. An alert for this is **planned**.

## Drain times out

`GET /admin/drain` lists the `blockers` grouped by `version`, `queue`, `name` and `status` (`PENDING`, `ENQUEUED` or `DELAYED`). The deploy script waits only for `PENDING` and `ENQUEUED`.

1. **Short spike of real work** (blockers on the current version that are draining down): wait a minute and deploy again.
2. **Orphaned workflow.** These are workflows of a release that no longer runs, for example after a restore, or of a renamed workflow or queue. No process will ever finish them. Inspect them from the laptop through an SSH tunnel to the phone's Postgres:

   ```sh
   ssh -N -L 55433:127.0.0.1:5432 phone &            # tunnel; stop it with: kill %1
   read -rs KEEL_DB_PASSWORD                         # paste the password part of DATABASE_URL on the phone
   SYSDB="postgresql://keel:${KEEL_DB_PASSWORD}@127.0.0.1:55433/keel"
   pnpm --filter @keel/runtime exec dbos workflow list -S PENDING -s "$SYSDB"
   pnpm --filter @keel/runtime exec dbos workflow list -S ENQUEUED -v <old-release> -s "$SYSDB"
   pnpm --filter @keel/runtime exec dbos workflow steps <workflow-id> -s "$SYSDB"
   ```

3. For each orphan, either:
   - **Resume** it on a release that has the same code. Redeploy that release, or roll back to it, and let it finish.
   - **Cancel** it, after you have checked what side effects it already had. Chat workflow IDs are `<channel>:<chat_id>:<message_id>`. Look up that inbox row and its `reply:<inbox_event_id>` outbox row (see [stuck-or-unknown-sends.md](stuck-or-unknown-sends.md)):

     ```sh
     pnpm --filter @keel/runtime exec dbos workflow cancel <workflow-id> -s "$SYSDB"
     ```

   Never cancel a workflow whose outbox row is `sending` without first reconciling that row.

Then deploy again.

## Rehearsals to run after changing the protocol

- Kill the worker in the middle of a step: the old work completes exactly once.
- Crash between the stop and the undrain: the runtime restarts drained, and `POST /admin/undrain` completes the relay.
- Hold two messages in one conversation during a drain: they are answered in order.
- Let a cron tick fire during a drain: no work is done.

The integration tests in `apps/runtime/test/api/drain-relay.integration.test.ts` cover the relay ordering. Repeating the other rehearsals on the phone is a manual step.
