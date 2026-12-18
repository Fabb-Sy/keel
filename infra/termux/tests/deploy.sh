#!/usr/bin/env bash
# Disposable local phone. Real SSH, supervisor, network and database are never used.
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export HOME="$work" TEST_HOME="$work" PREFIX="$work/prefix"
unset container
export PATH="$PREFIX/bin:$PATH"
service="$PREFIX/var/service/keel-runtime"
mkdir -p "$service" "$HOME/keel/releases" "$PREFIX/bin" "$work/src/migrations/meta"
touch "$service/down"
echo down >"$work/state"
for tool in ssh sv psql curl gh; do install -m 700 "$root/tests/stub" "$PREFIX/bin/$tool"; done
cd "$work"
envfile="$HOME/keel/.env"
printf 'DATABASE_URL=postgresql://keel:%064d@127.0.0.1:5432/keel\nADMIN_TOKEN=%064d\n' 1 2 >"$envfile"
# shellcheck disable=SC2016 # This must reach the dotenv file literally.
printf '%s\n' 'IGNORED=$(touch "$HOME/executed")' >>"$envfile"
touch src/main.js.map src/migrations/meta/_journal.json
echo '{"type":"module"}' >src/package.json
printf '%s\n' '
import fs from "node:fs";
const { KEEL_RELEASE: release, HOME, HOST, PORT, KEEL_PROFILE } = process.env;
if (HOST !== "127.0.0.1" || PORT !== "8787" || KEEL_PROFILE !== "edge-termux") process.exit(78);
if (process.argv[2] === "--self-check") {
  if (release === "v7.0.0") process.exit(78);
  console.log(JSON.stringify({release,ok:true,checks:[
    {name:"platform",detail:{platform:"android"}},
    {name:"vector_backend",status:"ok",detail:{backend:"memory"}}
  ]}));
} else if (process.argv[2] === "migrate") {
  if (release === "v8.0.0") process.exit(1);
  fs.appendFileSync(HOME+"/migrated", release+"\n");
} else fs.writeFileSync(HOME+"/started",release);
' >src/main.js

pack() {
  printf 'version=%s\n' "$1" >src/RELEASE
  tar -C src -czf bundle.tar.gz main.js main.js.map package.json RELEASE migrations
}
count=0
expect() {
  local code="$1" rc=0
  shift
  "$root/deploy.sh" "$@" >log 2>&1 || rc=$?
  if [ "$rc" != "$code" ] || grep -Eq '[0]{63}[12]' log || [ -e executed ]; then
    echo "FAIL $* (exit $rc, expected $code)" >&2
    grep -vE '[0]{63}[12]' log >&2
    exit 1
  fi
  [ -z "$(find keel -name '.staging-*' -o -name '.deploy-tmp.*' -o -name '*.tar.gz')" ]
  count=$((count + 1))
}

expect 1 --rollback --first-install
expect 1 '../bad' missing
expect 1 v1.0.0 http://example.invalid/bundle
pack v1.0.0
expect 1 --sha256 "$(printf '%064d' 0)" v1.0.0 bundle.tar.gz
expect 1 v1.0.0 bundle.tar.gz
for fault in reject corrupt; do
  touch "$fault"
  expect 1 --first-install v1.0.0 bundle.tar.gz
  rm "$fault"
done
expect 1 --first-install v2.0.0 bundle.tar.gz
for path in /absolute migrations/../bad; do
  tar -C src -czf bad.tgz --transform="s|main.js|$path|" main.js
  expect 1 --first-install v1.0.0 bad.tgz
  grep -Eq 'absolute path|escapes' log
done
ln -s /tmp src/migrations/link
ln src/main.js src/migrations/hard
for name in link hard; do
  tar -C src -czf bad.tgz main.js "migrations/$name"
  expect 1 --first-install v1.0.0 bad.tgz
  grep -q 'links or special' log
done
rm src/migrations/{link,hard}
chmod 644 "$envfile"
expect 1 --first-install v1.0.0 bundle.tar.gz
chmod 600 "$envfile"
exec 8>>keel/.deploy.lock
flock -n 8
expect 1 --first-install v1.0.0 bundle.tar.gz
flock -u 8
expect 0 --first-install --dry-run v1.0.0 bundle.tar.gz
[ ! -e migrated ] && [ ! -L keel/current ] || exit 1
pack v9.0.0
expect 1 --first-install v9.0.0 bundle.tar.gz
[ ! -L keel/current ] && [ -f "$service/down" ] || exit 1
pack v1.0.0
expect 0 --first-install v1.0.0 bundle.tar.gz
expect 1 --first-install v1.0.0 bundle.tar.gz
expect 1 v1.0.0 bundle.tar.gz
mkdir -p "$HOME/.config/keel"
mv "$envfile" "$HOME/.config/keel/keel.env"
sh "$root/services/keel-runtime/run"
[ "$(cat started)" = v1.0.0 ]
pack v2.0.0
for fault in busy race stop-fail lost; do
  touch "$fault"
  expect 1 v2.0.0 bundle.tar.gz
  rm "$fault"
  [ ! -e draining ] && grep -qx run state || exit 1
done
expect 0 v2.0.0 bundle.tar.gz
for name in v7.0.0 v8.0.0 v9.0.0; do
  pack "$name"
  expect 1 "$name" bundle.tar.gz
  [ "$(readlink keel/current)" = releases/v2.0.0 ]
  [ "$(readlink keel/previous)" = releases/v1.0.0 ]
  [ ! -e draining ] && grep -qx run state || exit 1
done
before="$(cat migrated)"
expect 0 --rollback --dry-run
expect 0 --rollback
[ "$(cat migrated)" = "$before" ]
[ "$(readlink keel/current)" = releases/v1.0.0 ]
touch conflict
expect 2 --rollback
[ -e draining ] && [ "$(readlink keel/current)" = releases/v2.0.0 ] || exit 1
expect 1 --rollback
echo "$count deploy checks passed"
