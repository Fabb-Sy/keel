#!/data/data/com.termux/files/usr/bin/sh
# Optional public ingress through Tailscale Funnel: a stable https://<name>.<tailnet>.ts.net
# URL with streaming support (the web chat uses Server-Sent Events). Run after setup.sh with
# sh ~/keel-setup/setup-funnel.sh and repeat until it prints the public URL; each run does the
# next step:
#   1. installs a verified tailscale build into ~/keel/tools and the keel-tailscale service;
#   2. prints a login URL for a new device (approve it in your browser);
#   3. enables Funnel to the runtime port (prints a link if Funnel is off for the tailnet);
#   4. sets WEBCHAT_ALLOWED_ORIGIN and WEBCHAT_CLIENT_IP_HEADER and restarts keel-runtime.
# Pass --remove to turn Funnel off and stop the service.
set -eu
umask 077
SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
export HOME="${HOME:-/data/data/com.termux/files/home}"
export PATH="$PREFIX/bin:$PATH" LC_ALL=C
export SVDIR="${SVDIR:-$PREFIX/var/service}"
KEEL_HOME="$HOME/keel"
TOOLS="$KEEL_HOME/tools"
STATE="$KEEL_HOME/tailscale"
ENV_FILE="$KEEL_HOME/.env"
SERVICE="$SVDIR/keel-tailscale"
HOSTNAME_TS="${KEEL_FUNNEL_HOSTNAME:-keel}"
TAILSCALE_VERSION="${TAILSCALE_VERSION:-1.106.6}"
PKGS="https://pkgs.tailscale.com/stable"
TMP=""

log() { printf '[keel-funnel] %s\n' "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }
cleanup() { [ -z "$TMP" ] || rm -rf -- "$TMP"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
# Same seccomp workaround as the service: no PATH lookups inside the tailscale CLI.
ts() { env PATH=/nonexistent "$TOOLS/tailscale" --socket="$STATE/tailscaled.sock" "$@"; }

for path in "$KEEL_HOME" "$TOOLS" "$TOOLS/tailscale" "$TOOLS/tailscaled" "$STATE" "$ENV_FILE" \
  "$SVDIR" "$SERVICE" "$SERVICE/log" "$SERVICE/run" "$SERVICE/log/run"; do
  [ ! -L "$path" ] || die "refusing symlink at $path"
done

if [ "${1:-}" = --remove ]; then
  if [ -e "$STATE/tailscaled.sock" ]; then ts funnel reset >/dev/null 2>&1 || true; fi
  if [ -d "$SERVICE" ]; then
    touch "$SERVICE/down"
    sv down "$SERVICE" >/dev/null 2>&1 || true
  fi
  log "Funnel reset and keel-tailscale stopped. Update WEBCHAT_ALLOWED_ORIGIN in $ENV_FILE."
  exit 0
fi
[ $# -eq 0 ] || die "usage: setup-funnel.sh [--remove]"

[ -d "$KEEL_HOME" ] && [ -f "$ENV_FILE" ] || die "run setup.sh first"
[ "$(stat -c '%a:%h' "$ENV_FILE")" = 600:1 ] || die "expected a private regular env file (mode 600)"
[ -d "$SVDIR" ] || die "termux-services is not installed"
[ -f "$SCRIPT_DIR/services/keel-tailscale/run" ] && [ -f "$SCRIPT_DIR/services/keel-tailscale/log/run" ] \
  || die "missing service files for keel-tailscale"
for cmd in curl tar sha256sum flock node sv timeout; do
  command -v "$cmd" >/dev/null 2>&1 || die "missing command: $cmd"
done
# Same filesystem as the env file, which is replaced by rename.
TMP="$(mktemp -d "$KEEL_HOME/.funnel.XXXXXXXX")"

# Step 1: binaries and service.
if [ ! -x "$TOOLS/tailscaled" ] || [ ! -x "$TOOLS/tailscale" ]; then
  name="tailscale_${TAILSCALE_VERSION}_arm64"
  log "Downloading $name"
  curl -fsSL -o "$TMP/$name.tgz" "$PKGS/$name.tgz" || die "download failed"
  sum="$(curl -fsSL "$PKGS/$name.tgz.sha256")" || die "checksum download failed"
  printf '%s  %s\n' "$sum" "$TMP/$name.tgz" | sha256sum -c - >/dev/null || die "checksum mismatch"
  tar -xzf "$TMP/$name.tgz" -C "$TMP" "$name/tailscale" "$name/tailscaled"
  mkdir -p "$TOOLS"
  for bin in tailscale tailscaled; do
    install -m 700 "$TMP/$name/$bin" "$TMP/$bin.new"
    mv -f -- "$TMP/$bin.new" "$TOOLS/$bin"
  done
fi
if [ -e "$SERVICE" ] && { [ ! -f "$SERVICE/run" ] || ! grep -q 'keel-tailscale' "$SERVICE/run"; }; then
  die "unrecognized service at $SERVICE"
fi
mkdir -p "$SERVICE/log" "$STATE"
for file in run log/run; do
  if ! cmp -s "$SCRIPT_DIR/services/keel-tailscale/$file" "$SERVICE/$file" || [ ! -x "$SERVICE/$file" ]; then
    install -m 700 "$SCRIPT_DIR/services/keel-tailscale/$file" "$TMP/run"
    mv -Tf -- "$TMP/run" "$SERVICE/$file"
  fi
done
rm -f -- "$SERVICE/down"
i=0
until ts status --json >"$TMP/status.json" 2>/dev/null; do
  # runsvdir notices a new service directory within a few seconds.
  sv up "$SERVICE" >/dev/null 2>&1 || true
  i=$((i + 1))
  [ "$i" -lt 30 ] || die "tailscaled did not start, see $PREFIX/var/log/sv/keel-tailscale"
  sleep 2
done
json() { node -e '
  const s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const v = process.argv[2].split(".").reduce((o, k) => (o == null ? o : o[k]), s);
  console.log(v ?? "");
' "$TMP/status.json" "$1"; }

# Step 2: login. A freshly started daemon reports NoState or Starting before its saved login
# is restored.
i=0
while [ "$(json BackendState)" = NoState ] || [ "$(json BackendState)" = Starting ]; do
  i=$((i + 1))
  [ "$i" -lt 15 ] || break
  sleep 2
  ts status --json >"$TMP/status.json" 2>/dev/null || true
done
if [ "$(json BackendState)" != Running ]; then
  log "Approve this device in your browser, then run the script again:"
  timeout 20 env PATH=/nonexistent "$TOOLS/tailscale" --socket="$STATE/tailscaled.sock" \
    up --hostname="$HOSTNAME_TS" --accept-dns=false 2>&1 | sed -n 's/^[[:space:]]*\(https:\/\/login\.tailscale\.com\/[^[:space:]]*\).*/  \1/p' || true
  exit 0
fi

# Step 3: Funnel to the runtime port.
PORT="$(node -e '
  const data = require("node:fs").readFileSync(process.argv[1], "utf8");
  console.log(require("node:util").parseEnv(data).PORT ?? "8787");
' "$ENV_FILE")"
case "$PORT" in '' | *[!0-9]*) die "invalid PORT in $ENV_FILE" ;; esac
if ! ts funnel status 2>/dev/null | grep -q "proxy http://127.0.0.1:$PORT"; then
  if ! timeout 30 env PATH=/nonexistent "$TOOLS/tailscale" --socket="$STATE/tailscaled.sock" \
    funnel --bg "$PORT" >"$TMP/funnel.log" 2>&1; then
    link="$(sed -n 's/^[[:space:]]*\(https:\/\/login\.tailscale\.com\/[^[:space:]]*\).*/\1/p' "$TMP/funnel.log")"
    [ -n "$link" ] || die "tailscale funnel failed: $(tail -n 3 "$TMP/funnel.log")"
    log "Funnel is not enabled for this tailnet. Enable it here, then run the script again:"
    printf '  %s\n' "$link"
    exit 0
  fi
fi

# Step 4: runtime origin. Funnel appends the client address to X-Forwarded-For, so the last hop
# is trustworthy (client-ip.ts reads only the last value).
host="$(json Self.DNSName)"
host="${host%.}"
printf '%s\n' "$host" | grep -Eq '^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$' || die "unexpected node name: $host"
url="https://$host"
set_env() {
  awk -v k="$1" -v v="$2" '
    index($0, k "=") == 1 { if (!done) print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' "$ENV_FILE" >"$TMP/env" && chmod 600 "$TMP/env" && mv -f -- "$TMP/env" "$ENV_FILE"
}
env_value() { node -e '
  const data = require("node:fs").readFileSync(process.argv[1], "utf8");
  console.log(require("node:util").parseEnv(data)[process.argv[2]] ?? "");
' "$ENV_FILE" "$1"; }
exec 9>>"$KEEL_HOME/.deploy.lock"
flock -n 9 || die "another deployment or setup is in progress"
changed=0
if [ "$(env_value WEBCHAT_ALLOWED_ORIGIN)" != "$url" ]; then
  set_env WEBCHAT_ALLOWED_ORIGIN "$url" || die "could not update $ENV_FILE"
  changed=1
fi
if [ "$(env_value WEBCHAT_CLIENT_IP_HEADER)" != X-Forwarded-For ]; then
  set_env WEBCHAT_CLIENT_IP_HEADER X-Forwarded-For || die "could not update $ENV_FILE"
  changed=1
fi
if [ "$changed" = 1 ] && sv status "$SVDIR/keel-runtime" 2>/dev/null | grep -q '^run:'; then
  sv restart "$SVDIR/keel-runtime" >/dev/null
  log "keel-runtime restarted for the new origin"
fi
log "Public URL: $url (web chat at $url/chat)"
