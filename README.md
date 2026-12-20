# Keel

[![CI](https://github.com/Fabb-Sy/keel/actions/workflows/ci.yml/badge.svg)](https://github.com/Fabb-Sy/keel/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Fabb-Sy/keel)](https://github.com/Fabb-Sy/keel/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A production runtime for business AI agents.** Keel keeps customer-facing agents steady when the real world misbehaves: duplicate webhooks, crashes in the middle of a reply, model outages, opt-outs, prompt injection and runaway costs.

It is demonstrated on **Demo Academy**, a fictional online course provider. Its support agent answers questions from a knowledge base with citations, refuses what it cannot ground, and hands the conversation to staff when it should. The whole stack runs 24/7 on an Android phone with a zero-rupiah budget.

<p align="center">
  <img src="docs/assets/webchat-desktop.png" alt="Web chat answering the cheapest course and the reschedule policy from the knowledge base" width="62%" />
  &nbsp;
  <img src="docs/assets/webchat-mobile.png" alt="Web chat on a phone in dark mode: an English question answered in English, and a refund request handed off to staff" width="28%" />
</p>

<p align="center"><sub>The live deployment on the phone, answering with a real model. Left: answers grounded in the price list and the reschedule policy. Right: dark mode on a phone, an English question, and a refund request handed off to staff.</sub></p>

## Why

Making an LLM answer a question takes an afternoon. Keeping an agent trustworthy for a real business takes much longer:

- A webhook arrives twice. The customer must still get one reply, not two.
- The process dies halfway through a turn. The turn must resume, not vanish.
- The model provider returns 503. The agent must retry, fall back or hand off, never make something up.
- A price in the answer must match the price in the source document.
- A user types "stop". Nothing may be sent to them again.

Keel is the runtime layer that handles these cases, so each agent only has to describe its prompt, tools and policy.

## Status

Version **0.1.2**. The support agent is live through the web chat on the phone deployment.

| Area | State |
|---|---|
| Web chat with streaming replies (SSE), support agent, knowledge base search | **Live**, tested against a real model |
| Durable intake, idempotent outbox, human handoff, opt-out, rate limits, cost ledger | **Live** |
| Tagged releases with attestation, drain/migrate/rollback deploy to the phone | **Live**, upgrade path v0.1.0 → v0.1.1 exercised |
| Telegram and WhatsApp Cloud API adapters | Built and tested, not yet connected to a live account |
| Sales follow-up and retention agents | Built and tested, not yet wired into the worker |
| Promptfoo eval suite (63 synthetic cases, 25 release blockers) | Written, scored runs not yet published |

## How it works

```mermaid
flowchart LR
  subgraph Channels
    W[Web chat]
    T[Telegram]
    WA[WhatsApp]
  end

  subgraph Runtime["Keel runtime (one process, roles chosen at start)"]
    API["api role<br/>Hono: webhooks, chat, SSE"]
    WK["worker role<br/>DBOS durable workflows"]
    MCP["mcp role<br/>company brain over MCP"]
  end

  subgraph Postgres["Postgres 18 + pgvector"]
    IN[(inbox)]
    OUT[(outbox)]
    KB[(knowledge base)]
    LED[(cost ledger)]
  end

  LLM["LLM port<br/>routing, retry, fallback, budgets"]

  W & T & WA --> API
  API -- "insert + enqueue<br/>in one transaction" --> IN
  IN --> WK
  WK -- "deterministic routes first" --> WK
  WK -- "hybrid search" --> KB
  WK --> LLM
  LLM --> LED
  WK -- "claim, send, confirm" --> OUT
  OUT --> API
  MCP --> KB
```

One chat turn, end to end:

1. **Intake.** The API validates the message, writes it to the inbox and enqueues the workflow in the same transaction. A duplicate delivery hits a unique key and is dropped ([ADR 0005](docs/adr/0005-transactional-inbox-and-enqueue.md)).
2. **Routing.** Deterministic rules run before any model call. Greetings, refund and dispute requests, requests for a human and prompt-injection patterns never reach the LLM.
3. **Retrieval.** Hybrid search: keyword and vector results are merged with reciprocal rank fusion, and search falls back to keywords alone if embedding fails. Drafts are never indexed, and staff-only SOPs are filtered out by audience in the query, not by asking the model.
4. **Answer.** The model returns structured output. Every claim must cite a retrieved chunk, and every price must appear in the cited text. Otherwise the turn becomes a `low_confidence` handoff instead of a guess.
5. **Send.** The reply goes through the outbox: claim, send, confirm. A crash after sending but before confirming marks the message `unknown` instead of sending it twice ([ADR 0006](docs/adr/0006-outbox-claim-and-unknown-state.md)).

## Design highlights

| Concern | What Keel does | Read more |
|---|---|---|
| Crashes and restarts | Every turn is a DBOS workflow on Postgres. Steps resume after a crash, and long waits are stored as data rather than sleeping workflows. | [ADR 0003](docs/adr/0003-dbos-transact-durable-workflows.md), [ADR 0007](docs/adr/0007-long-waits-as-data.md) |
| Model failures | Model IDs come from config. A transient error is retried once on the same route. Channels that allow it fall back to a second provider. A circuit breaker and a daily request budget sit in front of every call. | [ADR 0004](docs/adr/0004-llm-port-ai-sdk-config-models.md) |
| Hallucination | Citations are mandatory, prices are checked against the source, and unanswerable questions hand off to staff. | [`packages/agents`](packages/agents/src/support) |
| Prompt injection | Retrieved text is treated as untrusted data. Injection attempts route to a human before the model sees them. | [`evals/`](evals/README.md) |
| Privacy | Logs are redacted and pseudonymised. The runtime refuses to start if real data would reach a provider that may train on prompts. | [ADR 0011](docs/adr/0011-privacy-defaults.md) |
| Abuse and cost | Per-IP, per-session and global rate limits, keyed by an HMAC of the client IP. Every model call is recorded with tokens, latency and cost. | [Budget runbook](docs/runbooks/budget-exhausted.md) |
| Releases | A version tag builds a tarball with a checksum and a build attestation. The deploy script verifies both, drains the worker, migrates, switches atomically, health-checks and rolls back on failure. | [ADR 0010](docs/adr/0010-drain-migrate-switch-rollback.md) |

## Running on a phone

Keel's always-on deployment is an Android phone in Termux. There is no Docker and no paid server:

- Node 24 and PostgreSQL 18 run as `runit` services, started by Termux:Boot.
- A Tailscale Funnel gives the web chat a public HTTPS URL with working SSE.
- One process runs every role in about 120 MB of RSS.

The same build runs on a laptop with Docker, and later on a VPS. Only configuration changes ([ADR 0009](docs/adr/0009-one-deployable-roles-and-profiles.md)). Setup is in [`infra/termux/`](infra/termux/README.md) and the [edge-termux runbook](docs/runbooks/edge-termux.md).

## Quickstart (laptop)

Requirements: Docker with Compose v2, Node 24 and pnpm.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
```

In `.env`, set `WEBCHAT_SESSION_SECRET` (`openssl rand -hex 32`) and `OUTBOUND_ENABLED=true`. Add a free `GOOGLE_GENERATIVE_AI_API_KEY` for grounded answers. Without a key, the deterministic routes still work.

```sh
pnpm stack:up                                                    # Postgres + runtime, migrations run on start
pnpm exec tsx --env-file=.env scripts/seed/seed.ts               # synthetic Demo Academy data
pnpm exec tsx --env-file=.env scripts/seed/ingest.ts --fake-embedder   # drop the flag when a key is set
```

Open <http://localhost:3000/chat>. The full walkthrough, including tracing and local models, is in the [local-docker runbook](docs/runbooks/local-docker.md).

## Quality

- **Tests.** Vitest unit tests plus integration tests against a real Postgres through Testcontainers. They cover crash recovery, duplicate webhooks, outbox states, model retry and fallback, rate limits, and the deploy and Funnel shell scripts.
- **CI** runs on every push: Biome, strict TypeScript, tests, build, migrations and a self-check from the release bundle, and an arm64 smoke test of the release archive.
- **Evals.** A [promptfoo suite](evals/README.md) of 63 synthetic cases in Indonesian, English and code-switching, covering pricing, refusals, opt-out, staff-document leaks and direct and indirect prompt injection.

## Tech stack

TypeScript (strict) · Node 24 · pnpm + Turborepo · Hono · DBOS Transact · PostgreSQL 18 + pgvector · Drizzle · Vercel AI SDK · Zod · pino + OpenTelemetry · Vitest + Testcontainers · Biome · Docker · Termux + runit · Tailscale

## Repository layout

```
apps/runtime        the only deployable: api, worker and mcp roles
packages/           core, agents, llm, knowledge, channels, db, config, observability, ...
examples/           Demo Academy: knowledge base, seed data, agent config
evals/              promptfoo suites and fixtures
infra/              Dockerfile, compose, Termux services and deploy scripts
docs/               engineering standards, ADRs, runbooks
```

Conventions are in [`docs/ENGINEERING.md`](docs/ENGINEERING.md).

## Documentation

- **Architecture decisions:** [index of ADRs](docs/adr/). Start with [0003 durable workflows](docs/adr/0003-dbos-transact-durable-workflows.md), [0005 transactional inbox](docs/adr/0005-transactional-inbox-and-enqueue.md) and [0006 outbox](docs/adr/0006-outbox-claim-and-unknown-state.md).
- **Operations:** [runbooks](docs/runbooks/README.md) for local Docker, the phone, deploys, stuck sends, opt-out and human takeover, budget exhaustion, backup and restore, and incidents.

## Roadmap

- Publish scored eval runs against the live model.
- Connect Telegram as a second live channel.
- Wire sales follow-up and retention into the worker.
- Scheduled Postgres backups with a tested restore on the phone.

## License

[MIT](LICENSE)
