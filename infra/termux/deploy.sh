#!/usr/bin/env bash
# Deploy a Keel release from the laptop to the edge-termux phone (RND 3.11 and 6.5).
#
# Usage:
#   deploy.sh [options] <release> <tarball-path-or-https-url>
#   deploy.sh [options] --rollback
#
# Options:
#   --host <ssh-host>   SSH host alias of the phone (default: keel-phone, or $KEEL_DEPLOY_HOST)
#   --sha256 <hex>      Expected SHA-256 of the tarball. Required for URLs unless
#                       <url>.sha256 is published next to it.
#   --first-install     No release is serving yet: skip the drain (refused if a
#                       `current` release exists on the phone).
#   --rollback          Switch back to the previous release with the same protocol.
#   --dry-run           Pre-checks only (checksum, archive, self-check); change nothing.
#   -h, --help          Show this help.
#
# Examples:
#   ./infra/termux/deploy.sh v0.1.0 ./dist/release/keel-v0.1.0.tar.gz
#   ./infra/termux/deploy.sh v0.1.0 https://github.com/Fabb-Sy/keel/releases/download/v0.1.0/keel-v0.1.0.tar.gz
#   ./infra/termux/deploy.sh --rollback
#
# Remote arguments are never interpolated into a remote shell command: the phone-side
# protocol (deploy-remote.sh) is streamed to `bash -s` on stdin, preceded by shell-quoted
# assignments of values that were already validated against strict patterns.
set -euo pipefail
export LC_ALL=C
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REMOTE_SCRIPT="$SCRIPT_DIR/deploy-remote.sh"
MAX_TARBALL_BYTES=$((256 * 1024 * 1024))

RELEASE_RE='^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$'
HOST_RE='^[0-9A-Za-z_][0-9A-Za-z._@-]{0,127}$'
SHA_RE='^[0-9a-f]{64}$'

usage() {
  sed -n '2,21p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

log() { printf '[keel-deploy] %s\n' "$*" >&2; }
die() {
  log "ERROR: $*"
  exit 1
}

SSH_HOST="${KEEL_DEPLOY_HOST:-keel-phone}"
EXPECTED_SHA=""
FIRST_INSTALL=0
ROLLBACK=0
DRY_RUN=0
POSITIONAL=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host)
      [ "$#" -ge 2 ] || die "--host needs a value"
      SSH_HOST="$2"
      shift 2
      ;;
    --sha256)
      [ "$#" -ge 2 ] || die "--sha256 needs a value"
      [[ "$2" =~ ^[0-9A-Fa-f]{64}$ ]] || die "--sha256 must be 64 hex characters"
      EXPECTED_SHA="$(printf '%s' "$2" | tr 'A-F' 'a-f')"
      shift 2
      ;;
    --first-install) FIRST_INSTALL=1; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h | --help) usage; exit 0 ;;
    --) shift; POSITIONAL+=("$@"); break ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done

[[ "$SSH_HOST" =~ $HOST_RE ]] || die "invalid ssh host: must match $HOST_RE"
[ -z "$EXPECTED_SHA" ] || [[ "$EXPECTED_SHA" =~ $SHA_RE ]] || die "--sha256 must be 64 hex characters"
[ -f "$REMOTE_SCRIPT" ] || die "missing $REMOTE_SCRIPT"

RELEASE=""
SOURCE=""
if [ "$ROLLBACK" -eq 1 ]; then
  [ "${#POSITIONAL[@]}" -eq 0 ] || die "--rollback takes no release or tarball"
  [ "$FIRST_INSTALL" -eq 0 ] || die "--rollback and --first-install are mutually exclusive"
  [ -z "$EXPECTED_SHA" ] || die "--sha256 does not apply to --rollback"
  MODE="rollback"
else
  [ "${#POSITIONAL[@]}" -eq 2 ] || die "expected <release> <tarball-path-or-https-url> (see --help)"
  RELEASE="${POSITIONAL[0]}"
  SOURCE="${POSITIONAL[1]}"
  [[ "$RELEASE" =~ $RELEASE_RE ]] || die "invalid release name: must match $RELEASE_RE"
  MODE="deploy"
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk '{print $1}'
  else
    shasum -a 256 -- "$1" | awk '{print $1}'
  fi
}

WORK_DIR="$(mktemp -d)"
cleanup() { rm -rf -- "$WORK_DIR"; }
trap cleanup EXIT

TARBALL=""
TARBALL_SHA=""
UPLOAD_NAME=""

if [ "$MODE" = "deploy" ]; then
  case "$SOURCE" in
    https://*)
      TARBALL="$WORK_DIR/release.tar.gz"
      [[ "$SOURCE" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/[A-Za-z0-9._/+-]+$ ]] \
        || die "use a public HTTPS asset URL without credentials, query or fragment"
      CURL_OPTS=(-q --globoff --connect-timeout 15 --max-time 300 --proto '=https' --proto-redir '=https' --tlsv1.2 -fSL --retry 2 --max-filesize "$MAX_TARBALL_BYTES")
      log "Downloading $SOURCE"
      curl "${CURL_OPTS[@]}" -o "$TARBALL" -- "$SOURCE"
      if [ -z "$EXPECTED_SHA" ]; then
        log "No --sha256 given; fetching ${SOURCE}.sha256"
        curl "${CURL_OPTS[@]}" --max-filesize 4096 -o "$WORK_DIR/release.sha256" -- "${SOURCE}.sha256" \
          || die "no checksum available: pass --sha256 <hex>"
        EXPECTED_SHA="$(awk 'NR==1{print tolower($1)}' "$WORK_DIR/release.sha256")"
        [[ "$EXPECTED_SHA" =~ $SHA_RE ]] || die "published checksum file is malformed"
        log "WARNING: a checksum from the same origin proves integrity only; provenance relies on the attestation"
      fi
      ;;
    *://*)
      die "only https:// URLs are accepted"
      ;;
    *)
      [ -f "$SOURCE" ] || die "local tarball not found: $SOURCE"
      TARBALL="$WORK_DIR/release.tar.gz"
      cp -- "$SOURCE" "$TARBALL"
      if [ -z "$EXPECTED_SHA" ] && [ -f "$SOURCE.sha256" ]; then
        EXPECTED_SHA="$(awk 'NR==1{print tolower($1);exit}' <"$SOURCE.sha256")"
        [[ "$EXPECTED_SHA" =~ $SHA_RE ]] || die "local checksum file is malformed"
      fi
      ;;
  esac

  size="$(wc -c <"$TARBALL" | tr -d ' ')"
  [ "$size" -le "$MAX_TARBALL_BYTES" ] || die "tarball is larger than $MAX_TARBALL_BYTES bytes"

  TARBALL_SHA="$(sha256_of "$TARBALL")"
  if [ -n "$EXPECTED_SHA" ] && [ "$TARBALL_SHA" != "$EXPECTED_SHA" ]; then
    die "SHA-256 mismatch: expected $EXPECTED_SHA, got $TARBALL_SHA"
  fi
  log "SHA-256 $TARBALL_SHA"
  if command -v gh >/dev/null 2>&1; then
    log "Verifying release workflow attestation"
    gh attestation verify "$TARBALL" --repo Fabb-Sy/keel \
      --signer-workflow Fabb-Sy/keel/.github/workflows/release.yml >/dev/null \
      || die "release workflow attestation failed"
  else
    log "WARNING: gh is not installed; attestation NOT verified"
  fi
fi

SSH=(ssh -T -o BatchMode=yes -o ConnectTimeout=15 -- "$SSH_HOST")

if [ "$MODE" = "deploy" ]; then
  # A fixed command creates the file exclusively. Stream bytes over SSH so even
  # a local filename containing ':' can never become an scp remote spec.
  log "Uploading to $SSH_HOST"
  # shellcheck disable=SC2016 # Expanded by the phone shell.
  UPLOAD_NAME="$("${SSH[@]}" '
    set -eu
    umask 077
    cd "$HOME"
    test -d keel/releases && test ! -L keel && test ! -L keel/.incoming || exit 1
    mkdir -p keel/.incoming
    upload=$(mktemp keel/.incoming/keel.XXXXXXXXXXXX.tar.gz)
    cat >"$upload" || { rm -f -- "$upload"; exit 1; }
    printf "%s\n" "${upload##*/}"
  ' <"$TARBALL")"
  [[ "$UPLOAD_NAME" =~ ^keel\.[0-9A-Za-z]{12}\.tar\.gz$ ]] || die "invalid upload receipt"
fi

log "Running $MODE protocol on $SSH_HOST${RELEASE:+ for release $RELEASE}"
{
  printf 'KD_MODE=%q\n' "$MODE"
  printf 'KD_RELEASE=%q\n' "$RELEASE"
  printf 'KD_SHA256=%q\n' "$TARBALL_SHA"
  printf 'KD_UPLOAD=%q\n' "$UPLOAD_NAME"
  printf 'KD_FIRST_INSTALL=%q\n' "$FIRST_INSTALL"
  printf 'KD_DRY_RUN=%q\n' "$DRY_RUN"
  cat -- "$REMOTE_SCRIPT"
} | "${SSH[@]}" 'bash -s'
