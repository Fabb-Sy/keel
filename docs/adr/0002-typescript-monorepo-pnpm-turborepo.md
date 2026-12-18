# ADR 0002: TypeScript monorepo with pnpm and Turborepo

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

Keel has one deployable (`apps/runtime`) and about ten workspace libraries: `core`, `config`, `db`, `llm`, `channels`, `knowledge`, `agents`, `observability`, `integrations` and `testing`. They change together, and the dependency direction matters: adapters implement ports in `core`, and only `apps/runtime` wires them together. One maintainer looks after all of it.

The runtime is a long-running Node service. Its main libraries (the Vercel AI SDK, DBOS Transact, Hono, Drizzle, the MCP SDK) are written for TypeScript. On the phone it runs as a single JavaScript file on Node 24 under Termux, with no `node_modules` and no native addons. Types have to hold across process boundaries too: webhook payloads, tool arguments, model output and env vars are all parsed with Zod.

## Options considered

1. **Python services.** The ecosystem for ML and evals is strong. The durable-workflow and agent libraries we want are TypeScript-first, though, and it would split the type system at the HTTP boundary. A self-contained build is also harder to ship to Android's Bionic libc.
2. **Polyrepo** (one repository per package). Clear boundaries, but every cross-package change becomes several PRs with version bumps. That cost is hard to justify with one maintainer.
3. **npm or Yarn workspaces.** They work, but npm hoists dependencies, so a package can import something it never declared. That weakens the dependency rules.
4. **Nx.** Powerful, but it brings generators, plugins and its own project model. We only need a task graph and a cache.
5. **pnpm workspaces with Turborepo** (chosen).

## Decision

- One Git repository. `apps/*` holds deployables and `packages/*` holds workspace libraries, linked with `workspace:*`.
- **pnpm** (pinned by `packageManager` in the root `package.json`) for installs. Its strict `node_modules` layout means a package can only import what it declares. External versions are pinned exactly, and the lockfile is the source of truth (`pnpm install --frozen-lockfile` in CI).
- **Turborepo** runs `build`, `typecheck` and `test` in dependency order, with caching (`turbo.json`).
- TypeScript `strict` with `noUncheckedIndexedAccess`, ESM only, Node 24 (`engines.node >= 24`, `.nvmrc`). Biome handles lint and format, Vitest runs tests, and Lefthook with commitlint guards commits.
- The runtime is bundled by tsdown (`apps/runtime/tsdown.config.ts`) into one ESM file, `dist/main.js`, with every dependency inlined and the migrations copied to `dist/migrations`. The same artifact goes into the Docker image and the phone release. CI fails if a `.node` file reaches the bundle.

## Consequences

- One PR can change a port, its adapter and the composition root together, and Turborepo only rebuilds what changed.
- Module boundaries are a convention plus package manifests, so they still need review (`docs/ENGINEERING.md`, section 2).
- Libraries that ship native addons cannot be used in the runtime. Laptop-only tools (local embeddings, tracing UIs) stay outside the bundle.
- pnpm and Turborepo upgrades touch the whole repository at once. They are pinned and updated deliberately.
