#!/usr/bin/env bash
# Simulate Termux paths and package/supervisor commands. SQL runs against a
# disposable PostgreSQL 18 cluster with no host port and no network access.
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
container=""
cleanup() {
  if [ -n "$container" ]; then docker rm -fv "$container" >/dev/null; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 1' INT HUP TERM
container="$(docker run -d --network none --user postgres --entrypoint sh \
  pgvector/pgvector:0.8.7-pg18 -ec '
    initdb -D /tmp/test --auth-local=trust --auth-host=scram-sha-256 >/dev/null
    exec postgres -D /tmp/test
  ')"
export container
export HOME="$work" PREFIX="$work/prefix" TEST_HOME="$work"
export PATH="$PREFIX/bin:$PATH"
data="$PREFIX/var/lib/postgresql"
boot="$HOME/.termux/boot/20-keel.sh"
mkdir -p "$data" "$PREFIX/bin" "$PREFIX/var/service/postgres" "$HOME/.termux/boot" \
  "$PREFIX/share/postgresql/extension" "$PREFIX/lib/postgresql"
echo 18 >"$data/PG_VERSION"
touch "$data/postgresql.keel.conf" "$PREFIX/lib/postgresql/vector.so" \
  "$PREFIX/share/postgresql/extension/vector--0.8.7.sql"
for tool in dpkg apt-mark apt-get initdb postgres node sv sv-enable pg_isready psql; do
  install -m 700 "$root/tests/stub" "$PREFIX/bin/$tool"
done
# Ensure unrecognized boot entries block setup before it creates Keel files.
echo sentinel >"$boot"
if sh "$root/setup.sh"; then exit 1; fi
[ ! -d "$HOME/keel" ]
mv "$boot" "$boot.saved"
ln -s "$boot.saved" "$boot"
if sh "$root/setup.sh"; then exit 1; fi
[ ! -d "$HOME/keel" ]
rm "$boot"
sh "$root/setup.sh"
[ "$(stat -c %a "$HOME/keel/.env")" = 600 ]
[ "$(stat -c %a "$boot")" = 700 ]
cmp -s "$root/boot/start-keel.sh" "$boot"
[ -f "$PREFIX/var/service/keel-runtime/down" ]
before="$(sha256sum "$HOME/keel/.env")"
sh "$root/setup.sh"
[ "$before" = "$(sha256sum "$HOME/keel/.env")" ]
grep -qx sentinel "$boot.saved"
echo "Setup collision, SCRAM and repeat-run checks passed"
