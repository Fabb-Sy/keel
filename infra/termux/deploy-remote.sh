# shellcheck shell=bash
# Streamed to bash -s by deploy.sh. Only validated non-secret assignments precede this file.
set -euo pipefail
umask 077
export LC_ALL=C
export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
export PATH="$PREFIX/bin:$PATH"
export SVDIR="$PREFIX/var/service" LOGDIR="$PREFIX/var/log"
unset TAR_OPTIONS PGSERVICE PGHOSTADDR PGPASSFILE

KEEL_HOME="$HOME/keel"
RELEASES="$KEEL_HOME/releases"
CURRENT="$KEEL_HOME/current"
PREVIOUS="$KEEL_HOME/previous"
INCOMING="$KEEL_HOME/.incoming"
SERVICE="$SVDIR/keel-runtime"
DRAIN_TIMEOUT_S=120
HEALTH_TIMEOUT_S=60
RELEASE_RE='^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$'

TMP=""
STAGE=""
INCOMING_FILE=""
OLD=""
OLD_PREVIOUS=""
TARGET=""
CREATED_RELEASE=0
DRAINED=0
SWITCHING=0
STOPPING=0
IN_PROTOCOL=0

log() { printf '[keel-deploy@phone] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

# Only Node parses dotenv. Never source secrets as shell code or pass a URL to psql.
load_env() {
  ENV_FILE="$KEEL_HOME/.env"
  if [ ! -e "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ]; then
    ENV_FILE="$HOME/.config/keel/keel.env"
  fi
  [ -f "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ] && [ "$(stat -c '%a:%h' "$ENV_FILE")" = 600:1 ] \
    || die "expected a private regular env file (mode 600)"
  export KEEL_PROFILE=edge-termux KEEL_ROLES=api,worker,mcp HOST=127.0.0.1
  unset DATABASE_URL ADMIN_TOKEN ADMIN_PORT PORT
  local settings
  settings="$(node -e '
    const env = require("node:util").parseEnv(require("node:fs").readFileSync(process.argv[1],"utf8"));
    const token = env.ADMIN_TOKEN?.trim();
    const db = /^postgresql:\/\/keel:([0-9a-f]{64})@127\.0\.0\.1:5432\/keel$/.exec(env.DATABASE_URL);
    const ports = [env.PORT ?? "8787", env.ADMIN_PORT ?? "3001"];
    if (!db || !token || !/^[!-~]{32,}$/.test(token) || ports[0] === ports[1] ||
        ports.some(p => !/^[1-9]\d{0,4}$/.test(p) || +p > 65535)) process.exit(1);
    console.log(...ports, db[1], token);
  ' "$ENV_FILE" 2>/dev/null)" || die "check setup DATABASE_URL, ADMIN_TOKEN (32+ characters) and ports"
  read -r PORT ADMIN_PORT DB_PASSWORD ADMIN_TOKEN <<<"$settings"
  export PORT ADMIN_PORT
}

db_query() {
  PGPASSWORD="$DB_PASSWORD" PGCONNECT_TIMEOUT=5 PGOPTIONS='-c statement_timeout=5000' \
    timeout -k 1 "$2" psql -X -w -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 \
      -U keel -d keel -c "$1" 2>/dev/null
}

active_workflows() {
  local limit="${1:-12}" present
  if [ -z "$OLD" ]; then
    present="$(db_query "select to_regclass('dbos.workflow_status') is not null" "$limit")" || return 1
    if [ "$present" = f ]; then echo 0; return 0; fi
    [ "$present" = t ] || return 1
  fi
  db_query "select count(*) from dbos.workflow_status where status in ('PENDING','ENQUEUED','DELAYED')" "$limit"
}

wait_drained() {
  local deadline=$((SECONDS + DRAIN_TIMEOUT_S)) n remaining
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    (( remaining > 0 )) || break
    n="$(active_workflows "$remaining")" || return 1
    [[ "$n" =~ ^[0-9]+$ ]] || return 1
    if [ "$n" = 0 ] && (( SECONDS < deadline )); then return 0; fi
    sleep 1
  done
  log "Workflow drain timed out after ${DRAIN_TIMEOUT_S}s"
  return 1
}

# Check the HTTP code and the actual JSON fields. curl never reads ~/.curlrc,
# follows redirects or uses a proxy for bearer-authenticated loopback calls.
http_json() {
  local kind="$1" expected="$2" method="$3" path="$4" seconds="$5" status
  local args=(-q --noproxy '*' -s --max-time "$seconds" --max-filesize 1048576
    -o "$TMP/body" -w '%{http_code}' -X "$method")
  if [ "$kind" = drain ]; then
    status="$(printf 'Authorization: Bearer %s\n' "$ADMIN_TOKEN" |
      curl "${args[@]}" -H @- "http://127.0.0.1:$ADMIN_PORT$path")" || return 1
  else
    status="$(curl "${args[@]}" "http://127.0.0.1:$PORT$path")" || return 1
  fi
  [ "$status" = 200 ] || return 1
  node -e '
    const [kind, expected, file] = process.argv.slice(1);
    const b = JSON.parse(require("node:fs").readFileSync(file,"utf8"));
    const ok = kind === "drain" ? b.draining === (expected === "true")
      : kind === "ready" ? b.status === "ready"
      : b.status === "ok" && b.db === "ok" && b.release === expected;
    process.exit(ok ? 0 : 1);
  ' "$kind" "$expected" "$TMP/body" 2>/dev/null
}

drain_off() {
  local attempt
  for attempt in 1 2 3 4 5; do
    if http_json drain false POST /admin/undrain 90; then
      DRAINED=0
      log "Relay finished and drain flag cleared"
      return 0
    fi
    log "Undrain attempt $attempt failed"
    if [ "$attempt" != 5 ]; then sleep 3; fi
  done
  log "Check drain status and retry POST /admin/undrain on this release"
  return 1
}

service_is() {
  local status
  status="$(sv status "$SERVICE" 2>/dev/null)" || return 1
  [[ "$status" = "$1:"* ]]
}

svc_stop() {
  log "Stopping keel-runtime"
  sv -w 30 stop "$SERVICE" >/dev/null && service_is down
}

wait_healthy() {
  local name="$1" deadline="$2" remaining
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    (( remaining > 0 )) || break
    if service_is run && http_json health "$name" GET /healthz "$((remaining < 3 ? remaining : 3))" \
      && (( SECONDS < deadline )) && http_json ready ready GET /readyz 1 \
      && (( SECONDS < deadline )); then
      log "Release $name is healthy and ready"
      return 0
    fi
    sleep 1
  done
  return 1
}

link_release() {
  local link="$1" target name
  if [ ! -L "$link" ]; then
    [ ! -e "$link" ] || die "unexpected non-link at $link"
    return 0
  fi
  target="$(readlink -- "$link")" || die "unreadable release link"
  name="${target##*/}"
  [[ "$name" =~ $RELEASE_RE ]] && [ ! -L "$RELEASES/$name" ] \
    && [ -d "$RELEASES/$name" ] && [ "$(realpath -e "$link")" = "$RELEASES/$name" ] \
    || die "invalid release link at $link"
  printf '%s\n' "$name"
}

set_link() {
  local link="$1" name="$2" tmp="$TMP/${1##*/}"
  if [ -z "$name" ]; then
    rm -f -- "$link"
  else
    rm -f -- "$tmp" && ln -s -- "releases/$name" "$tmp" && mv -Tf -- "$tmp" "$link"
  fi
}

run_with_release() (
  export KEEL_RELEASE="$TARGET" KEEL_MIGRATIONS_DIR="$1/migrations"
  cd -- "$1" || exit 1
  timeout -k 5 "$2" node --max-old-space-size=512 --env-file="$ENV_FILE" main.js "$3"
)

self_check() {
  local dir="$1" rc=0 file
  for file in RELEASE main.js main.js.map package.json migrations/meta/_journal.json; do
    [ -f "$dir/$file" ] && [ ! -L "$dir/$file" ] || die "missing or unsafe $file"
  done
  # Parse metadata as data. Reject extra version lines as well as tag mismatches.
  awk -v v="$TARGET" '/^version=/ { n++; if ($0 != "version=" v) exit 1 } END { if (n != 1) exit 1 }' \
    "$dir/RELEASE" || die "RELEASE version mismatch"
  log "Checking $TARGET before drain"
  run_with_release "$dir" 120 --self-check >"$TMP/check" 2>&1 || rc=$?
  case "$rc" in
    0) ;;
    64) die "release does not implement --self-check" ;;
    78) die "invalid runtime configuration (exit 78)" ;;
    *) die "self-check failed with exit $rc" ;;
  esac
  node -e '
    const report = JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));
    const vector = report.checks.find(c => c.name === "vector_backend");
    if (report.ok !== true || report.release !== process.argv[2] ||
        vector?.status !== "ok" || (vector.detail.backend === "pgvector" && vector.detail.version !== "0.8.7") ||
        !report.checks.some(c => c.name === "platform" && c.detail.platform === "android"))
      process.exit(1);
  ' "$TMP/check" "$TARGET" 2>/dev/null || die "check self-check report, release, Android platform and vector backend"
}
MAX_ARCHIVE_ENTRIES=20000
stage_release() {
  local names listing count bad name
  [[ "$KD_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "invalid checksum"
  if [ ! -f "$INCOMING_FILE" ] || [ -L "$INCOMING_FILE" ]; then
    die "uploaded tarball not found"
  fi

  if [ -e "$RELEASES/$KD_RELEASE" ] || [ -L "$RELEASES/$KD_RELEASE" ]; then
    die "release $KD_RELEASE already exists on the phone; releases are never overwritten (use a new name or --rollback)"
  fi

  printf '%s  %s\n' "$KD_SHA256" "$INCOMING_FILE" | sha256sum -c --status - \
    || die "SHA-256 mismatch after transfer"
  log "Checksum verified"

  names="$TMP/names"
  listing="$TMP/listing"
  tar --quoting-style=escape -tzf "$INCOMING_FILE" >"$names" 2>/dev/null || die "not a gzip tar archive"
  tar --quoting-style=escape -tvzf "$INCOMING_FILE" >"$listing" 2>/dev/null || die "not a gzip tar archive"
  count="$(wc -l <"$names")"
  [ "$count" -gt 0 ] || die "archive is empty"
  [ "$count" -le "$MAX_ARCHIVE_ENTRIES" ] || die "archive has more than $MAX_ARCHIVE_ENTRIES entries"
  [ "$count" -eq "$(wc -l <"$listing")" ] || die "archive listing is inconsistent"

  awk '{ bytes += $3; if (bytes > 536870912) exit 1 }' "$listing" || die "archive expands beyond 512 MiB"
  # Only regular files and directories: no symlinks, hard links or device nodes.
  bad="$(cut -c1 "$listing" | grep -cv '^[-d]$' || true)"
  [ "$bad" -eq 0 ] || die "archive contains links or special files ($bad entries)"
  while IFS= read -r name; do
    case "$name" in
      /*) die "archive entry has an absolute path: $name" ;;
    esac
    [[ "$name" =~ ^[0-9A-Za-z._/@+-]+$ ]] || die "archive entry has unsupported characters: $name"
    case "$name" in
      main.js|main.js.map|package.json|RELEASE|migrations/*) ;;
      *) die "unexpected archive entry" ;;
    esac
    [[ "/$name/" != */../* ]] || die "archive entry escapes the release directory: $name"
  done <"$names"
  log "Archive inspected: $count entries, regular files and directories only"

  STAGE="$(mktemp -d "$RELEASES/.staging-$KD_RELEASE.XXXXXX")"
  tar --keep-old-files -xzf "$INCOMING_FILE" -C "$STAGE" --no-same-owner --no-same-permissions
  rm -f -- "$INCOMING_FILE"
  INCOMING_FILE=""
  bad="$(find "$STAGE" -mindepth 1 ! -type f ! -type d -print -quit)"
  [ -z "$bad" ] || die "unpacked release contains links or special files"
}

# Recover only in the parent EXIT trap. ERR traps inherited by command
# substitutions could otherwise restore links twice or on a stale state snapshot.
recover() {
  log "Deployment failed, recovering"
  if [ "$SWITCHING" = 1 ]; then
    svc_stop && set_link "$CURRENT" "$OLD" && set_link "$PREVIOUS" "$OLD_PREVIOUS" || return 1
  fi
  if [ -n "$OLD" ]; then
    if [ "$STOPPING" = 1 ]; then sv up "$SERVICE" >/dev/null || return 1; fi
    if [ "$DRAINED" = 1 ]; then
      wait_healthy "$OLD" "$((SECONDS + HEALTH_TIMEOUT_S))" && drain_off || return 1
    fi
  elif [ "$SWITCHING" = 1 ]; then
    touch "$SERVICE/down" || return 1
  fi
  if [ "$CREATED_RELEASE" = 1 ]; then
    [ "$(link_release "$CURRENT")" = "$OLD" ] && [ "$TARGET" != "$OLD" ] || return 1
    rm -rf -- "${RELEASES:?}/$TARGET" || return 1
  fi
}

cleanup() {
  local rc=$?
  trap - EXIT
  trap '' INT TERM HUP
  set +e
  if [ "$IN_PROTOCOL" = 1 ]; then
    rc=1
    if ! recover; then
      log "CRITICAL: recovery incomplete, check links, sv status and GET /admin/drain before retrying"
      rc=2
    fi
  fi
  [ -z "$STAGE" ] || rm -rf -- "$STAGE"
  [ -z "$INCOMING_FILE" ] || rm -f -- "$INCOMING_FILE"
  [ -z "$TMP" ] || rm -rf -- "$TMP"
  exit "$rc"
}

switch_protocol() {
  local n deadline
  IN_PROTOCOL=1
  if [ "$KD_MODE" = deploy ]; then
    mv -Tn -- "$STAGE" "$RELEASES/$TARGET"
    [ ! -d "$STAGE" ] || die "release appeared during deployment"
    CREATED_RELEASE=1
    STAGE=""
  fi
  if [ -n "$OLD" ]; then
    # A failed response can follow a successful write. Recover even in that case.
    DRAINED=1
    http_json drain true POST /admin/drain 90 || die "could not confirm drain"
    wait_drained || die "could not finish drain"
    STOPPING=1
    svc_stop || die "could not confirm service stop"
  fi
  service_is down || die "service must be down before migrations"
  n="$(active_workflows)" || die "workflow re-check failed"
  [ "$n" = 0 ] || die "active workflows found while stopped"
  if [ "$KD_MODE" = deploy ]; then
    log "Applying forward migrations once"
    run_with_release "$RELEASES/$TARGET" 300 migrate >"$TMP/migrate" 2>&1 || die "migration failed"
  fi
  SWITCHING=1
  if [ -n "$OLD" ]; then set_link "$PREVIOUS" "$OLD"; fi
  set_link "$CURRENT" "$TARGET"
  deadline=$((SECONDS + HEALTH_TIMEOUT_S))
  sv up "$SERVICE" >/dev/null
  wait_healthy "$TARGET" "$deadline" || die "health gate failed for $TARGET"
  if [ "$DRAINED" = 1 ]; then
    http_json drain true GET /admin/drain 5 || die "new release did not confirm drain"
  else
    http_json drain false GET /admin/drain 5 || die "first install admin check failed"
  fi
  rm -f -- "$SERVICE/down"
  # Once relay begins it can enqueue work pinned to TARGET. Do not automatically
  # switch back across that boundary, even on a lost response or a 409.
  IN_PROTOCOL=0
  if [ "$DRAINED" = 1 ]; then drain_off || exit 2; fi
  log "Release $TARGET is live (previous: ${OLD:-none})"
}

main() {
  exec </dev/null
  trap cleanup EXIT
  trap 'exit 1' INT TERM HUP
  [[ "$KD_FIRST_INSTALL" =~ ^[01]$ && "$KD_DRY_RUN" =~ ^[01]$ ]] || die "invalid flags"
  [ -d "$RELEASES" ] && [ ! -L "$KEEL_HOME" ] && [ ! -L "$RELEASES" ] \
    && [ ! -L "$INCOMING" ] && [ ! -L "$KEEL_HOME/.deploy.lock" ] || die "unsafe or missing Keel home"
  case "$KD_MODE" in
    deploy)
      [[ "$KD_RELEASE" =~ $RELEASE_RE ]] || die "invalid release name"
      [[ "$KD_UPLOAD" =~ ^keel\.[0-9A-Za-z]{12}\.tar\.gz$ ]] || die "invalid upload name"
      INCOMING_FILE="$INCOMING/$KD_UPLOAD"
      ;;
    rollback)
      [ "$KD_FIRST_INSTALL" = 0 ] && [ -z "$KD_RELEASE$KD_UPLOAD$KD_SHA256" ] || die "invalid rollback"
      ;;
    *) die "invalid mode" ;;
  esac
  local cmd
  for cmd in flock sv curl node psql sha256sum tar timeout stat find mktemp; do
    command -v "$cmd" >/dev/null 2>&1 || die "missing command: $cmd"
  done
  # Keep the inode. The kernel drops the advisory lock even on SIGKILL.
  exec 9>>"$KEEL_HOME/.deploy.lock"
  flock -n 9 || die "another deployment or setup is in progress"
  TMP="$(mktemp -d "$KEEL_HOME/.deploy-tmp.XXXXXX")"
  if [ "$KD_DRY_RUN" = 0 ] && [ -d "$INCOMING" ]; then
    find "$INCOMING" -maxdepth 1 -type f -name 'keel.????????????.tar.gz' -mmin +1440 -delete
  fi
  load_env
  [ -d "$SERVICE" ] && [ ! -L "$SERVICE" ] && [ ! -L "$SERVICE/down" ] || die "unsafe or missing service"
  OLD="$(link_release "$CURRENT")"
  OLD_PREVIOUS="$(link_release "$PREVIOUS")"
  if [ "$KD_FIRST_INSTALL" = 1 ]; then
    if [ -n "$OLD$OLD_PREVIOUS" ] || [ ! -f "$SERVICE/down" ] || ! service_is down; then
      die "--first-install requires a disabled service without current or previous links"
    fi
  else
    if [ -z "$OLD" ] || ! service_is run; then
      die "no serving release (use --first-install only on an empty phone)"
    fi
  fi
  if [ "$KD_MODE" = deploy ]; then
    TARGET="$KD_RELEASE"
    stage_release
    self_check "$STAGE"
  else
    [ -n "$OLD_PREVIOUS" ] && [ "$OLD_PREVIOUS" != "$OLD" ] || die "no distinct previous release"
    TARGET="$OLD_PREVIOUS"
    self_check "$RELEASES/$TARGET"
  fi
  if [ -n "$OLD" ]; then
    wait_healthy "$OLD" "$((SECONDS + HEALTH_TIMEOUT_S))" || die "current release unhealthy"
    http_json drain false GET /admin/drain 5 || die "admin API unavailable or already drained"
  fi
  if [ "$KD_DRY_RUN" = 1 ]; then log "Dry run passed"; return 0; fi
  switch_protocol
}

main
