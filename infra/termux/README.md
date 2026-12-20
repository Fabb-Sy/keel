# Keel `edge-termux` Runtime Host

Reproducible setup and deployment scripts for running the Keel runtime (`KEEL_ROLES=api,worker,mcp`) natively on an Android 11+ arm64 phone inside Termux.

## Measured Device Baseline (2026-12-18)

Measured on the reference phone (`aarch64`, Android 11, 8 cores, about 6 GiB RAM):

| Component | Version / Value |
|---|---|
| PostgreSQL | `18.7` (`postgresql 18.7-1`, held with `apt-mark hold`) |
| pgvector | `v0.8.7` (`vector.so`, built from source with `PG_LDFLAGS="-lm"`) |
| Node.js | `v24.22.3` (`nodejs-lts`) |
| Clang / Make / Git | `clang 21.1.8-3`, `make 4.4.1-1`, `git 2.56.1` |
| RAM (`free -m`, PG idle) | `5775` MiB total, `2577` MiB used, `199` MiB free, `3198` MiB available |
| Postgres RSS (idle) | ~`99.2` MiB combined across backend + background workers |
| `PGDATA` disk usage | `43M` at `$PREFIX/var/lib/postgresql` (`42G` free of `108G`) |
| Ports | `127.0.0.1:5432` (PostgreSQL, scram-sha-256 over TCP), `127.0.0.1:8787` (Keel API), `127.0.0.1:3001` (admin API), `8022` (`sshd`) |

---

## Files in `infra/termux/`

- [`setup.sh`](setup.sh) — Idempotent bootstrap: missing packages only, `initdb`, mobile PG tuning, pinned `pgvector` build (skipped when installed) + smoke query, dedicated `keel` database role with a generated password, SCRAM checks for all TCP rules, `runit` service, Termux:Boot script.
- [`postgresql.keel.conf`](postgresql.keel.conf) — PostgreSQL mobile tuning (`shared_buffers=256MB`, `max_connections=20`, flash-friendly checkpoints, TCP on `127.0.0.1` only for new clusters).
- [`services/keel-runtime/run`](services/keel-runtime/run) — `runit` service script: loads one env file (`~/keel/.env`, else `~/.config/keel/keel.env`), derives `KEEL_RELEASE` from the `~/keel/current` link, forces `HOST=127.0.0.1`, and marks itself down when no release is deployed yet.
- [`services/keel-runtime/log/run`](services/keel-runtime/log/run) — `runit` log service (`svlogd -tt $LOGDIR/sv/keel-runtime`).
- [`boot/start-keel.sh`](boot/start-keel.sh) — Termux:Boot script (`termux-wake-lock` + `service-daemon start`).
- [`setup-funnel.sh`](setup-funnel.sh) and [`services/keel-tailscale/run`](services/keel-tailscale/run) — Optional public ingress through Tailscale Funnel (section 3).
- [`deploy.sh`](deploy.sh) — Laptop-side release deployment (validation, HTTPS download, SHA-256, attestation, upload). Streams [`deploy-remote.sh`](deploy-remote.sh) to the phone, which runs the locked drain/migrate/switch/health-gate protocol with automatic rollback (section 4).

---

## 1. Fresh Bootstrap (from a clean Termux install)

1. **Install Termux and Termux:Boot from the same source** (both from F-Droid or both from GitHub Releases; Play Store builds cannot share Termux:Boot's UID/signature with F-Droid builds).
2. **Enable SSH access** inside Termux:
   ```sh
   pkg install -y openssh
   mkdir -p ~/.ssh && chmod 700 ~/.ssh
   # Add your laptop public key to ~/.ssh/authorized_keys (chmod 600)
   ```
   Restrict `sshd` (`$PREFIX/etc/ssh/sshd_config`) to key-only authentication (`PasswordAuthentication no`, `ListenAddress <tailnet-ip>` once Tailscale is up; port `8022`).
3. **Copy `infra/termux/` to the phone and run `setup.sh`:**
   ```sh
   ssh keel-phone 'pkg install -y termux-services && mkdir -p ~/keel-setup && service-daemon start'
   scp -r infra/termux/. keel-phone:keel-setup/
   ssh keel-phone 'sh ~/keel-setup/setup.sh'
   ```

   Setup installs missing dependencies only, checks Node 24 and PostgreSQL 18 and holds PostgreSQL. It requires the standard Termux supervisor and a dedicated cluster. It leaves a conflicting `20-keel.sh` untouched. When upgrading, compare the existing file with `boot/start-keel.sh` and move a verified older Keel copy outside the boot directory before rerunning. Setup never enables the Keel service.

4. **Database role and authentication**

   Fresh clusters use SCRAM on TCP and trust on the Termux private socket. Setup preserves the HBA file on every existing cluster, checks for rule errors and rejects TCP methods other than SCRAM or reject. A shared or unrecognized cluster requires separate review. Setup refuses unexpected owners and role privileges. It never resets an existing password. The generated URL uses the dedicated `keel` database and login, a 64-character lowercase hex password, and `127.0.0.1:5432`. Keep that format so deploy checks and the runtime target the same database.

   For an administrative session use `psql -X -h "$PREFIX/tmp" -d keel`. Keep URLs and credentials out of command arguments. The pinned pgvector build uses a private temporary directory. If it fails, use the memory backend.

5. **Complete the env file (never stored in Git or shared storage):** `setup.sh` creates `~/keel/.env` (`chmod 600`, directory `chmod 700`) with `DATABASE_URL` and `ADMIN_TOKEN`. If only `~/.config/keel/keel.env` exists, that file is used instead. Exactly one file is read: the first that exists. `deploy.sh` refuses to run if the file is readable by other users. Add the rest from `.env.example`:
   - `KEEL_PROFILE=edge-termux`
   - `KEEL_ROLES=api,worker,mcp`
   - `PORT=8787`, `ADMIN_PORT=3001` (admin API, always on `127.0.0.1`)
   - Set model IDs via the env file using the current project settings. See `.env.example`.
   - `KB_VECTOR_BACKEND=pgvector` (set to `memory` if `pgvector` failed to build)
   - `LOG_PSEUDONYM_KEY` (HMAC key, 32 or more characters; required on edge profiles)
   - Do **not** set `KEEL_RELEASE` or `HOST`: the run script derives `KEEL_RELEASE` from the `current` link and forces `HOST=127.0.0.1`.

6. **Verify Termux:Boot on the device:**
   ```sh
   pm list packages | grep termux
   # Expect both:
   #   package:com.termux
   #   package:com.termux.boot
   ```
   Open the **Termux:Boot** app once from the Android launcher so Android registers its `BOOT_COMPLETED` receiver. `setup.sh` installs [`boot/start-keel.sh`](boot/start-keel.sh) at `~/.termux/boot/20-keel.sh` (`chmod 700`) only when it is absent; an identical copy is kept, and a different file or a symlink at that path stops `setup.sh` before it changes anything. Other boot scripts (e.g. `~/.termux/boot/start-server`) are never touched.

---

## 2. OEM Manual Settings (Anti-Kill Checklist)

Many Android OEM skins aggressively kill background apps. Toggle these **by hand** on a fresh phone:

1. **Battery optimization:** Settings → Battery / App Management → **Termux** and **Termux:Boot** → set to **Unrestricted** / **Don't optimize**.
2. **Auto-start / Phone Master:** Open **Phone Master** (or Settings → Special Function / App Launch) → allow **Auto-start** and **Background running** for both Termux and Termux:Boot (or disable Phone Master background cleanup).
3. **Lock in Recents:** Open Termux → open Android Recents → pull down / tap the lock icon on Termux so "Clear all" does not kill it.
4. **Charging & thermals:** Leave the phone ventilated when plugged in 24/7; monitor battery temperature with `termux-battery-status` (requires Termux:API if installed).

---

## 3. Public Ingress for Webhooks

Keel listens only on `127.0.0.1:8787` (the run script forces `HOST=127.0.0.1`; the admin API uses `127.0.0.1:3001`). Expose the API with **one** ingress option below; never expose the admin port.

### Option A: Tailscale Funnel (default, verified 2026-12-20)

Termux has no `tailscale` package and the Android Tailscale app has no Funnel CLI, so Keel runs its own userspace `tailscaled` as a separate tailnet device. Funnel gives a stable `https://<name>.<tailnet>.ts.net` URL with streaming responses, which the web chat needs for Server-Sent Events. Cloudflare quick tunnels (`trycloudflare.com`) do not support Server-Sent Events, so the web chat never receives replies through them.

Run [`setup-funnel.sh`](setup-funnel.sh) on the phone and repeat it until it prints the public URL. Each run does the next step:

1. Downloads the pinned official `linux/arm64` build (checksum verified) into `~/keel/tools` and enables the `keel-tailscale` service. State lives in `~/keel/tailscale`.
2. Prints a login URL. Approve the device in your browser.
3. Enables Funnel to the runtime port. If Funnel is off for the tailnet it prints the enable link; approve it once.
4. Sets `WEBCHAT_ALLOWED_ORIGIN` to the Funnel URL and `WEBCHAT_CLIENT_IP_HEADER=X-Forwarded-For` under the deploy lock, then restarts `keel-runtime` when either value changed.

```sh
scp -r infra/termux/. keel-phone:keel-setup/
ssh keel-phone 'sh ~/keel-setup/setup-funnel.sh'   # repeat after each browser step
ssh keel-phone 'sh ~/keel-setup/setup-funnel.sh --remove'   # Funnel off, service down
```

Notes:

- Android 11+ seccomp kills a process that calls `faccessat2`. Upstream `linux/arm64` Go binaries call it in `exec.LookPath` whenever a candidate exists on `PATH`, so the service and the script run `tailscale`/`tailscaled` with `PATH=/nonexistent`. Userspace networking runs no helper programs.
- The Funnel route is saved in the daemon state, so it returns after a service restart or reboot (Termux:Boot starts all services).
- Funnel appends the real client address to `X-Forwarded-For`; Keel reads only the last hop, so a client-supplied header cannot change rate-limit keys.
- Only the public API port is routed. The admin API stays on `127.0.0.1:3001`.
- Telegram webhooks use `<url>/webhooks/telegram`; the URL is stable, so register it once.

### Option B: ngrok Free Plan (Fallback)

Free tier limits: **1 assigned dev domain** (`*.ngrok-free.app`), **20,000 requests/month**, **1 GB/month**. The browser interstitial applies only to browser `GET` requests; Telegram/WhatsApp webhooks bypass it.

1. Download the `linux-arm64` ngrok archive from the ngrok dashboard into `$PREFIX/bin/ngrok` (`chmod 700 $PREFIX/bin/ngrok`).
2. Configure your authtoken and start the tunnel pointing at `127.0.0.1:8787`:
   ```sh
   ngrok config add-authtoken <YOUR_NGROK_AUTHTOKEN>
   ngrok http --url=<your-dev-domain>.ngrok-free.app 127.0.0.1:8787
   ```
3. If using ngrok, set external UptimeRobot `/healthz` probes to **30 minutes or more** (a 5-minute probe consumes ~8,640 requests/month, or ~43% of the free quota) and rely on outbound Healthchecks.io heartbeats for 5-minute liveness alerts.

---

## 4. Deploying releases from the laptop

Use `deploy.sh [options] <release> <tarball-path-or-https-url>` or `deploy.sh [options] --rollback`. The default host alias is `keel-phone` (override with `--host` or `KEEL_DEPLOY_HOST`). These examples assume a published, attested release.

```sh
./infra/termux/deploy.sh --first-install --dry-run v0.1.0 dist/release/keel-v0.1.0.tar.gz
./infra/termux/deploy.sh --first-install v0.1.0 dist/release/keel-v0.1.0.tar.gz
./infra/termux/deploy.sh --host keel-phone --dry-run v0.1.1 dist/release/keel-v0.1.1.tar.gz
./infra/termux/deploy.sh v0.1.1 https://github.com/Fabb-Sy/keel/releases/download/v0.1.1/keel-v0.1.1.tar.gz
./infra/termux/deploy.sh --rollback --dry-run
./infra/termux/deploy.sh --rollback
```

The [packaging contract](../../scripts/release/README.md) places `main.js`, `main.js.map`, `package.json`, `RELEASE` and `migrations/` with its journal at the archive root. Use `scripts/release/pack.sh`. The requested release must match the single `version=` line in `RELEASE` and fit `^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$`.

- Use public HTTPS asset URLs without credentials or a query string. Downloads require `--sha256 <hex>` or a sibling `.sha256`. For local files the script checks an explicit or adjacent checksum when supplied and always hashes the transferred bytes. A matching hash from the same source detects corruption only.
- When available, `gh attestation verify` must match repo `Fabb-Sy/keel` and signer workflow `Fabb-Sy/keel/.github/workflows/release.yml`. This includes local files and dry runs. Missing `gh` produces a warning. Use `scripts/release/smoke.sh` with a disposable database to test unsigned local builds.
- SSH streams the archive into a private temporary file and the protocol into `bash -s`. The protocol rechecks the SHA-256, rejects unsafe paths, links and special files, and extracts into a unique staging directory. Existing releases stay intact. A kernel lock serializes setup and deployment.
- Both runit and the deployment commands use Node dotenv parsing. Use a single private regular file with mode 600. Keep the generated admin token or supply at least 32 printable non-space ASCII characters. The phone forces the edge profile, all three roles, loopback and a 512 MiB old-space limit. The public and admin ports default to 8787 and 3001.
- `--dry-run` verifies the target with `node main.js --self-check` and checks the current service and admin state if installed. It never sets the drain flag, migrates, changes release links or starts services. It can create the lock and upload directory. `--first-install` requires a disabled service with neither release link and skips draining.
- A normal update requires a healthy, ready, undrained release. After authenticated `POST /admin/drain` it waits up to 120 seconds for all versions to have zero `PENDING`, `ENQUEUED` or `DELAYED` workflows, stops only `keel-runtime` and rechecks the count. Failure restores the old service and requests undrain once healthy.
- Only forward deployment calls `node main.js migrate`, once. Keep migrations backward compatible. `--rollback` uses the existing schema and the prior release. Temporary links switch via `mv -T`. The service derives `KEEL_RELEASE` from the resolved directory on each start.
- Within 60 seconds, the service must return HTTP 200 with matching `release`, `status: ok` and `db: ok` from `/healthz` and `status: ready` from `/readyz`. A failed gate restores both links and verifies the previous version before undraining. Failed first installs leave the service down. After the gate, `POST /admin/undrain` must return 200 and `draining: false`. A 409 is retried. Once relay starts, the target may have enqueued version-specific work and remains selected.

Exit 0 means the requested deployment or dry run passed. Exit 1 indicates a rejected or recovered deployment. Exit 2 requires checking the links, supervisor, health and `GET /admin/drain` before taking further action. Retry undrain on the verified serving version if necessary. SSH and external tools can also return their own error codes. After a connection loss or device crash, inspect state before retrying. Never delete the lock file to force a retry.

Run `bash infra/termux/tests/funnel.sh` for the Funnel setup steps with a simulated `tailscale` CLI. Run `bash infra/termux/tests/deploy.sh` on a Linux development machine with Node, GNU tar and coreutils for a disposable rehearsal. Run `bash infra/termux/tests/setup.sh` with Docker for collision checks and a repeat bootstrap against a disposable PostgreSQL 18 cluster. Both scripts simulate Termux paths and supervision.

## 5. Troubleshooting

- **`CANNOT LINK EXECUTABLE "initdb": library "libssl.so.4" not found`:**
  `postgresql` was installed against OpenSSL 4 while `openssl` 3.x is still installed. Run:
  ```sh
  apt-get install -y openssl
  ```
  This upgrades `openssl` to `1:4.1.1` and installs `openssl3` (`3.6.5`) so `sshd`, `node`, and `git` continue working without running a full `pkg upgrade`.

- **`sv status postgres` says `unable to change to service directory: file does not exist` over SSH:**
  Non-interactive `ssh` shells do not source `$PREFIX/etc/profile.d/start-services.sh`, so `SVDIR` is unset. Always set `export SVDIR="$PREFIX/var/service"` (or pass `$PREFIX/var/service/postgres`).

- **`sv status` says `unable to open supervise/ok: file does not exist`:**
  `runsvdir` (`service-daemon`) is not running. Start it with:
  ```sh
  export SVDIR="$PREFIX/var/service" LOGDIR="$PREFIX/var/log"
  service-daemon start
  ```

- **`setup.sh` stops at `20-keel.sh exists with different content`:** compare it with `boot/start-keel.sh`. If it is an older Keel copy, remove it and re-run; otherwise keep it and install Keel's boot steps by hand.

- **A deploy stopped with `another deployment or setup is in progress`:** a deploy is running, or one was killed. `flock` releases the lock when the process exits, so wait and retry.

- **Check service logs:**
  ```sh
  tail -n 100 "$PREFIX/var/log/sv/postgres/current"
  tail -n 100 "$PREFIX/var/log/sv/keel-runtime/current"
  ```

- **Verify `pgvector` vs `memory` fallback:**
  If `pgvector` fails to build on a device, set `KB_VECTOR_BACKEND=memory` in `~/keel/.env`. Both backends share the `kb_chunks.embedding real[]` schema, so no database migration is needed.
