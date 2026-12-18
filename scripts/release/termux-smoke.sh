#!/bin/sh
# Only for a disposable Termux container. No host database, mounts or API credentials.
set -eu
node -e 'if (process.platform !== "android" || process.arch !== "arm64") process.exit(1)'
export PGDATA="$HOME/smoke-pg"
export DATABASE_URL=postgres://keel@127.0.0.1:5432/postgres KB_VECTOR_BACKEND=memory
initdb -D "$PGDATA" -U keel --auth=trust
pg_ctl -D "$PGDATA" -o "-h 127.0.0.1" -w start
cleanup() {
  if [ -n "${pid:-}" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  pg_ctl -D "$PGDATA" -m fast -w stop
}
trap cleanup 0
trap 'exit 130' HUP INT TERM
sh smoke.sh release arm64

# Exercise synthetic chat intake and its database transaction without calling a provider.
WEBCHAT_SESSION_SECRET=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')
export WEBCHAT_SESSION_SECRET KEEL_ROLES=worker,api HOST=127.0.0.1 PORT=3000
node release/main.js >/dev/null 2>&1 &
pid=$!
node --input-type=module -e '
  import assert from "node:assert/strict";
  import { setTimeout as delay } from "node:timers/promises";
  const origin = "http://127.0.0.1:3000";
  const signal = AbortSignal.timeout(60000);
  while (!signal.aborted) {
    const health = await fetch(origin + "/healthz", { signal }).catch(() => null);
    if (health?.ok) break;
    await delay(500);
  }
  const session = await fetch(origin + "/chat/session", {
    signal, method: "POST", headers: { origin }
  });
  assert.equal(session.status, 200);
  const { token } = await session.json();
  await delay(2100); // Web chat rejects messages in the first two seconds of a session.
  const response = await fetch(origin + "/chat/messages", {
    signal, method: "POST",
    headers: { origin, "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ messageId: crypto.randomUUID(), text: "Demo Academy", website: "" })
  });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).status, "accepted");
'
