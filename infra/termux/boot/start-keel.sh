#!/data/data/com.termux/files/usr/bin/sh
# Termux:Boot script for Keel edge-termux runtime.
# Install on the phone as ~/.termux/boot/20-keel.sh (chmod 700) so any existing
# user boot script (such as ~/.termux/boot/start-server) is preserved.

set -eu
export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
export HOME="${HOME:-/data/data/com.termux/files/home}"
export PATH="$PREFIX/bin:$PATH"
export SVDIR="$PREFIX/var/service"
export LOGDIR="$PREFIX/var/log"

termux-wake-lock || echo "Keel wake lock unavailable" >&2

exec "$PREFIX/bin/service-daemon" start
