#!/bin/sh
# Smoke-test an unpacked Keel release directory against a disposable database.
#
# Usage:
#   DATABASE_URL=postgres://... scripts/release/smoke.sh <release-dir> [expected-arch]
#
# Runs, from inside <release-dir> (no node_modules, exactly as the phone does):
#   1. node main.js --self-check   must pass; pending migrations are reported as a warning
#   2. node main.js migrate        must succeed
#   3. node main.js --self-check   must pass with migrations "ok" and no failed check
# With [expected-arch] (for example arm64), the platform check must report that arch.
# Never point this at a database you care about: step 2 applies migrations.
set -eu

log() { printf '[keel-smoke] %s\n' "$*" >&2; }
die() {
  log "ERROR: $*"
  exit 1
}

[ "$#" -ge 1 ] && [ "$#" -le 2 ] || die "usage: smoke.sh <release-dir> [expected-arch]"
DIR="$1"
EXPECT_ARCH="${2:-}"
[ -f "$DIR/main.js" ] && [ -f "$DIR/migrations/meta/_journal.json" ] || die "incomplete release"
[ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL is not set"
command -v node >/dev/null 2>&1 || die "node is required"

unset KEEL_MIGRATIONS_DIR NODE_PATH
CDPATH='' cd -- "$DIR" || die "cannot enter release directory"

# Do not forward raw diagnostics, JSON parse errors, or report fields to CI logs.
run_self_check() {
  report=$(node main.js --self-check 2>/dev/null) || die "self-check $1 migrate exited with $?"
  printf '%s\n' "$report" |
  node -e '
    const [phase, arch] = process.argv.slice(1);
    const report = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const assert = require("node:assert/strict");
    assert.equal(report.ok, true);
    if (process.env.KEEL_RELEASE) assert.equal(report.release, process.env.KEEL_RELEASE);
    assert(Array.isArray(report.checks));
    const checks = new Map();
    for (const c of report.checks) {
      assert(typeof c.name === "string" && c.name && !checks.has(c.name));
      const pending = phase === "before" &&
        ["migrations", "runtime_flags", "vector_backend"].includes(c.name);
      assert(c.status === "ok" || (pending && c.status === "warn") ||
        (c.name === "providers" && c.status === "skipped"));
      checks.set(c.name, c);
    }
    for (const name of ["config", "platform", "database", "migrations", "vector_backend",
      "runtime_flags", "dbos", "providers"]) assert(checks.has(name));
    if (arch) assert.equal(checks.get("platform").detail.arch, arch);
    assert.equal(checks.get("vector_backend").detail.backend, process.env.KB_VECTOR_BACKEND || "pgvector");
    const migrations = checks.get("migrations").detail;
    assert(Number.isInteger(migrations.known) && migrations.known > 0);
    assert.equal(migrations.ahead, 0);
    if (phase === "after") {
      assert.equal(migrations.pending, 0);
      assert.equal(migrations.applied, migrations.known);
    }
  ' -- "$1" "$EXPECT_ARCH" 2>/dev/null || die "invalid or unsuccessful self-check $1 migrate"
}

log "Self-check before migrate"
run_self_check before
log "Migrate"
node main.js migrate >/dev/null 2>&1 || die "migrate failed"
log "Self-check after migrate"
run_self_check after
log "Smoke passed"
