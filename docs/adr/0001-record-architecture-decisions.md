# ADR 0001: Record architecture decisions

- Status: accepted
- Date: 2026-12-17

## Context

The platform will make many hard-to-reverse choices (workflow engine, LLM gateway, WhatsApp provider). A future engineer or the non-technical team needs to know why each choice was made.

## Decision

We record every significant architecture decision as a short ADR in `docs/adr/`, numbered sequentially, using `0000-template.md`. ADRs are immutable once accepted; a change of mind is a new ADR that supersedes the old one.

## Consequences

Decisions are reviewable in PRs and searchable in git history. Writing an ADR adds a few minutes per decision.
