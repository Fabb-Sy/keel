# Runbook: local-docker (laptop)

This runbook sets up the development stack on a laptop: Postgres 18 with pgvector, plus the runtime image. You then add the schema, the synthetic Demo Academy data and the knowledge base, try the web chat, and run the self-check.

## Prerequisites

- Docker with Compose v2
- Node 24 (see `.nvmrc`) and pnpm (the version pinned in `packageManager` in `package.json`)
- Run every command from the repository root

```sh
pnpm install --frozen-lockfile
cp .env.example .env
```

Edit `.env`:

- Leave `PRIVACY_DATA_CLASS=synthetic`. The Demo Academy data is synthetic.
- Set `GOOGLE_GENERATIVE_AI_API_KEY` to use the default model. Without any provider key, the runtime starts without an LLM.
- Check that `LLM_DEFAULT_MODEL` is still a current, exact model ID on the provider's model page. Model IDs are configuration and must not be hard-coded.
- Generate any secret you need with `openssl rand -hex 32`. Never commit `.env`.

## 1. Start the stack

```sh
pnpm stack:up                       # postgres + runtime, waits until both are healthy
docker compose -f infra/compose/compose.yaml ps
```

Optional extras:

```sh
docker compose -f infra/compose/compose.yaml --profile tracing up -d   # Phoenix UI on 127.0.0.1:6006
docker compose -f infra/compose/compose.yaml --profile llm up -d       # Ollama on 127.0.0.1:11434
```

Details:

- Every port binds to `127.0.0.1`. Postgres is on host port `55432` (override with `POSTGRES_HOST_PORT`), and the runtime is on `3000` (override with `KEEL_HOST_PORT`).
- The runtime container runs `node dist/main.js migrate` before every start.

Check health from inside the container:

```sh
docker compose -f infra/compose/compose.yaml exec runtime \
  node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>r.text()).then(console.log)"
```

The expected output is `{"status":"ok","release":"dev","db":"ok",...}`.

> **Known issue (re-check):** `curl http://127.0.0.1:3000/healthz` from the host currently gets an empty reply. The API binds to `HOST`, which defaults to `127.0.0.1`, and neither the image nor `compose.yaml` sets `HOST=0.0.0.0` for the container, so the port mapping cannot reach it. Use the `exec` check above, or run the runtime on the host (section 5), until the compose file sets `HOST`.

Stop the stack with `pnpm stack:down`. It keeps the `keel-pgdata` volume. To start again from an empty database, add `-v`:

```sh
docker compose -f infra/compose/compose.yaml down -v
```

## 2. Apply migrations from the host

The container already migrates at start. To migrate from your checkout (for example after pulling new migrations), run:

```sh
pnpm db:migrate        # reads DATABASE_URL from .env (127.0.0.1:55432)
```

Migrations are expand-only. `0001_optional_pgvector_index.sql` adds the HNSW index only when the `vector` extension exists. It does exist in this image.

## 3. Seed the synthetic cohort

```sh
pnpm exec tsx --env-file-if-exists=.env scripts/seed/seed.ts
pnpm exec tsx --env-file-if-exists=.env scripts/seed/seed.ts --json      # machine-readable report
```

The seed is deterministic and idempotent: a second run reports 0 inserted and 0 updated rows. Options:

- `--reference-date YYYY-MM-DD` moves the calendar.
- `--prune` replaces a cohort.
- `--dir` reads another seed directory. The default is `examples/demo-academy/seed`.

See `scripts/seed/README.md` for the safety rules.

## 4. Ingest the knowledge base

```sh
# Offline smoke test: fake vectors, no network, no quota
pnpm exec tsx --env-file-if-exists=.env scripts/seed/ingest.ts --fake-embedder

# Real embeddings: uses LLM_EMBEDDING_MODEL / LLM_EMBEDDING_DIMENSIONS (768) and the provider key
pnpm exec tsx --env-file-if-exists=.env scripts/seed/ingest.ts
```

Ingest treats the directory as the complete source of truth. The default is `examples/demo-academy/kb`. Documents that were omitted, are drafts or have expired are removed from the index. Re-ingest without `--fake-embedder` before you rely on search results.

## 5. Web chat

The compose service does not pass `WEBCHAT_*` or `ADMIN_TOKEN` into the container, so the web chat is disabled there. Run the runtime on the host against the compose database instead:

1. Free port 3000:

   ```sh
   docker compose -f infra/compose/compose.yaml stop runtime
   ```

2. Add to `.env`:

   ```sh
   WEBCHAT_SESSION_SECRET=<openssl rand -hex 32>
   WEBCHAT_ALLOWED_ORIGIN=http://127.0.0.1:3000
   ADMIN_TOKEN=<openssl rand -hex 32>      # optional: enables the admin API on 127.0.0.1:3001
   OUTBOUND_ENABLED=true                   # replies pass the outbound guard only when this is on
   ```

3. Start the runtime:

   ```sh
   pnpm dev            # tsx watch, loads ../../.env, all roles in one process
   ```

4. Open `http://127.0.0.1:3000/chat` (also served at `/webchat`).

Each session gets a signed token. The limits are `WEBCHAT_MESSAGES_PER_MINUTE` (6), `WEBCHAT_TURNS_PER_SESSION` (20), `WEBCHAT_SESSIONS_PER_IP_PER_DAY` (5), `WEBCHAT_MAX_ACTIVE_SESSIONS` (20) and `WEBCHAT_GLOBAL_MESSAGES_PER_MINUTE` (5). A limit returns HTTP 429.

> Chat turns run the support agent. Without a provider key, deterministic routes (greetings, handoffs such as refunds, schedule questions) still work and questions that need the model get a fixed acknowledgement. Set `GOOGLE_GENERATIVE_AI_API_KEY` in `.env` for grounded answers. Wiring sales follow-up and retention into the worker is **planned**.

To replay synthetic load against the local web chat (loopback only), run:

```sh
pnpm exec tsx scripts/seed/traffic.ts --messages 20                    # dry run, prints the plan
pnpm exec tsx scripts/seed/traffic.ts --send --base-url http://127.0.0.1:3000 --rate 30 --minutes 5
```

## 6. Self-check

`--self-check` reads config, the database, migrations, the vector backend, the runtime flags and the DBOS schema. It prints one JSON report and exits 0 (ok) or 1 (a check failed). It never launches DBOS.

```sh
# Against the container's bundle
docker compose -f infra/compose/compose.yaml exec runtime node dist/main.js --self-check

# From source on the host
pnpm --filter @keel/runtime exec tsx --env-file-if-exists=../../.env src/main.ts --self-check
```

How to read the report:

- `migrations: warn` with `pending > 0` means you still need to run `pnpm db:migrate`.
- `vector_backend: fail` means `KB_VECTOR_BACKEND=pgvector`, but the extension is not available.
- `providers: skipped` is expected. The provider reachability and model reroute probe is **planned**.

## Troubleshooting

| Symptom | Fix |
|---|---|
| The runtime exits at boot with `config_invalid` | Read the `issues` in the log line and fix those keys in `.env`. The process exits with code 78. |
| The runtime exits with `training_policy` | A route goes to a provider that may train on prompts, and the privacy settings forbid it. See ADR 0011 and `docs/runbooks/budget-exhausted.md`. |
| Port 3000 or 55432 is in use | Set `KEEL_HOST_PORT` or `POSTGRES_HOST_PORT` for compose, and `PORT` for `pnpm dev`. |
| Search returns nothing useful | The knowledge base was ingested with `--fake-embedder`. Re-run ingest without it. |
