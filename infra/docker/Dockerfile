# syntax=docker/dockerfile:1.7
# Keel runtime image (local-docker and vps-docker profiles).
#
# The build stage produces dist/main.js, a single ESM file with every dependency inlined (the same
# artifact the phone runs). The runtime stage therefore needs no node_modules at all, which is the
# smallest possible "pnpm deploy --prod" result: only dist/ and the migrations are copied.

ARG NODE_IMAGE=node:24-slim
ARG PNPM_VERSION=12.29.0

FROM ${NODE_IMAGE} AS build
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true \
    TURBO_TELEMETRY_DISABLED=1
RUN npm install -g "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /repo

# Fetch the dependency tarballs from the lockfile only, so this layer caches across code changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=keel-pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && pnpm fetch

COPY . .
RUN --mount=type=cache,id=keel-pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
    && pnpm install --frozen-lockfile --offline \
    && pnpm turbo run build --filter=@keel/runtime \
    && test -f apps/runtime/dist/main.js \
    && test -f apps/runtime/dist/migrations/meta/_journal.json \
    && ! find apps/runtime/dist -name '*.node' | grep -q .

FROM ${NODE_IMAGE} AS runtime
# Inside a container the API must listen on all interfaces; the host publishes the port on
# 127.0.0.1 only (see infra/compose). Native installs keep the 127.0.0.1 default.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/runtime/dist ./dist
# The official image ships an unprivileged "node" user (uid 1000).
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT ?? 3000}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
