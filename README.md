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
