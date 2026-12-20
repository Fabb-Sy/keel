# Runbook: edge-termux (Android phone)

This runbook covers the phone that runs the always-on demo. Node 24 and PostgreSQL 18 run natively in Termux under runit (`termux-services`), with all roles in one process. Keel listens only on `127.0.0.1`, and one tunnel provides public ingress.

> **Re-check before use.** The scripts in `infra/termux/` are being hardened. This runbook describes them by the flags and behaviour in their own headers as of 2026-12-18. Always run `./infra/termux/deploy.sh --help` and read the top of `infra/termux/setup.sh` first. Where `infra/termux/README.md` disagrees with `deploy.sh --help` (it shows an older argument order), trust `--help`.

## Layout on the phone

| Path | What it is |
|---|---|
| `~/keel/.env` (or `~/.config/keel/keel.env` if the first is absent) | The only env file, `chmod 600`. Never in Git or shared storage. |
| `~/keel/releases/<release>/main.js` | Unpacked releases. They are never overwritten. |
| `~/keel/current`, `~/keel/previous` | Symlinks to `releases/<release>` |
| `$PREFIX/var/service/keel-runtime/` | runit service. Its `run` script derives `KEEL_RELEASE` from `~/keel/current`. |
| `$PREFIX/var/service/postgres/` | runit service for PostgreSQL |
| `$PREFIX/var/log/sv/keel-runtime/current` | Runtime log (svlogd, timestamped JSON lines) |
| `~/.termux/boot/20-keel.sh` | Termux:Boot script: wake lock plus `service-daemon start` |

The runtime listens on `127.0.0.1:8787` (`PORT`) and the admin API on `127.0.0.1:3001` (`ADMIN_PORT`).

## 1. First install

1. Install Termux and Termux:Boot **from the same source**. Open Termux:Boot once so Android registers it.
2. In the phone's battery and auto-start settings, exempt both apps from battery optimisation and background killing. Lock Termux in Recents.
3. Enable key-only SSH in Termux, on port 8022:

   ```sh
   pkg install -y openssh
   ```

   - Set `PasswordAuthentication no` in `$PREFIX/etc/ssh/sshd_config`.
   - Listen only on the tailnet address once it is available.
   - On the laptop, add a `phone` alias to `~/.ssh/config`.

4. Copy the setup files and run the idempotent bootstrap:

   ```sh
   scp -r infra/termux phone:~/keel-setup
   ssh phone 'sh ~/keel-setup/setup.sh'
   ```

   `setup.sh` does the following:
   - Installs only `postgresql clang make git termux-services nodejs-lts`, with no full `pkg upgrade`.
   - Runs `initdb` and applies `postgresql.keel.conf` (`max_connections=20`, loopback only).
   - Builds pgvector `PGVECTOR_VERSION` (default `v0.8.7`, matching the Docker image) and runs a smoke query.
   - Creates the `keel` database and a dedicated `keel` login role. It writes `DATABASE_URL` and a random `ADMIN_TOKEN` into the env file.
   - Installs the `keel-runtime` service in the **down** state and the Termux:Boot script.

5. Finish the env file on the phone (`ssh phone`, then edit `~/keel/.env`). Required for this profile:

   ```sh
   KEEL_PROFILE=edge-termux
   KEEL_ROLES=api,worker,mcp
   PORT=8787
   LOG_PSEUDONYM_KEY=<32+ chars: od -An -tx1 -N32 /dev/urandom | tr -d ' \n'>
   PRIVACY_DATA_CLASS=synthetic
   OUTBOUND_ENABLED=false            # turn on once the first deploy is healthy
   KB_VECTOR_BACKEND=pgvector        # memory if the pgvector build failed
   LLM_DEFAULT_MODEL=<exact current model ID>
   GOOGLE_GENERATIVE_AI_API_KEY=<secret>
   ```

   - Add the channel secrets you use (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_CALLBACK_SECRET`, `STAFF_TELEGRAM_USER_IDS`, `WEBCHAT_SESSION_SECRET`, `WEBCHAT_ALLOWED_ORIGIN`, `WEBCHAT_CLIENT_IP_HEADER`).
   - Do **not** set `KEEL_RELEASE`. The run script derives it from the `current` link, and the deploy ignores it.
   - Run `chmod 600 ~/keel/.env`.

6. Build and pack a release on the laptop, then do the first deploy:

   ```sh
   pnpm build
   scripts/release/pack.sh v0.1.0        # dist/release/keel-v0.1.0.tar.gz + .sha256 + SHA256SUMS
   ./infra/termux/deploy.sh --host phone --first-install v0.1.0 dist/release/keel-v0.1.0.tar.gz
   ```

   `--first-install` skips the drain. It is refused if a `current` release already exists.

7. Expose `127.0.0.1:8787` through **one** ingress. The supported one is Tailscale Funnel: run `sh ~/keel-setup/setup-funnel.sh` and repeat it after each browser step until it prints the public URL (`infra/termux/README.md`, section 3). ngrok remains a fallback. Do not use Cloudflare quick tunnels: they do not carry Server-Sent Events, so the web chat gets no replies.

## 2. Deploy a new release

Releases are normally downloaded from GitHub Releases. Publishing them from CI with a build attestation is **planned**. Until then, pack locally as in step 6.

```sh
# Pre-checks only (checksum, archive inspection, self-check on the phone); changes nothing
./infra/termux/deploy.sh --host phone --dry-run v0.1.1 dist/release/keel-v0.1.1.tar.gz

# Real deploy (drain → migrate → switch → health gate → undrain)
./infra/termux/deploy.sh --host phone v0.1.1 dist/release/keel-v0.1.1.tar.gz

# From an HTTPS URL: the checksum comes from --sha256 or <url>.sha256;
# the attestation is verified with `gh attestation verify` when gh is installed
./infra/termux/deploy.sh --host phone v0.1.1 https://github.com/Fabb-Sy/keel/releases/download/v0.1.1/keel-v0.1.1.tar.gz
```

What each step does, and what to do when one fails, is in [drain-and-deploy.md](drain-and-deploy.md).

## 3. Roll back

```sh
./infra/termux/deploy.sh --host phone --rollback --dry-run   # pre-checks the previous release
./infra/termux/deploy.sh --host phone --rollback
```

Rollback switches `current` back to `previous` using the same drain protocol. Migrations are expand-only, so the older release runs on the newer schema. Its self-check reports `migrations: warn` with `ahead > 0`, which is expected after a rollback.

## 4. Services (runit)

Non-interactive SSH does not set `SVDIR`, so export it first:

```sh
ssh phone
export SVDIR="$PREFIX/var/service" LOGDIR="$PREFIX/var/log"
sv status keel-runtime postgres
sv restart keel-runtime          # plain restart: no drain (prefer deploy.sh for releases)
sv down keel-runtime             # stop and keep it stopped
sv up keel-runtime
service-daemon start             # if sv says "unable to open supervise/ok"
```

- `keel-runtime` marks itself down when no release is deployed.
- A plain `sv restart` is safe for recovery. DBOS resumes the same release's work, and the drain flag, if set, persists. It does not relay held messages, though. If the runtime was drained, run `keel_admin POST /admin/undrain` afterwards (see the runbooks [README](README.md)).

## 5. Logs and health

```sh
tail -n 100 "$PREFIX/var/log/sv/keel-runtime/current"
tail -f "$PREFIX/var/log/sv/keel-runtime/current" | grep -E '"level":"(error|fatal)"|staff-alerts'
tail -n 100 "$PREFIX/var/log/sv/postgres/current"
curl -fsS http://127.0.0.1:8787/healthz      # {"status":"ok","release":"<release>","db":"ok",...}
curl -fsS http://127.0.0.1:8787/readyz
```

Run the self-check against the live database. It never launches DBOS, so it is safe while serving:

```sh
cd ~/keel/current && ( set -a; . ~/keel/.env; set +a; \
  KEEL_RELEASE="$(basename "$(realpath ~/keel/current)")" node main.js --self-check )
```

Logs contain pseudonymised identifiers only. Use the database for message content (see ADR 0011).

**Planned:**
- Healthchecks.io heartbeat. `HEALTHCHECKS_PING_URL` is parsed but not used yet.
- RSS, disk and database-size alerts.
- The ngrok request-quota counter alert.

## 6. Troubleshooting

| Symptom | Fix |
|---|---|
| `library "libssl.so.4" not found` from `initdb` | `apt-get install -y openssl` (see `infra/termux/README.md`, section 5) |
| `deploy.sh` says `another deployment is in progress` | Another deploy holds `~/keel/.deploy.lock`. Wait for it. Do not delete the lock while a deploy runs. |
| The service restart-loops after a reboot | Check `tail "$PREFIX/var/log/sv/keel-runtime/current"` for a `startup_failed` line, fix the listed env keys, then `sv restart keel-runtime` |
| The pgvector build failed | Set `KB_VECTOR_BACKEND=memory`. The schema is the same, so no migration is needed (ADR 0008). |
| Termux was killed overnight | Re-check the battery and auto-start exemptions. Check that `~/.termux/boot/20-keel.sh` exists and that Termux:Boot was opened once. |
