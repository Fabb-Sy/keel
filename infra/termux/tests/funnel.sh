#!/usr/bin/env bash
# Simulate Termux paths, runit and the tailscale CLI to walk setup-funnel.sh through login,
# the Funnel enable link, origin rewrite (restart only on change), name validation and removal.
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export HOME="$work" PREFIX="$work/prefix" SVDIR="$work/prefix/var/service" STUB="$work"
export PATH="$PREFIX/bin:$PATH"
mkdir -p "$PREFIX/bin" "$SVDIR" "$HOME/keel/tools"
env_file="$HOME/keel/.env"

# The CLI runs with PATH=/nonexistent (seccomp workaround), so the stub uses absolute paths.
cat >"$HOME/keel/tools/tailscale" <<'EOF'
#!/bin/bash
shift # --socket=...
s="$(/bin/cat "$STUB/backend")"
case "$*" in
  "status --json") printf '{"BackendState":"%s","Self":{"DNSName":"%s"}}' "$s" "$(/bin/cat "$STUB/dnsname")" ;;
  up\ *) printf '\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/abc123\n' ;;
  "funnel status") [ ! -e "$STUB/funnel-on" ] || echo "|-- / proxy http://127.0.0.1:8787" ;;
  "funnel --bg 8787")
    if [ -e "$STUB/funnel-allowed" ]; then : >"$STUB/funnel-on"; echo Success.; exit 0; fi
    printf 'Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=n1\n'
    exit 1 ;;
  "funnel reset") : >"$STUB/funnel-reset" ;;
  *) exit 2 ;;
esac
EOF
cp "$HOME/keel/tools/tailscale" "$HOME/keel/tools/tailscaled"
cat >"$PREFIX/bin/sv" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$STUB/sv.log"
if [ "$1" = status ]; then echo "run: keel-runtime: (pid 1) 10s"; fi
EOF
chmod 700 "$HOME/keel/tools/tailscale" "$HOME/keel/tools/tailscaled" "$PREFIX/bin/sv"
: >"$work/sv.log"
echo NeedsLogin >"$work/backend"
echo keel.tail1234.ts.net. >"$work/dnsname"
printf 'PORT=8787\nWEBCHAT_ALLOWED_ORIGIN=http://localhost:8787\nOTHER=kept\n' >"$env_file"
chmod 600 "$env_file"
original="$(sha256sum "$env_file")"
run() { sh "$root/setup-funnel.sh" >"$work/out" 2>&1; }
restarts() { grep -c '^restart' "$work/sv.log" || true; }

# Step 1-2: service installed, login link shown, env untouched.
run
grep -q 'https://login.tailscale.com/a/abc123' "$work/out"
[ -x "$SVDIR/keel-tailscale/run" ] && [ -x "$SVDIR/keel-tailscale/log/run" ]
[ ! -e "$SVDIR/keel-tailscale/down" ]
[ "$original" = "$(sha256sum "$env_file")" ]

# A daemon still restoring its login is waited for, not sent to login.
echo Starting >"$work/backend"
(sleep 3; echo Running >"$work/backend") &
run
wait
if grep -q 'abc123' "$work/out"; then exit 1; fi

# Step 3: Funnel off for the tailnet: enable link shown, env untouched.
echo Running >"$work/backend"
run
grep -q 'https://login.tailscale.com/f/funnel?node=n1' "$work/out"
[ "$original" = "$(sha256sum "$env_file")" ]

# Step 4: origin and header set, one restart, other keys kept, file stays private.
: >"$work/funnel-allowed"
run
grep -q 'Public URL: https://keel.tail1234.ts.net' "$work/out"
grep -qx 'WEBCHAT_ALLOWED_ORIGIN=https://keel.tail1234.ts.net' "$env_file"
grep -qx 'WEBCHAT_CLIENT_IP_HEADER=X-Forwarded-For' "$env_file"
grep -qx 'OTHER=kept' "$env_file"
[ "$(grep -c '^WEBCHAT_ALLOWED_ORIGIN=' "$env_file")" = 1 ]
[ "$(stat -c '%a:%h' "$env_file")" = 600:1 ]
[ "$(restarts)" = 1 ]
[ -z "$(find "$HOME/keel" -maxdepth 1 -name '.funnel.*')" ]

# Repeat run: nothing changes, no restart.
run
[ "$(restarts)" = 1 ]

# Unexpected node names are rejected before any write.
echo 'evil.example.com.' >"$work/dnsname"
before="$(sha256sum "$env_file")"
if run; then exit 1; fi
[ "$before" = "$(sha256sum "$env_file")" ]

# Removal resets Funnel and marks the service down.
: >"$HOME/keel/tailscale/tailscaled.sock"
sh "$root/setup-funnel.sh" --remove >/dev/null
[ -e "$work/funnel-reset" ]
[ -e "$SVDIR/keel-tailscale/down" ]
echo "Funnel login, enable link, origin rewrite, validation and removal checks passed"
