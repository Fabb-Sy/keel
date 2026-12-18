#!/bin/sh
# Package the built Keel runtime bundle as a reproducible release archive.
#
# Usage:
#   scripts/release/pack.sh [options] <version>
#
# Options:
#   --out <dir>             Output directory (default: dist/release at the repository root).
#   --commit <sha>          Commit recorded in RELEASE (default: GITHUB_SHA, then git HEAD).
#   --allow-test-version    Also accept vX.Y.Z-<suffix> versions, for local dry runs only.
#   -h, --help              Show this help.
#
# Run `pnpm build` first. The script never builds; it packs apps/runtime/dist as it is.
#
# Output (in --out):
#   keel-<version>.tar.gz          the release archive (layout: scripts/release/README.md)
#   keel-<version>.tar.gz.sha256   checksum of the archive alone (read by infra/termux/deploy.sh)
#   SHA256SUMS                     checksum list for `sha256sum -c SHA256SUMS`
#
# Reproducible: entries are sorted, owner and group are 0, modes are normalized and every mtime
# is SOURCE_DATE_EPOCH (default: the commit time of HEAD). Requires GNU tar (set TAR=gtar on
# macOS), gzip, sha256sum or shasum, and node (to write the archive's package.json).
set -eu
export LC_ALL=C
unset TAR_OPTIONS GZIP

log() { printf '[keel-pack] %s\n' "$*" >&2; }
die() {
  log "ERROR: $*"
  exit 1
}
usage() { sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; }

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)
DIST="$ROOT/apps/runtime/dist"
SOURCE_MIGRATIONS="$ROOT/packages/db/drizzle"
TAR="${TAR:-tar}"

OUT="$ROOT/dist/release"
COMMIT="${GITHUB_SHA:-}"
ALLOW_TEST=0
VERSION=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out)
      [ "$#" -ge 2 ] || die "--out needs a value"
      OUT="$2"
      shift 2
      ;;
    --commit)
      [ "$#" -ge 2 ] || die "--commit needs a value"
      COMMIT="$2"
      shift 2
      ;;
    --allow-test-version)
      [ "${GITHUB_ACTIONS:-}" != true ] || die "test versions are local only"
      ALLOW_TEST=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *)
      [ -z "$VERSION" ] || die "only one version may be given"
      VERSION="$1"
      shift
      ;;
  esac
done

# ------------------------------------------------------------------ validation

[ -n "$VERSION" ] || die "missing <version> (see --help)"
[ "${#VERSION}" -le 64 ] || die "version exceeds the deploy limit of 64 characters"
# Reject anything outside a small character set first: this also rules out embedded newlines,
# which would otherwise let a line-based grep match only part of the value.
case "$VERSION" in
  *[!0-9A-Za-z.-]*) die "version contains unsupported characters" ;;
esac
if printf '%s\n' "$VERSION" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'; then
  :
elif [ "$ALLOW_TEST" -eq 1 ] \
  && printf '%s\n' "$VERSION" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z][0-9A-Za-z.-]{0,40}$'; then
  log "WARNING: test version $VERSION; never publish this archive"
else
  die "version must match ^v[0-9]+\\.[0-9]+\\.[0-9]+\$ (got: $VERSION)"
fi

if [ -z "$COMMIT" ]; then
  COMMIT=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null) || die "no --commit given and git HEAD is unavailable"
fi
case "$COMMIT" in *[!0-9a-f]*) die "commit must be a full 40-character hex SHA" ;; esac
[ "${#COMMIT}" -eq 40 ] || die "commit must be a full 40-character hex SHA"

if [ -z "${SOURCE_DATE_EPOCH:-}" ]; then
  SOURCE_DATE_EPOCH=$(git -C "$ROOT" log -1 --format=%ct "$COMMIT" 2>/dev/null) \
    || die "SOURCE_DATE_EPOCH is unset and the commit time of $COMMIT is unavailable"
fi
case "$SOURCE_DATE_EPOCH" in
  '' | *[!0-9]*) die "SOURCE_DATE_EPOCH must be a non-negative integer" ;;
esac
export SOURCE_DATE_EPOCH

"$TAR" --version 2>/dev/null | grep -q 'GNU tar' || die "GNU tar is required (set TAR=gtar)"
command -v gzip >/dev/null 2>&1 || die "gzip is required"
command -v node >/dev/null 2>&1 || die "node is required"
if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$@"; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$@"; }
else
  die "sha256sum or shasum is required"
fi

# ------------------------------------------------------------------ bundle checks

[ -s "$DIST/main.js" ] && [ -s "$DIST/main.js.map" ] || die "missing bundle or map: run pnpm build first"
[ -f "$DIST/migrations/meta/_journal.json" ] || die "the bundle has no migrations journal"

# The phone runs plain JavaScript only (RND 3.11 gate 1) and the deploy script accepts only
# regular files and directories.
unsafe=$(find "$DIST" "$SOURCE_MIGRATIONS" \( ! -type f ! -type d \
  -o -name '*.node' -o -name binding.gyp -o -name '*[!0-9A-Za-z._@+-]*' \) -print)
[ -z "$unsafe" ] || die "invalid filename, native addon, link or special file in release inputs"

# A stale build would ship old migrations: every source migration must be bundled unchanged.
diff -qr "$SOURCE_MIGRATIONS" "$DIST/migrations" >/dev/null \
  || die "bundled migrations differ from packages/db/drizzle: rebuild"

# ------------------------------------------------------------------ staging

NAME="keel-$VERSION.tar.gz"
mkdir -p -- "$OUT"
OUT=$(CDPATH='' cd -- "$OUT" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf -- "$WORK"' 0
trap 'exit 130' HUP INT TERM
umask 022
STAGE="$WORK/stage"
mkdir -- "$STAGE"

cp -R -- "$DIST/main.js" "$DIST/main.js.map" "$DIST/migrations" "$STAGE/"

# package.json: metadata, and "type": "module" so Node loads main.js as ESM in the release dir.
# shellcheck disable=SC2016 # JavaScript template literal, not a shell expansion.
node --input-type=module -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const [root, out, version] = process.argv.slice(1);
  const src = JSON.parse(readFileSync(root, "utf8"));
  const pkg = {
    name: src.name,
    version: version.slice(1),
    private: true,
    description: src.description,
    license: src.license,
    type: "module",
    main: "main.js",
    engines: src.engines,
  };
  writeFileSync(out, `${JSON.stringify(pkg, null, 2)}\n`);
' "$ROOT/package.json" "$STAGE/package.json" "$VERSION"

printf 'version=%s\ncommit=%s\nsource_date_epoch=%s\n' \
  "$VERSION" "$COMMIT" "$SOURCE_DATE_EPOCH" >"$STAGE/RELEASE"

# Entry names must satisfy the deploy script's archive inspection.
LIST="$WORK/entries"
(
  cd "$STAGE"
  find . -type d -exec chmod 0755 {} +
  find . -type f -exec chmod 0644 {} +
  find . -mindepth 1 -print >"$WORK/paths"
  sed 's|^\./||' "$WORK/paths" >"$WORK/relative"
  sort "$WORK/relative"
) >"$LIST"
[ "$(wc -l <"$LIST")" -le 20000 ] || die "too many archive entries for deploy"

# ------------------------------------------------------------------ archive

# Keep tar and gzip separate. POSIX sh only reports the last command in a pipeline.
(
  cd "$STAGE"
  "$TAR" --create --file="$WORK/archive.tar" --format=ustar --no-recursion --verbatim-files-from \
    --files-from="$LIST" \
    --owner=0 --group=0 --numeric-owner \
    --mtime="@$SOURCE_DATE_EPOCH"
)
[ "$(wc -c <"$WORK/archive.tar")" -le 536870912 ] || die "archive exceeds 512 MiB before compression"
gzip -n -9 -c "$WORK/archive.tar" >"$WORK/$NAME"
[ "$(wc -c <"$WORK/$NAME")" -le 268435456 ] || die "archive exceeds 256 MiB after compression"

(
  cd "$WORK"
  sha256 "$NAME" >"$NAME.sha256"
  cp -- "$NAME.sha256" SHA256SUMS
  sha256 -c SHA256SUMS >/dev/null
)
mv -- "$WORK/$NAME" "$WORK/$NAME.sha256" "$WORK/SHA256SUMS" "$OUT/"

log "Packed $OUT/$NAME ($(wc -l <"$LIST" | tr -d ' ') entries, SOURCE_DATE_EPOCH=$SOURCE_DATE_EPOCH)"
cat -- "$OUT/SHA256SUMS"
