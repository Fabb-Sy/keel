# Keel runbooks

These are task-oriented operating guides for Keel. Each one says when to use it, then gives commands you can paste. Every command, path, flag and env variable was checked against the repository on 2026-12-18. Anything not built yet is marked **planned**, together with the manual workaround to use until then.

| Runbook | Use it when |
|---|---|
| [local-docker.md](local-docker.md) | Setting up the laptop stack: compose up, migrate, seed, ingest, web chat, self-check |
| [edge-termux.md](edge-termux.md) | Installing on, deploying to, rolling back, or inspecting the phone (`edge-termux` profile) |
| [drain-and-deploy.md](drain-and-deploy.md) | Shipping a release safely, or a deploy that stopped half-way |
| [stuck-or-unknown-sends.md](stuck-or-unknown-sends.md) | An outbox row is `unknown` or stuck in `sending`, or someone may have been messaged twice |
| [opt-out-and-human-takeover.md](opt-out-and-human-takeover.md) | A user asked to stop or asked for a human, or staff need to hand a chat back |
| [budget-exhausted.md](budget-exhausted.md) | Replies became canned or stopped, or the provider returns 429 |
| [backup-and-restore.md](backup-and-restore.md) | Nightly backups and restore drills (largely **planned**) |
| [incident-checklist.md](incident-checklist.md) | Anything is wrong and you do not know where to start |

## Conventions used in all runbooks

- **Laptop commands** run from the repository root, with Node 24 and pnpm on the `PATH`.
- **Phone commands** run in Termux on the phone, over `ssh <phone-alias>`. The examples use an `~/.ssh/config` alias named `phone`. `infra/termux/deploy.sh` has its own default alias; pass `--host phone` to use yours.
- **Local database shell:**

  ```sh
  docker compose -f infra/compose/compose.yaml exec postgres psql -U keel -d keel
  ```

- **Phone database shell** (Unix socket as the Termux user, no password on the command line):

  ```sh
  psql -X keel
  ```

- **Admin API.** It listens only on `127.0.0.1:${ADMIN_PORT:-3001}`, and only when `ADMIN_TOKEN` is set. The examples define this helper once per shell. It keeps the token out of `argv` and shell history:

  ```sh
  set -a; . ~/keel/.env; set +a        # on the phone; on the laptop: set -a; . ./.env; set +a
  keel_admin() {                       # usage: keel_admin GET /admin/drain
    hdr="$(mktemp)"; chmod 600 "$hdr"
    printf 'Authorization: Bearer %s\n' "$ADMIN_TOKEN" >"$hdr"
    curl -sS -X "$1" -H @"$hdr" -H 'Content-Type: application/json' \
      ${3:+--data "$3"} "http://127.0.0.1:${ADMIN_PORT:-3001}$2"
    rm -f "$hdr"; echo
  }
  ```

  The endpoints are:

  | Endpoint | What it does |
  |---|---|
  | `GET /admin/flags` | Lists every runtime flag |
  | `PUT /admin/flags/<name>` with body `{"value":true\|false}` | Sets `outbound_enabled` or `outbound_enabled:<agent>` |
  | `GET /admin/drain` | Shows the drain status, held rows and blocking workflows |
  | `POST /admin/drain` | Sets the drain flag |
  | `POST /admin/undrain` | Relays held rows, then clears the drain flag |

  A `keel drain status|off` CLI wrapper is **planned**. Until it exists, use `keel_admin` as shown.

- **Staff alerts** (`unknown` sends, budget alerts) are written as structured log lines with `component: "staff-alerts"`. Delivering them to the staff Telegram chat is **planned**.

## Not in scope here

Per-agent runbooks for non-technical staff (support, sales follow-up, retention) are written next to each agent once it is wired into the runtime. The support agent is wired into chat turns; sales follow-up and retention wiring is **planned**.
