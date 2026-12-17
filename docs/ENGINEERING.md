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
├── apps/                      # deployable processes (each has a Dockerfile target)
│   ├── api/                   # HTTP: webhooks (WhatsApp), admin API, health checks
│   ├── worker/                # durable workflow worker: agent runs, schedules (cron)
│   └── mcp/                   # MCP server exposing the company brain + safe tools
├── packages/                  # internal libraries, never deployed alone
│   ├── core/                  # domain types, ports (interfaces), use-cases. No I/O.
│   ├── agents/                # one folder per agent: prompt, tools, policy, workflow
│   ├── llm/                   # model gateway client, routing, fallbacks, cost tracking
│   ├── db/                    # Drizzle schema, migrations, repositories
│   ├── knowledge/             # company brain: ingestion, chunking, hybrid search
│   ├── integrations/          # adapters: whatsapp, notion, google-drive, crm, ...
│   ├── observability/         # logger, tracing (OpenTelemetry/Langfuse), metrics
│   ├── config/                # typed env loading (Zod)
│   └── testing/               # fixtures, fakes, test helpers
├── evals/                     # eval suites + golden datasets per agent
├── infra/
│   ├── docker/                # Dockerfiles (multi-stage)
│   └── compose/               # docker-compose files (dev, prod) + service configs
├── docs/
│   ├── adr/                   # Architecture Decision Records (NNNN-title.md)
│   ├── runbooks/              # per-agent ops guide for non-technical staff
│   └── ENGINEERING.md
├── scripts/                   # one-off dev/ops scripts (seed, backfill)
└── .github/workflows/         # CI: lint, typecheck, test, eval, docker build
```

### Dependency rules (enforced by lint)

```
apps/*  ──►  packages/agents  ──►  packages/core  ◄──  packages/{llm,db,integrations,knowledge}
```

- `core` depends on nothing internal (only Zod and tiny utils).
- Adapters (`llm`, `db`, `integrations`, `knowledge`) implement ports defined in `core`.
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
// packages/core/src/ports/messaging.ts
export interface MessagingPort {
  sendText(input: { to: PhoneNumber; text: string; idempotencyKey: string }): Promise<Result<MessageId, MessagingError>>;
}

// packages/integrations/src/whatsapp/cloud-api.ts
export function createWhatsAppCloudAdapter(deps: { token: string; phoneNumberId: string; http: HttpClient }): MessagingPort { ... }
```

### 3.2 Errors: `Result` for expected failures, `throw` for bugs

- Expected **business** outcomes (user not found, LLM refused, policy blocked) return `Result<T, E>` with a typed, discriminated error. A returned error is permanent by definition: the workflow decides what to do (handoff, cancel), and it is never retried.
- **Transient infrastructure failures** (timeouts, 429, 5xx, connection reset) are thrown as `RetryableError`. Only DBOS step retries handle them; SDK and HTTP client retries are disabled so retries never stack.
- Programmer errors and impossible states `throw` a plain `Error`. These are not retried; the workflow fails into the dead-letter state with an alert.

### 3.3 Validation at the edges

- Env: `packages/config` parses `process.env` once at boot; the process refuses to start on invalid config.
- Webhooks: verify signature → parse with Zod → dedupe by provider message id → enqueue. Respond `200` fast; never call an LLM inside the request handler.
- LLM output: always structured (JSON schema / tool calls) and Zod-parsed. One repair retry, then fail to human handoff.

### 3.4 Idempotency and durability

- Every side effect (send message, write CRM, booking) has a **business key** derived from the triggering event and goes through the **outbox claim** protocol: claim committed before the call, and an uncertain outcome becomes `unknown`, never retried automatically.
- **Dispatch guards** (consent, takeover, service window, eligibility, kill switch, budget) run immediately before every external send.
- Agent logic runs as DBOS Transact workflow steps; each step is retry-safe. Webhook intake enqueues the workflow in the same database transaction as the inbox insert.
- **Long waits (approvals, "wait 3 days") are data, not sleeping workflows:** write a `pending_approvals` row with a deadline, end the workflow, and resume via a new workflow with a deterministic ID.
- Scheduled jobs (cron) are defined in code next to the agent, not in a UI.

### 3.5 LLM calls

- Only through `packages/llm`. Never import a provider SDK from an agent directly.
- Every call records: agent, prompt version, model, tokens, cost, latency, trace id.
- Model choice is config (`cheap → strong` routing with fallbacks), not hard-coded.
- Prompts live in code, versioned, reviewed in PRs, and covered by evals.

### 3.6 Logging and tracing

- Structured JSON logs (pino). Never log secrets, message bodies or phone numbers (use keyed pseudonyms).
- One trace per agent run; spans for each step, tool call and LLM call. AI SDK telemetry runs with `recordInputs: false` and `recordOutputs: false`; span attributes are allowlisted.

## 4. Naming and style

| Thing | Convention | Example |
|---|---|---|
| Files | kebab-case | `cloud-api.ts` |
| Types / interfaces | PascalCase, no `I` prefix | `MessagingPort` |
| Functions / vars | camelCase | `sendText` |
| Factories | `createX` | `createWhatsAppCloudAdapter` |
| Constants | SCREAMING_SNAKE | `MAX_RETRIES` |
| DB tables / columns | snake_case, plural tables | `agent_runs.started_at` |
| Env vars | SCREAMING_SNAKE, prefixed by area | `LLM_DEFAULT_MODEL` |

- TypeScript `strict`, `noUncheckedIndexedAccess`, ESM only, Node 22 LTS.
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
