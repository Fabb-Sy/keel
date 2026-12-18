# ADR 0011: Privacy defaults

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

Keel runs on free model tiers, and some of them may use prompts to improve their models. Today all data is synthetic: the Demo Academy cohort comes from a seed script, and its phone numbers are deliberately invalid. The same code is meant to carry real customer conversations later, under data-protection law. That move should be a configuration change, not a rewrite.

Logs and traces are where personal data usually leaks: a message body in a span attribute, a phone number in a log line, a connection string in a stack trace.

## Options considered

1. **Add privacy controls when real data arrives.** No work now, but the leaks are built into the code paths by then, and the switch is a risky rewrite.
2. **Encrypt everything and log nothing.** Safe, but the system becomes very hard to operate and debug.
3. **Privacy-by-default with an explicit data class** (chosen). The system behaves as if its data were real, and a misconfiguration refuses to start.

## Decision

- **Data class.** `PRIVACY_DATA_CLASS` is `synthetic` (the default) or `real`. Seed data is synthetic and marked as such. Phone numbers are invalid by construction, and email domains use `.example`.
- **Training-provider guard** (`packages/config`, `packages/llm`):
  - The process **refuses to start** if a configured model route goes to a provider that may train on prompts, unless `LLM_ALLOW_TRAINING_PROVIDERS=true`, `PRIVACY_DATA_CLASS=synthetic` and `WHATSAPP_MODE=test` all hold.
  - The setting `LLM_ALLOW_TRAINING_PROVIDERS=true` is itself rejected when the data class is `real` or WhatsApp is in production.
  - The same rule runs again as a dispatch guard before every send.
  - Which providers train on data is part of the provider configuration, not a guess. A local Ollama endpoint does not train. A non-local endpoint is treated as one that does.
- **Telemetry without prompt content.** OpenTelemetry export is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. AI SDK telemetry runs with `recordInputs: false` and `recordOutputs: false`. Span attributes are allowlisted, and message bodies are never recorded. Sampling production exports (all errors, handoffs and `unknown` sends, plus a fraction of successful turns) is planned.
- **Pseudonymised, redacted logs** (`packages/observability`):
  - Identifiers are replaced by a keyed HMAC-SHA-256 pseudonym. `LOG_PSEUDONYM_KEY` (at least 32 characters) is required in production, `edge-termux` and `vps-docker`, so pseudonyms stay stable across restarts.
  - Sensitive keys are redacted.
  - Startup failures print only an allowlisted code and the error class, never the error text.
- **Outbound off by default.** `OUTBOUND_ENABLED=false` until an operator turns it on. That includes after a restore, which may predate an opt-out.
- **Minimised model input.** Model calls get only the conversation and at most 5 cited excerpts. Student data is reachable only through scoped tools, never raw SQL.
- Opt-out keywords write `app.suppressions` at intake and are checked again before every send.

## Consequences

- Moving to real data means:
  - setting `PRIVACY_DATA_CLASS=real`
  - moving to a paid, non-training model tier
  - setting `LLM_ALLOW_TRAINING_PROVIDERS=false`

  A mistake in any of these fails at boot, not in production traffic.
- Debugging uses pseudonyms and the database rather than log text. Operators need database access to see message content.
- Losing `LOG_PSEUDONYM_KEY` breaks correlation with older logs. Rotating it is a deliberate break in that correlation.
- Not implemented yet: a data deletion path and retention jobs for app tables. These are needed before any real data.
