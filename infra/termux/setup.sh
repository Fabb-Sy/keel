#!/data/data/com.termux/files/usr/bin/sh
# Run inside Termux with sh ~/keel-setup/setup.sh. Use a dedicated PostgreSQL
# cluster. Setup checks existing authentication and never rewrites pg_hba.conf.
set -eu
umask 077
SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
export HOME="${HOME:-/data/data/com.termux/files/home}"
export PATH="$PREFIX/bin:$PATH" LC_ALL=C
export SVDIR="$PREFIX/var/service" LOGDIR="$PREFIX/var/log"
PGDATA="$PREFIX/var/lib/postgresql"
PGVECTOR_VERSION=v0.8.7
KEEL_HOME="$HOME/keel"
SERVICE="$SVDIR/keel-runtime"
RUN_SRC="$SCRIPT_DIR/services/keel-runtime"
BOOT_SRC="$SCRIPT_DIR/boot/start-keel.sh"
BOOT_DST="$HOME/.termux/boot/20-keel.sh"
ENV_FILE="$KEEL_HOME/.env"
TMP=""
staging=""
boot_tmp=""

log() { printf '[keel-setup] %s\n' "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }
cleanup() {
  [ -z "$staging" ] || rm -rf -- "$staging"
  [ -z "$boot_tmp" ] || rm -f -- "$boot_tmp"
  [ -z "$TMP" ] || rm -rf -- "$TMP"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Reject conflicts before any writes. Never follow a link into another project.
for req in "$SCRIPT_DIR/postgresql.keel.conf" "$BOOT_SRC" "$RUN_SRC/run" "$RUN_SRC/log/run"; do
  [ -f "$req" ] || die "missing $req"
done
for path in "$HOME/.termux" "$HOME/.termux/boot" "$BOOT_DST" "$KEEL_HOME" \
  "$KEEL_HOME/releases" "$KEEL_HOME/.deploy.lock" "$ENV_FILE" "$PGDATA" "$SVDIR" \
  "$SERVICE" "$SERVICE/log" "$SERVICE/run" "$SERVICE/log/run" "$SERVICE/down"; do
  [ ! -L "$path" ] || die "refusing symlink at $path"
done
if [ -e "$BOOT_DST" ]; then
  if [ ! -f "$BOOT_DST" ] || ! cmp -s "$BOOT_SRC" "$BOOT_DST"; then die "$BOOT_DST exists with different content"; fi
fi
if [ -e "$SERVICE" ]; then
  # Accept the service installed by this script or the preceding Keel bootstrap.
  if [ ! -f "$SERVICE/run" ] || ! grep -q 'KEEL_RELEASE' "$SERVICE/run"; then die "unrecognized service at $SERVICE"; fi
fi
if [ ! -e "$ENV_FILE" ] && [ -e "$HOME/.config/keel/keel.env" ]; then
  [ ! -L "$HOME/.config" ] && [ ! -L "$HOME/.config/keel" ] || die "unsafe config directory"
  ENV_FILE="$HOME/.config/keel/keel.env"
fi
if [ -e "$ENV_FILE" ] || [ -L "$ENV_FILE" ]; then
  [ -f "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ] && [ "$(stat -c %h "$ENV_FILE")" = 1 ] \
    || die "unsafe env file"
fi

missing=""
for pkg in postgresql clang make git termux-services nodejs-lts util-linux curl coreutils tar gzip; do
  if ! dpkg -s "$pkg" 2>/dev/null | grep -q '^Status: .* installed$'; then
    missing="$missing $pkg"
  fi
done
if [ -n "$missing" ]; then
  log "Installing missing packages:$missing"
  apt-get update -y
  # shellcheck disable=SC2086 # Fixed package names only.
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove -o Dpkg::Options::="--force-confold" $missing
fi
initdb --version >/dev/null || die "check PostgreSQL runtime libraries before continuing"
case "$(postgres --version)" in *" 18."*) ;; *) die "PostgreSQL 18 required" ;; esac
case "$(node -v)" in v24.*) ;; *) die "Node.js 24 required" ;; esac
mkdir -p "$KEEL_HOME/releases"
exec 9>>"$KEEL_HOME/.deploy.lock"
flock -n 9 || die "setup or deployment already running"
chmod 700 "$KEEL_HOME" "$KEEL_HOME/releases"
TMP="$(mktemp -d "$KEEL_HOME/.setup.XXXXXXXX")"

# Administration uses only the app-private Unix socket. Ignore inherited
# connection defaults, including credentials and remote service definitions.
unset PGSERVICE PGHOSTADDR PGUSER PGDATABASE PGPASSWORD PGOPTIONS PGHOST PGPORT
export PGPASSFILE=/dev/null PGCONNECT_TIMEOUT=5
psql_admin() {
  db="$1"
  shift
  psql -X -w -q -h "$PREFIX/tmp" -p 5432 -v ON_ERROR_STOP=1 -d "$db" "$@"
}

if [ ! -f "$PGDATA/PG_VERSION" ]; then
  log "Initializing dedicated cluster with SCRAM on TCP"
  mkdir -p "$PGDATA"
  initdb -D "$PGDATA" --encoding=UTF8 --locale=C.UTF-8 --auth-local=trust --auth-host=scram-sha-256
  cp "$SCRIPT_DIR/postgresql.keel.conf" "$PGDATA/postgresql.keel.conf"
  printf "\ninclude_if_exists = 'postgresql.keel.conf'\n" >>"$PGDATA/postgresql.conf"
else
  [ "$(cat "$PGDATA/PG_VERSION")" = 18 ] || die "unexpected cluster version"
  [ -f "$PGDATA/postgresql.keel.conf" ] || die "existing cluster is not managed by Keel"
  log "Keeping existing PostgreSQL configuration and authentication unchanged"
fi
if ! sv status "$SVDIR/postgres" >/dev/null 2>&1; then
  die "start termux-services before setup, then re-run"
fi
if ! sv status "$SVDIR/postgres" | grep -q '^run:'; then sv-enable postgres; fi
i=0
until pg_isready -q -h "$PREFIX/tmp" -p 5432 -d postgres; do
  i=$((i + 1))
  [ "$i" -lt 30 ] || die "PostgreSQL did not become ready"
  sleep 1
done
[ "$(psql_admin postgres -Atc 'show data_directory')" = "$PGDATA" ] || die "unexpected cluster"
[ "$(psql_admin postgres -Atc "select count(*) from pg_database where datname not in ('postgres','template0','template1','keel')")" = 0 ] \
  || die "shared PostgreSQL cluster, refusing to modify it"
[ "$(psql_admin postgres -Atc "select count(*) from pg_hba_file_rules where error is not null or
  (type like 'host%' and auth_method not in ('scram-sha-256','reject'))")" = 0 ] \
  || die "review existing TCP authentication, SCRAM required (pg_hba.conf unchanged)"
if ! apt-mark showhold | grep -qx postgresql; then apt-mark hold postgresql >/dev/null; fi

# Reuse the generated credentials without changing the role or password on
# subsequent runs. Abort on naming collisions instead of taking over a database.
role="$(psql_admin postgres -Atc "select case when rolcanlogin and not (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
  and rolpassword like 'SCRAM-SHA-256$%' then 'managed' else 'conflict' end from pg_authid where rolname='keel'")"
owner="$(psql_admin postgres -Atc "select pg_get_userbyid(datdba) from pg_database where datname='keel'")"
[ -z "$owner" ] || [ "$owner" = keel ] || die "database keel already has another owner"
[ -z "$role" ] || [ "$role" = managed ] || die "unexpected existing role privileges or password format"

# Atomic dotenv update. New secrets are generated in memory, never passed
# through argv, logged or interpolated into the shell.
if [ ! -f "$ENV_FILE" ] && [ -n "$role" ]; then die "existing role without credentials"; fi
if [ -f "$ENV_FILE" ]; then chmod 600 "$ENV_FILE"; fi
node -e '
  const fs = require("node:fs");
  const file = process.argv[1];
  const src = fs.existsSync(file) ? fs.readFileSync(file,"utf8") : "";
  const env = require("node:util").parseEnv(src);
  const random = () => require("node:crypto").randomBytes(32).toString("hex");
  let extra = "";
  if (!env.DATABASE_URL && !process.argv[2]) {
    extra += "DATABASE_URL=postgresql://keel:" + random() + "@127.0.0.1:5432/keel\n";
  } else if (!/^postgresql:\/\/keel:[0-9a-f]{64}@127\.0\.0\.1:5432\/keel$/.test(env.DATABASE_URL)) {
    process.exit(1);
  }
  if (!env.ADMIN_TOKEN) extra += "ADMIN_TOKEN=" + random() + "\n";
  else if (!/^[!-~]{32,}$/.test(env.ADMIN_TOKEN.trim())) process.exit(1);
  if (extra) {
    const tmp = file + ".tmp." + random();
    fs.writeFileSync(tmp, src + (src.endsWith("\n") || !src ? "" : "\n") + extra, {mode:0o600,flag:"wx"});
    try { fs.renameSync(tmp,file); } finally { fs.rmSync(tmp,{force:true}); }
  }
' "$ENV_FILE" "$role" 2>/dev/null || die "check dedicated DATABASE_URL and ADMIN_TOKEN in $ENV_FILE"
db_password="$(node -e '
  const env = require("node:util").parseEnv(require("node:fs").readFileSync(process.argv[1],"utf8"));
  process.stdout.write(new URL(env.DATABASE_URL).password);
' "$ENV_FILE" 2>/dev/null)"
case "$db_password" in ''|*[!0-9a-f]*) die "invalid database password" ;; esac
[ "${#db_password}" -eq 64 ] || die "invalid database password"
if [ -z "$role" ]; then
  # Use stdin for SQL and suppress diagnostics that could echo the statement.
  printf "SET password_encryption='scram-sha-256'; CREATE ROLE keel LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '%s';\n" \
    "$db_password" | psql_admin postgres >/dev/null 2>&1 || die "could not create role keel"
fi
if [ -z "$owner" ]; then psql_admin postgres -c 'CREATE DATABASE keel OWNER keel'; fi
keel_can_login() {
  PGPASSWORD="$1" psql -X -w -h 127.0.0.1 -p 5432 -U keel -d keel -Atc 'SELECT 1' >/dev/null 2>&1
}
keel_can_login "$db_password" || die "role keel cannot authenticate with the configured password"
if keel_can_login ""; then die "unexpected passwordless TCP login, review pg_hba.conf"; fi
unset db_password
log "Verified password authentication for keel"

# Clone only into our private scratch directory. Conditional subshells suppress
# errexit, so chain each build step explicitly.
build_vector() (
  git clone --depth 1 --branch "$PGVECTOR_VERSION" https://github.com/pgvector/pgvector.git "$TMP/vector" &&
    cd "$TMP/vector" &&
    { make PG_LDFLAGS="-lm" || { make clean && make PG_LDFLAGS="-lm" OPTFLAGS=""; }; } &&
    make install
)
if [ -f "$PREFIX/lib/postgresql/vector.so" ]; then
  [ -f "$PREFIX/share/postgresql/extension/vector--${PGVECTOR_VERSION#v}.sql" ] \
    || die "existing pgvector has another version"
  vector=1
elif build_vector; then
  vector=1
else
  vector=0
  log "WARNING: pgvector build unavailable, set KB_VECTOR_BACKEND=memory"
fi
if [ "$vector" = 1 ]; then
  psql_admin keel -c 'CREATE EXTENSION IF NOT EXISTS vector'
  [ "$(psql_admin keel -Atc "select extversion from pg_extension where extname='vector'")" = "${PGVECTOR_VERSION#v}" ] \
    || die "unexpected pgvector version"
  psql_admin keel -c "SELECT '[1,2,3]'::vector <=> '[1,2,2]'::vector" >/dev/null
fi

if [ ! -d "$SERVICE" ]; then
  staging="$(mktemp -d "$SVDIR/.keel-runtime.XXXXXXXX")"
  mkdir "$staging/log"
  touch "$staging/down"
  install -m 700 "$RUN_SRC/run" "$staging/run"
  install -m 700 "$RUN_SRC/log/run" "$staging/log/run"
  mv -Tn -- "$staging" "$SERVICE"
  [ ! -d "$staging" ] || die "service appeared during setup"
  staging=""
else
  mkdir -p "$SERVICE/log"
  for name in run log/run; do
    if ! cmp -s "$RUN_SRC/$name" "$SERVICE/$name" || [ ! -x "$SERVICE/$name" ]; then
      install -m 700 "$RUN_SRC/$name" "$TMP/run"
      mv -Tf -- "$TMP/run" "$SERVICE/$name"
    fi
  done
  if [ ! -L "$KEEL_HOME/current" ] && [ ! -e "$SERVICE/down" ]; then touch "$SERVICE/down"; fi
fi

mkdir -p "$HOME/.termux/boot"
if [ ! -e "$BOOT_DST" ]; then
  boot_tmp="$(mktemp "$HOME/.termux/boot/.20-keel.sh.XXXXXXXX")"
  cp "$BOOT_SRC" "$boot_tmp"
  chmod 700 "$boot_tmp"
  # Atomic no-clobber rename even if another script creates the destination now. Android's
  # SELinux policy denies hard links in app storage, so `ln` cannot be used here.
  mv -Tn -- "$boot_tmp" "$BOOT_DST"
  [ ! -e "$boot_tmp" ] || die "boot destination appeared during setup"
  boot_tmp=""
fi
if [ -L "$BOOT_DST" ] || ! cmp -s "$BOOT_SRC" "$BOOT_DST"; then die "boot script changed during setup"; fi
log "Bootstrap complete. Finish configuration in $ENV_FILE before deploying."
