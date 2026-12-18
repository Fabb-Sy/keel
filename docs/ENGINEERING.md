# Engineering Standards

> Status: **v0.2**. Significant decisions are recorded as ADRs in `docs/adr/`.

This document is the contract for how code in this repo is structured and written. If code disagrees with this document, either fix the code or update this document in the same PR.

## 1. Guiding principles

1. **Production over demo.** Every agent must be observable, retryable, idempotent and testable before it is called "done".
2. **Boring core, swappable edges.** Business logic does not import vendors. LLM providers, WhatsApp gateways, vector stores and queues are adapters behind interfaces.
3. **Types at every boundary.** Untrusted input (webhooks, LLM output, env vars, tool args) is parsed with Zod. Inside the core, data is already typed.
4. **Small and explicit.** Plain functions and factory functions over classes and DI containers. No magic.
5. **Docs are part of the product.** Every agent ships with a runbook readable by non-technical staff.

## 2. Repository layout (monorepo)

```
keel/
├── apps/
│   └── runtime/               # the only deployable: one entrypoint, roles chosen by KEEL_ROLES
│       └── src/
│           ├── roles/api/     # Hono: webhooks, web chat, admin API, health checks
│           ├── roles/worker/  # DBOS workflows, queues, schedules
│           ├── roles/mcp/     # MCP server: company brain + scoped tools
│           └── main.ts        # composition root: wires adapters to use-cases per role
├── packages/                  # internal libraries, never deployed alone
│   ├── core/                  # domain types, ports (interfaces), use-cases. No I/O.
│   ├── agents/                # one folder per agent: prompt, tools, policy, workflow
│   ├── llm/                   # model routing, fallbacks, budgets, cost ledger (Vercel AI SDK)
│   ├── db/                    # Drizzle schema, migrations, repositories
│   ├── knowledge/             # company brain: ingestion, chunking, hybrid search
│   ├── channels/              # channel adapters: web chat, Telegram, WhatsApp Cloud API
│   ├── integrations/          # other adapters: legacy forwarder, future SIS/CRM connectors
│   ├── observability/         # logger, OpenTelemetry tracing, metrics, heartbeats
│   ├── config/                # typed env loading (Zod)
│   └── testing/               # fixtures, fakes, test helpers
├── evals/                     # promptfoo suites + synthetic datasets per agent
├── examples/
│   └── demo-academy/          # fictional business: KB markdown, seed data, agent config
├── infra/
│   ├── docker/                # Dockerfile (multi-stage, multi-arch)
│   ├── compose/               # local-docker and vps-docker profiles
│   └── termux/                # edge-termux profile: runit services, boot script, deploy
├── docs/
│   ├── adr/                   # Architecture Decision Records (NNNN-title.md)
│   ├── runbooks/              # per-agent ops guide for non-technical staff
│   └── ENGINEERING.md
├── scripts/                   # dev/ops scripts (seed, backup, restore, deploy)
└── .github/workflows/         # CI: lint, typecheck, test, eval, image + release bundle
```

### Deployment profiles

The same build runs everywhere; only configuration changes.

| Profile | Where | How |
|---|---|---|
| `local-docker` | Developer laptop | Docker Compose: runtime + Postgres 18 with pgvector (+ optional tracing UI, local models) |
| `edge-termux` | Android phone (Termux) | Native Node 24 + PostgreSQL 18 under runit, all roles in one process |
| `vps-docker` | Small VPS | Docker Compose: same image, roles split into separate containers, reverse proxy |

### Dependency rules (enforced by lint)

```
apps/runtime  ──►  packages/agents  ──►  packages/core  ◄──  packages/{llm,db,channels,integrations,knowledge}
```

- `core` depends on nothing internal (only Zod and tiny utils).
- Adapters (`llm`, `db`, `channels`, `integrations`, `knowledge`) implement ports defined in `core`.
- `apps/*` are the **composition root**: the only place where adapters are wired to use-cases.
- No package imports from `apps/*`. No circular dependencies.

### Agent folder anatomy

```
packages/agents/src/retention/
├── index.ts          # public API: export const retentionAgent = defineAgent({...})
├── prompt.ts         # versioned system prompt(s), no business logic
├── tools.ts          # tool definitions (Zod input/output schemas + handler)
├── policy.ts         # guardrails: allowed actions, escalation rules, limits
├── workflow.ts       # durable steps (fetch → decide → act → log)
├── schema.ts         # structured output schemas
└── retention.test.ts # unit tests with a fake LLM
evals/retention/       # golden dataset + eval config, run in CI
docs/runbooks/retention.md
```

## 3. Code patterns

### 3.1 Ports and adapters

```ts
// packages/core/src/ports/channel.ts
export interface ChannelPort {
  send(input: { to: RecipientRef; text: string; correlationKey: string; signal: AbortSignal }): Promise<SendOutcome>;
}

// packages/channels/src/whatsapp/cloud-api.ts
export function createWhatsAppCloudAdapter(deps: { token: string; phoneNumberId: string; http: HttpClient }): ChannelPort { ... }
```

`SendOutcome` is a discriminated union with exactly four cases: `sent`, `rejected`, `pre_send_failure` and `ambiguous` (see 3.4).

### 3.2 Errors: `Result` for expected failures, `throw` for bugs

- Expected **business** outcomes (user not found, LLM refused, policy blocked) return `Result<T, E>` with a typed, discriminated error. A returned error is permanent by definition: the workflow decides what to do (handoff, cancel), and it is never retried.
- **One retry layer.** Only DBOS step retries handle transient failures. SDK and HTTP client retries are disabled, so retries never stack. A transient failure is thrown as `RetryableError`. Which failures count as transient depends on the call:
  - **Idempotent calls** (LLM, reads, embeddings): timeouts, 429, 5xx and connection resets are retryable. These steps may set `timeoutMS`, because a late overlapping attempt costs quota, not a duplicate side effect.
  - **Side-effecting sends:** only **known pre-send failures** are retryable. These are connection refused, DNS failure (`ENOTFOUND`, `EAI_AGAIN`), a TLS handshake failure, a connect timeout before the socket connected (`UND_ERR_CONNECT_TIMEOUT`), HTTP 429, and documented provider throughput error codes. They are retryable only after the outbox claim has been released in the same attempt (3.4), and the error carries `claimReleased: true`.
  - **Everything else on a send is ambiguous:** a response timeout or reset after the request was written, any 5xx, or an unparseable response. The row becomes `unknown`, and the step returns without throwing.
- A send step's `shouldRetry` returns true only for `RetryableError` with `claimReleased: true`. It rejects `DBOSStepTimeoutError` and everything else. Send steps set no `timeoutMS` (a DBOS step timeout does not stop the attempt). They put connect and response timeouts on the HTTP call through an `AbortSignal` instead.
- Programmer errors and impossible states `throw` a plain `Error`. These are not retried; the workflow fails into the dead-letter state with an alert.

### 3.3 Validation at the edges

- Env: `packages/config` parses `process.env` once at boot; the process refuses to start on invalid config.
- Webhooks: check limits → verify signature → parse with Zod → derive `event_key` → dedupe on `(channel, account_id, event_key)` → enqueue in the same transaction. Message IDs are unique only per chat, so workflow IDs are `<channel>:<chat_id>:<message_id>` (a Telegram button press uses `cb-<callback_query_id>` as its message part). Respond `200` fast; never call an LLM inside the request handler.
- Public endpoints (web chat) enforce session tokens, rate limits and their own LLM budget slice in middleware before any handler runs.
- LLM output: always structured (JSON schema / tool calls) and Zod-parsed. One repair retry, then fail to human handoff.

### 3.4 Idempotency and durability

- Every side effect (send message, write CRM, booking) has a **business key** derived from the triggering event, and goes through the **outbox claim** protocol in one DBOS step. Each attempt runs four parts:
  1. **Claim** with a fresh `attempt_id`: `UPDATE … SET state='sending', attempt_id=$a, claimed_at=now() WHERE key=$k AND state='pending'`, committed before any network I/O. If zero rows are updated, return without sending.
  2. **Recheck** the dispatch guards. On failure, persist `cancelled` with a reason.
  3. **Call** the provider with the key as its correlation field.
  4. **Classify** the outcome:
     - `sent`: success.
     - `failed`: a definite rejection.
     - **Known pre-send failure:** release the claim (`UPDATE … SET state='pending', attempt_id=NULL, claimed_at=NULL WHERE key=$k AND attempt_id=$a AND state='sending'`), commit, then throw `RetryableError` with `claimReleased: true`. If the release fails, throw a non-retryable error instead, and the row stays `sending` for the reconciler.
     - **Anything ambiguous:** `unknown`.
- A reconciler moves stale `sending` rows to `unknown`. **`unknown` is never resent automatically:** it is matched against provider evidence or goes to staff (always for Telegram, which has no idempotency key or delivery callbacks). When retries run out after pre-send failures, the row becomes `failed` (`pre_send_retries_exhausted`), not `unknown`, because nothing was sent.
- Every send path needs single-call tests for these cases: a lost response; a kill after the provider accepts; a programmer error; connection refused followed by success (exactly one call reaches the provider, final state `sent`); a release that fails; and a step timeout.
- **Dispatch guards** (consent, takeover, service window, eligibility, kill switch, budget) run immediately before every external send.
- Agent logic runs as DBOS Transact workflow steps; each step is retry-safe. Webhook intake enqueues the workflow in the same database transaction as the inbox insert, passing `app_version` explicitly. The DBOS `applicationVersion` comes from `KEEL_RELEASE` through `DBOS.setConfig`.
- **Long waits (approvals, "wait 3 days") are data, not sleeping workflows:** write an `app.pending_actions` row with a deadline, end the workflow, and resume through a new workflow with a deterministic ID.
- Scheduled jobs (cron) are defined in code next to the agent, not in a UI. Each handler checks the persisted drain flag (`app.runtime_flags`) in its first step and does nothing while a deploy is draining.

### 3.5 LLM calls

- Only through `packages/llm`. Never import a provider SDK from an agent directly.
- Every call records: agent, prompt version, requested model, served model, tokens, cost, latency, trace id.
- **Model IDs are configuration, never hard-coded.** Variables: `LLM_DEFAULT_MODEL` (default `gemini-3.5-flash-lite`), `LLM_ROUTER_MODEL`, `LLM_FALLBACK_PROVIDER`, `LLM_FALLBACK_MODEL`, `LLM_EMBEDDING_MODEL`, `LLM_EMBEDDING_DIMENSIONS` and `LLM_LOCAL_MODEL`. Model IDs appear only in `packages/config` and `.env.example`. Use exact IDs, never `-latest` aliases.
- Providers may silently reroute retired models. If the served model differs from the requested one, `--self-check` fails, and at runtime the mismatch raises an alert and marks the route unqualified.
- Routing is `cheap → strong` with fallbacks, and every route is qualified on evals before it is enabled.
- Prompts live in code, versioned, reviewed in PRs, and covered by evals.

### 3.6 Logging and tracing

- Structured JSON logs (pino). Never log secrets, message bodies or phone numbers (use keyed pseudonyms).
- One trace per agent run; spans for each step, tool call and LLM call. AI SDK telemetry runs with `recordInputs: false` and `recordOutputs: false`; span attributes are allowlisted. Production exports are sampled (all errors, handoffs and `unknown` sends; a fraction of successful turns).

## 4. Naming and style

| Thing | Convention | Example |
|---|---|---|
| Files | kebab-case | `cloud-api.ts` |
| Types / interfaces | PascalCase, no `I` prefix | `ChannelPort` |
| Functions / vars | camelCase | `verifyAndParse` |
| Factories | `createX` | `createWhatsAppCloudAdapter` |
| Constants | SCREAMING_SNAKE | `MAX_RETRIES` |
| DB tables / columns | snake_case, plural tables | `agent_runs.started_at` |
| Env vars | SCREAMING_SNAKE, prefixed by area | `LLM_DEFAULT_MODEL` |

- TypeScript `strict`, `noUncheckedIndexedAccess`, ESM only, Node 24 LTS.
- No `any`. Use `unknown` and narrow it with Zod.
- Named exports only; each package exposes a single `src/index.ts`.

## 5. Tooling

| Concern | Tool |
|---|---|
| Package manager / monorepo | pnpm workspaces + Turborepo |
| Lint + format | Biome |
| Tests | Vitest (unit, integration with Testcontainers for Postgres) |
| Agent / LLM layer | Vercel AI SDK (via `packages/llm` only) |
| Durable workflows | DBOS Transact |
| Evals | promptfoo (synthetic or approved fixtures only) |
| ORM / migrations | Drizzle ORM + drizzle-kit |
| HTTP | Hono |
| Validation | Zod |
| Git hooks | Lefthook (lint staged files, commitlint) |
| Dependency updates | Renovate |
| Phone release bundle | Single-file ESM build plus migrations, published as a GitHub Release asset with a checksum and an artifact attestation. **No native addons** (`.node`, `node-gyp`, prebuild install scripts): CI fails if any reach the runtime bundle, because Termux runs Node on Android's Bionic libc (`process.platform === 'android'`). |
| Android runtime check | `node keel.mjs --self-check` (config, database, vector backend, migrations, providers, model reroute), run in CI inside `termux/termux-docker` on an arm64 runner (best effort) and on the phone before every deploy (hard gate) |

## 6. Git workflow

- Trunk-based: short-lived branches off `main`, merged with squash via PR.
- Branch names: `feat/<scope>-<desc>`, `fix/...`, `chore/...`, `docs/...`.
- Commits: Conventional Commits (`feat(agents): add retention agent scoring step`).
- `main` is always deployable. CI must pass: lint, typecheck, test, evals (for touched agents), docker build.
- Significant decisions get an ADR in `docs/adr/`.

## 7. Definition of Done (per agent)

- [ ] Typed tools and structured outputs, Zod-validated
- [ ] Runs as durable workflow with retries, timeouts and idempotent side effects
- [ ] Traced end to end, with cost per run visible
- [ ] Eval suite with a golden dataset; baseline score recorded
- [ ] Guardrails + human handoff path
- [ ] Runbook in `docs/runbooks/` written for non-technical staff
- [ ] Alerting on failure rate / latency / cost thresholds
