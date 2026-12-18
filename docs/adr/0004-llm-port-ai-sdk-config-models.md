# ADR 0004: Vercel AI SDK behind an LLM port, model IDs from env, fallback and budgets

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

Keel runs on free model tiers, and those change without notice: models get retired, quotas shrink, and a provider may quietly route a retired ID to a different model. The demo has to stay up anyway. Agents should not care which provider answers, and a model change should be a config edit, not a code change.

Providers are not interchangeable either. Tool calling, structured output, usage reporting and rate-limit behaviour all differ. Free tiers also share one daily quota between the public web chat, Telegram, WhatsApp and background agents, and one channel must not be able to use it all.

## Options considered

1. **Call provider SDKs directly from agents.** The least indirection, but vendor code would spread into business logic, and retries, budgets and telemetry would be reimplemented per call site.
2. **A hosted LLM gateway.** Routing and budgets come built in, but it is another service and another account, and every prompt passes through a third party.
3. **LangChain.js.** Wide integrations, but heavier abstractions, and its retry layers stack on top of ours.
4. **Vercel AI SDK inside a Keel-owned port** (chosen).

## Decision

- `packages/core` defines `LlmPort`. Only `packages/llm` imports the AI SDK and provider packages. Agents get an `LlmPort` bound to their channel (`llm.forChannel(channel)`).
- **Model IDs are configuration.** The variables are `LLM_DEFAULT_MODEL`, `LLM_ROUTER_MODEL`, `LLM_FALLBACK_PROVIDER`, `LLM_FALLBACK_MODEL`, `LLM_LOCAL_MODEL`, `LLM_EMBEDDING_MODEL` and `LLM_EMBEDDING_DIMENSIONS`. Their defaults live only in `packages/config` and `.env.example`. IDs must be exact: `-latest` aliases are rejected at boot. A spec is `provider:modelId`, and a bare ID means Google.
- **Routing:**
  - The primary route is tried first, then the optional fallback route.
  - One call makes at most two model attempts in total, counting the fallback and one schema-repair attempt.
  - A per-provider circuit breaker opens for 60 s after 5 consecutive transient failures.
  - The public web chat uses only the primary route and never escalates.
  - SDK retries are off (`maxRetries: 0`). DBOS steps are the only retry layer.
- **Served-model check:** every call compares the model that answered with the one requested. On a mismatch, the route is marked unqualified and an error is logged. Running this probe at `--self-check` is planned. Today that check reports `providers: skipped`.
- **Budgets:**
  - `LLM_DAILY_REQUEST_BUDGET` is set to 80% of the measured provider quota.
  - It is split into slices: `web` 35%, `messaging` 40%, `background` 15%, `reserve` 10%. A slice never borrows from another.
  - Each call reserves its worst case in `app.usage_counters` (`llm:<slice>:<field>`, one period per budget day) and reconciles the actual usage afterwards.
  - The budget day starts at midnight `America/Los_Angeles`, to match the provider's quota reset.
  - At 80% of a slice, background work stops. At 100%, the slice's calls are refused, so callers fall back to deterministic replies and handoff.
- Every call is recorded in `app.cost_entries`: agent, slice, provider, model, tokens, cost, latency, outcome and trace ID.
- The training-provider guard is part of this layer (ADR 0011).

## Consequences

- A retired model is a one-line env change, followed by re-running route qualification on the eval suite.
- Agent unit tests use AI SDK mock models through the same port, with no network.
- The budget is only as accurate as the measured quota. When a slice runs out, that channel degrades to deterministic answers instead of failing.
- The port does not expose provider-specific features (prompt caching, for example) until they are added to it on purpose.
