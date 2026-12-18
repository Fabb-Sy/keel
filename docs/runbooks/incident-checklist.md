# Runbook: incident checklist

Use this when something is wrong and you do not yet know what. Work top to bottom, write down times as you go, and **stop harm before you diagnose**.

## 0. Contain (first 5 minutes)

- [ ] **Could users be getting wrong, duplicate or unwanted messages?** Stop outbound now and investigate afterwards:

  ```sh
  keel_admin PUT /admin/flags/outbound_enabled '{"value":false}'
  ```

  If the admin API is unreachable, set `OUTBOUND_ENABLED=false` in the env file and restart: `sv restart keel-runtime` on the phone, or restart the runtime on the laptop. See the [README](README.md) for `keel_admin`.

- [ ] **Is a deploy in progress?** Let `deploy.sh` finish or fail. It rolls back by itself. Never interrupt it between "Switched current" and "Health gate".
- [ ] **Could personal data be leaking** (message bodies or phone numbers in logs, traces or a public URL)? Stop the exporter (unset `OTEL_EXPORTER_OTLP_ENDPOINT`) or the ingress, then follow section 4.
- [ ] Note the start time, the release (`curl -fsS http://127.0.0.1:8787/healthz` on the phone), and who is handling it.

## 1. Triage: what is broken?

| Check (on the phone unless noted) | Command | Healthy |
|---|---|---|
| Process and services | `export SVDIR="$PREFIX/var/service"; sv status keel-runtime postgres` | Both `run:` |
| Liveness and database | `curl -fsS http://127.0.0.1:8787/healthz` | `"status":"ok","db":"ok"` |
| All roles started | `curl -fsS http://127.0.0.1:8787/readyz` | `"status":"ready"` |
| Full self-check | See [edge-termux.md](edge-termux.md), section 5 | `"ok":true` |
| Drain state | `keel_admin GET /admin/drain` | `"draining":false`, `heldInboxRows` 0 |
| Recent errors | `tail -n 200 "$PREFIX/var/log/sv/keel-runtime/current" \| grep -E '"level":"(error\|fatal)"'` | Nothing new |
| Staff alerts | `grep staff-alerts "$PREFIX/var/log/sv/keel-runtime/current" \| tail` | Nothing unhandled |
| Public ingress (from outside) | `curl -fsS https://<public-host>/healthz` | Same as local |
| Outbox | `select state, count(*) from app.outbox_messages group by 1;` | No growing `unknown` or `sending` |
| Disk and memory | `df -h $HOME; free -m` | More than 5 GB free; Node RSS under about 700 MB |

## 2. Go to the matching runbook

| Symptom | Runbook |
|---|---|
| A deploy failed, the runtime is stuck drained, or the drain times out | [drain-and-deploy.md](drain-and-deploy.md) |
| A message was possibly sent twice, or not at all; `unknown` rows | [stuck-or-unknown-sends.md](stuck-or-unknown-sends.md) |
| A user complains that they asked to stop or asked for a human | [opt-out-and-human-takeover.md](opt-out-and-human-takeover.md) |
| Replies are canned or missing on one channel; 429s; `circuit_open` | [budget-exhausted.md](budget-exhausted.md) |
| A boot loop with `startup_failed` | Read its `failure` code: `config_invalid` (fix the env keys listed in `issues`), `training_policy` (ADR 0011), `database_unavailable` (`sv status postgres`, check the Postgres log), `migration_failed`, `dbos_launch_failed` |
| The database is lost or corrupt | [backup-and-restore.md](backup-and-restore.md) |
| The phone is offline, or Termux was killed | Check power and network. Check the battery and auto-start exemptions and Termux:Boot ([edge-termux.md](edge-termux.md)). Telegram can fall back to long polling. Automating that switch is **planned**. |
| Only the public URL fails | The tunnel is down. Restart the ingress (`infra/termux/README.md`, section 3). Keel itself is fine if the local `/healthz` passes. |

## 3. Recover

- Prefer `./infra/termux/deploy.sh --host phone --rollback` over hand-editing symlinks.
- After a plain `sv restart` of a drained runtime, run `keel_admin POST /admin/undrain`.
- Turn outbound back on only when:
  - all `unknown` and `sending` rows are resolved
  - the opt-outs and takeovers are confirmed
  - the cause is understood

  ```sh
  keel_admin PUT /admin/flags/outbound_enabled '{"value":true}'
  ```

## 4. Suspected secret or data exposure

1. Rotate the exposed secret at its source. The secrets live only in `~/keel/.env` on the phone (or `.env` on the laptop):
   - provider API keys
   - `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_CALLBACK_SECRET`
   - `WHATSAPP_*` tokens and the app secret
   - `WEBCHAT_SESSION_SECRET`, `ADMIN_TOKEN`, `LOG_PSEUDONYM_KEY`
   - the database password in `DATABASE_URL`
   - the backup storage key
2. Update the env file (`chmod 600`), then restart the runtime.
3. After changing `TELEGRAM_WEBHOOK_SECRET`, register the webhook again with the new secret token.
4. Rotating `LOG_PSEUDONYM_KEY` breaks correlation with older logs. Note the time of the rotation.
5. All demo data is synthetic. Still record what was exposed, where, and for how long.

Routine rotation (every 90 days) and a list of each secret with its rotation steps are **planned** for this runbook.

## 5. Close

- [ ] Timeline: detection, containment, recovery, all-clear.
- [ ] Impact: users affected (pseudonymised IDs only), messages delayed, duplicated or lost.
- [ ] Root cause, and the test or alert that would have caught it.
- [ ] Follow-up issues filed. A new ADR if a decision changed.
