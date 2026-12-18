# Keel

A production runtime for business AI agents. Keel keeps agents steady under real-world conditions: duplicate webhooks, crashes, provider outages, opt-outs and runaway costs.

> Status: **early development**.

## What it aims to do

- Run customer-facing agents (WhatsApp support, sales follow-up, retention) 24/7 as durable workflows
- Make every external side effect idempotent and safe to retry
- Measure accuracy with eval suites in CI, and trace cost and latency per run
- Give agents a shared, permission-aware knowledge base over MCP
- Run on hardware you already own (a laptop, or an Android phone over Tailscale) before paying for a server

## Docs

- [`docs/ENGINEERING.md`](docs/ENGINEERING.md): folder structure, code patterns, conventions
- [`docs/adr/`](docs/adr/): architecture decision records

## License

[MIT](LICENSE)

## Documentation

Architecture decision records:

- [ADR 0002: TypeScript monorepo with pnpm and Turborepo](docs/adr/0002-typescript-monorepo-pnpm-turborepo.md)
- [ADR 0003: DBOS Transact on Postgres for durable workflows](docs/adr/0003-dbos-transact-durable-workflows.md)
- [ADR 0004: Vercel AI SDK behind an LLM port, model IDs from env, fallback and budgets](docs/adr/0004-llm-port-ai-sdk-config-models.md)
- [ADR 0005: Transactional inbox and enqueue in one transaction](docs/adr/0005-transactional-inbox-and-enqueue.md)
- [ADR 0006: Outbox claim and the `unknown` state](docs/adr/0006-outbox-claim-and-unknown-state.md)
- [ADR 0007: Long waits stored as data instead of sleeping workflows](docs/adr/0007-long-waits-as-data.md)
- [ADR 0008: Embeddings as canonical `real[]` with an optional pgvector HNSW expression index](docs/adr/0008-embeddings-real-array-optional-hnsw.md)
- [ADR 0009: One deployable with roles and deployment profiles](docs/adr/0009-one-deployable-roles-and-profiles.md)
- [ADR 0010: Drain, migrate, atomic switch and rollback for releases](docs/adr/0010-drain-migrate-switch-rollback.md)
- [ADR 0011: Privacy defaults](docs/adr/0011-privacy-defaults.md)

Operations runbooks ([index](docs/runbooks/README.md)):

- [Local Docker stack](docs/runbooks/local-docker.md)
- [Android phone (edge-termux)](docs/runbooks/edge-termux.md)
- [Drain and deploy](docs/runbooks/drain-and-deploy.md)
- [Stuck or unknown sends](docs/runbooks/stuck-or-unknown-sends.md)
- [Opt-out and human takeover](docs/runbooks/opt-out-and-human-takeover.md)
- [LLM budget exhausted](docs/runbooks/budget-exhausted.md)
- [Backup and restore](docs/runbooks/backup-and-restore.md)
- [Incident checklist](docs/runbooks/incident-checklist.md)
