# Runbook: backup and restore

> **Status: planned.** No backup or restore script exists in the repository yet. There is no `scripts/backup*`, no `scripts/restore*`, and no backup runit service or cron. The target design is below. Until the scripts land, use the **manual** commands, which only rely on standard tools (`pg_dump`, `pg_restore`, `age`, `rclone`).

## Target design

| Item | Choice |
|---|---|
| What | Nightly `pg_dump -Fc` of the whole `keel` database (schemas `app`, `sis`, `dbos`, plus `drizzle` migration state) |
| Encryption | `age`, to a **public** recipient key. The private key never sits on the phone. |
| Storage | `rclone` to a private Backblaze B2 bucket. The application key is restricted to that one bucket, and a lifecycle rule keeps 30 days. |
| Monitoring | A Healthchecks.io ping after each successful upload (**planned**, with the heartbeat) |
| Recovery targets | Recovery point of 24 h or less (nightly dump). Recovery time of 2 h or less onto the laptop's `local-docker` stack. These are **targets**, to be confirmed by measured drills. |
| Drill | Monthly restore on the laptop from B2. Record the measured time below. |

WAL archiving (point-in-time recovery) is deferred to a VPS deployment.

## One-time setup (manual)

On the laptop, which holds the private key:

```sh
age-keygen -o ~/.config/keel/backup-age.key      # keep offline / in a password manager
age-keygen -y ~/.config/keel/backup-age.key      # prints the public recipient (age1...)
```

On the phone:

```sh
pkg install -y age rclone
rclone config            # create a remote named "b2" with the bucket-restricted application key
mkdir -p ~/.config/keel && chmod 700 ~/.config/keel
printf '%s\n' 'age1...your-public-recipient...' > ~/.config/keel/backup-recipient.txt
```

## Back up now (manual)

Run on the phone. `pg_dump` connects over the Unix socket as the Termux user, so no password is needed.

```sh
set -o pipefail
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
pg_dump -Fc keel \
  | age -R ~/.config/keel/backup-recipient.txt \
  | rclone rcat "b2:<bucket>/keel/keel-${STAMP}.dump.age"
rclone lsl "b2:<bucket>/keel/" | tail -n 3
```

The dump is encrypted before it leaves the phone. Never write an unencrypted dump to shared storage.

## Restore drill on the laptop (manual)

1. **Start an empty local database, without the runtime:**

   ```sh
   docker compose -f infra/compose/compose.yaml down -v            # destroys the LOCAL volume only
   docker compose --env-file .env -f infra/compose/compose.yaml up -d --wait postgres
   ```

   The image tag (`pgvector/pgvector:0.8.7-pg18`) matches the phone's pgvector `v0.8.7`, so the extension restores at the same version. With `KB_VECTOR_BACKEND=memory` the schema is the same (`real[]`), so the dump restores either way (ADR 0008).

2. **Download, decrypt and restore** (time this step):

   ```sh
   time ( rclone cat "b2:<bucket>/keel/keel-<STAMP>.dump.age" \
     | age -d -i ~/.config/keel/backup-age.key \
     | docker compose -f infra/compose/compose.yaml exec -T postgres \
         pg_restore -U keel -d keel --no-owner --exit-on-error )
   ```

3. **Keep outbound off.** In `.env`, set `OUTBOUND_ENABLED=false`. That is the default in `.env.example` and in `compose.yaml`.

4. **Check the schema and data:**

   ```sh
   pnpm db:migrate        # applies only migrations newer than the dump
   pnpm --filter @keel/runtime exec tsx --env-file-if-exists=../../.env src/main.ts --self-check
   ```

   The self-check's `dbos.active` count shows workflows that came from the phone's releases.

5. **Reconcile before anything may send** (also required for a real recovery onto a new host):
   - **Suppressions and takeovers.** Re-apply every opt-out and takeover recorded after the dump, using the Telegram or WhatsApp history (see [opt-out-and-human-takeover.md](opt-out-and-human-takeover.md)). A restored database can predate an opt-out.
   - **Outbox.** Treat every `sending` row as `unknown`, and resolve `unknown` rows against provider history (see [stuck-or-unknown-sends.md](stuck-or-unknown-sends.md)).
   - **Workflows of releases that are not running.** List them and cancel them, otherwise they block every drain (see [drain-and-deploy.md](drain-and-deploy.md#drain-times-out)):

     ```sh
     pnpm --filter @keel/runtime exec dbos workflow list -S PENDING -s "postgres://keel:<local password>@127.0.0.1:55432/keel"
     pnpm --filter @keel/runtime exec dbos workflow cancel <workflow-id> -s "postgres://keel:<local password>@127.0.0.1:55432/keel"
     ```

6. Only then start the runtime, and enable outbound if this is a real recovery.

## Drill log

| Date | Dump age | Size | Restore time | Notes |
|---|---|---|---|---|
| _no drill run yet_ | | | | |

## Planned work

- `scripts/backup.sh` (dump, encrypt, upload, ping) and a nightly runit service or Termux job on the phone.
- `scripts/restore.sh` for the drill above, including the reconciliation checklist.
- Alerts when the backup ping is missed, when free disk drops below 5 GB, or when the database grows past 2 GB.
- A CI test that restores a `memory`-backend dump into the pgvector image and runs the retrieval cases.
