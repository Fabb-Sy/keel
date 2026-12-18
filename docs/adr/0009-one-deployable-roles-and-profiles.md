# ADR 0009: One deployable with roles and deployment profiles

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

Keel has three kinds of work:

- an HTTP surface: webhooks, the web chat, the admin API and health checks
- durable workers: chat turns, sweeps, reconciliation and ingest
- an MCP server for the company brain

It has to run in three very different places:

- a laptop with Docker, for development, evals and restore drills
- an Android phone in Termux, about 2.7 GiB of free RAM, no Docker, the always-on demo
- later, a small VPS with Docker

Separate services per kind of work would multiply the Node processes, the Postgres pools and the release artifacts. On the phone each Node process costs about 100 MB or more of RSS, and the connection budget is 20.

## Options considered

1. **Separate services** (api, worker, mcp), each with its own image. Clean scaling, but three times the memory and pools, and three artifacts to version and deploy together.
2. **One process with everything always on.** The lightest option, but on a VPS we could not scale or restart the HTTP surface separately from the workers.
3. **A separate codebase or build per host.** Each host is tuned for itself, but the builds drift and are tested twice.
4. **One build, roles chosen at start, hosts described by configuration profiles** (chosen).

## Decision

- `apps/runtime` is the only deployable. `node dist/main.js` starts the roles listed in `KEEL_ROLES` (any of `api`, `worker`, `mcp`; the default is all three). The other entry points are `node dist/main.js migrate` and `node dist/main.js --self-check`.
- The same single-file bundle is used everywhere (ADR 0002). The hosts differ only in configuration, `KEEL_PROFILE`:

  | Profile | Host | Shape |
  |---|---|---|
  | `local-docker` | Laptop | `infra/compose/compose.yaml`: runtime image plus `pgvector/pgvector:0.8.7-pg18`. Optional `tracing` profile (Phoenix) and `llm` profile (Ollama). Everything binds to `127.0.0.1`. |
  | `edge-termux` | Phone | Native Node 24 and PostgreSQL 18 under runit (`infra/termux/`), all roles in one process with `--max-old-space-size=512`, API on `127.0.0.1`, public traffic through one tunnel |
  | `vps-docker` | Future VPS | Same image, roles split into containers behind a reverse proxy. **Planned**: no compose file yet. |

- `edge-termux` and `vps-docker` require `KEEL_RELEASE` and `LOG_PSEUDONYM_KEY` at boot.
- Connection budget on the phone (20 in total): DBOS system pool 6, application pool 8, maintenance 3, superuser reserved 3.
- The admin API always binds to `127.0.0.1` on `ADMIN_PORT`, and only when `ADMIN_TOKEN` is set.

## Consequences

- One artifact to build, sign and test, and moving to a VPS is a configuration change.
- On the phone, a crash in any role restarts all of them. runit restarts the process, and DBOS recovers the work.
- Memory figures for the phone are estimates until they are measured under load, so they are tracked as an operating metric with an alert.
- Role boundaries must hold in code. Roles share adapters through the composition root (`apps/runtime/src/runtime.ts`), never by importing each other's private modules.
