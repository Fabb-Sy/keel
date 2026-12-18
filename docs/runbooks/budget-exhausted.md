# Runbook: LLM budget exhausted or provider rate-limited

Use this in any of these cases:

- Replies became canned, or stopped for one channel only.
- Proactive messages are `cancelled` with reason `budget_exhausted`.
- The log shows `circuit_open`, `rate_limited` or 429 responses from a model provider.

The design is in ADR 0004.

## How the budget works

- `LLM_DAILY_REQUEST_BUDGET` is the daily request cap. Set it to about 80% of the quota the provider shows for your project. **If it is unset, the cap defaults to 1000.**
- The cap is split into slices that never borrow from each other. Each slice also has a share of the daily token cap, which defaults to 2,000,000.

  | Slice | Share | Used by |
  |---|---|---|
  | `web` | 35% | The public web chat (primary route only, never escalates) |
  | `messaging` | 40% | Telegram and WhatsApp |
  | `background` | 15% | Sales follow-up and retention |
  | `reserve` | 10% | Staff-triggered work, self-check, ingest |

- The budget day starts at **midnight America/Los_Angeles**, which matches the provider's daily reset. That is 15:00 WIB, or 14:00 WIB during US daylight saving time.
- At **80%** of a slice, background work stops. At **100%**, model calls for that slice are refused. Agents then answer deterministically or hand off, and proactive sends are `cancelled` with reason `budget_exhausted`. Direct replies whose model call already ran are still sent.
- Provider 429s and timeouts are retried by the DBOS step, then the optional fallback route (`LLM_FALLBACK_PROVIDER` / `LLM_FALLBACK_MODEL`) is tried. Five consecutive transient failures open that provider's circuit for 60 s.

> Deterministic answers depend on the agents being wired into the runtime, which is **planned**. Today the worker uses a canned runner, so an exhausted slice shows up only in the counters and in cancelled proactive sends. Budget alerts to staff at 80% are also **planned**.

## 1. Look at the counters

Use the database shell from the [README](README.md).

```sql
-- Today's budget day
select to_char(now() at time zone 'America/Los_Angeles', 'YYYY-MM-DD') as budget_day;

-- Usage per slice for that day (llm:<slice>:requests|tokens|reserved_requests|reserved_tokens|cost_micros)
select counter, value from app.usage_counters
where counter like 'llm:%'
  and period = to_char(now() at time zone 'America/Los_Angeles', 'YYYY-MM-DD')
order by counter;

-- What consumed it: calls per agent, model and outcome over the last 24 h
select agent, budget_slice, model, outcome, count(*) as calls,
       sum(input_tokens + output_tokens) as tokens, percentile_cont(0.5) within group (order by latency_ms) as p50_ms
from app.cost_entries where occurred_at > now() - interval '24 hours'
group by 1, 2, 3, 4 order by calls desc;

-- Proactive sends stopped by the budget guard
select purpose, count(*) from app.outbox_messages
where state = 'cancelled' and reason = 'budget_exhausted' and updated_at > now() - interval '24 hours'
group by 1;
```

`reserved_*` counters above zero for a long time mean calls are in flight or crashed before they were reconciled. Reservations are per call and are released when the call reconciles.

## 2. Decide

| Finding | Action |
|---|---|
| One slice is at 100%, and the traffic looks real | Wait for the reset (see the time above). The other channels are unaffected by design. |
| The `web` slice burns fast, from many sessions | Probably abuse. Lower `WEBCHAT_SESSIONS_PER_IP_PER_DAY`, `WEBCHAT_TURNS_PER_IP_PER_DAY` and `WEBCHAT_GLOBAL_MESSAGES_PER_MINUTE`. Check that `WEBCHAT_CLIENT_IP_HEADER` matches your ingress, otherwise per-IP limits act as global ones. Restart. |
| One agent dominates `cost_entries` with `invalid_output` or retries | A prompt or schema problem. Pause that agent's outbound (below) and open an issue. |
| Provider 429s while the counters are well below the cap | The real provider quota is smaller than configured. Re-measure it and lower `LLM_DAILY_REQUEST_BUDGET` to 80% of it. |
| `circuit_open` repeats, with no fallback configured | Set `GROQ_API_KEY` and keep the fallback variables, so overflow has somewhere to go. Check the provider's status page. |
| The log says the provider served a different model and the route was marked unqualified | The provider rerouted a retired model. Pick a current exact ID for `LLM_DEFAULT_MODEL`, re-run the eval suite, then restart. |

## 3. Act

**Pause one agent's proactive sends:**

```sh
keel_admin PUT /admin/flags/outbound_enabled:retention '{"value":false}'
```

**Change the configuration.** Edit `~/keel/.env` on the phone (or `.env` on the laptop), then restart the same release:

```sh
export SVDIR="$PREFIX/var/service"; sv restart keel-runtime
```

Raising `LLM_DAILY_REQUEST_BUDGET` above the provider's real quota does not create capacity. It only turns budget refusals into provider 429s.

Do **not** edit `app.usage_counters` by hand to "refill" a slice. The counters and reservations are updated atomically together, and editing them can double-count or leak reservations.

## 4. Afterwards

- Note in the incident log what consumed the budget and when the slice ran out.
- If the measured quota is permanently below typical demand, state the demo's real daily capacity in the README instead of hiding it.
