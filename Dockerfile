# syntax=docker/dockerfile:1.7
# LorzoBase – single application container (API, workers, admin UI).
# Multi-arch: linux/amd64, linux/arm64 (e.g. Oracle Ampere A1).

ARG NODE_IMAGE=node:22-alpine
# pg_dump/pg_restore for backups; must be >= the PostgreSQL server major version.
ARG PG_CLIENT=postgresql17-client

# The build output is plain JavaScript (no native modules in the bundle), so it is built
# once on the build host's own architecture – no QEMU emulation for the heavy steps.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @lorzobase/admin build \
 && node apps/server/build.mjs
# Image transformations: sharp ships prebuilt libvips binaries. They are downloaded here for the
# *target* platform (no emulation) and copied next to the bundle.
ARG TARGETARCH
ARG SHARP_VERSION=0.35.5
RUN mkdir -p /sharp && cd /sharp && echo '{"private":true}' > package.json \
 && npm install --omit=dev --no-audit --no-fund --os=linux --libc=musl \
      --cpu="$(if [ "$TARGETARCH" = "arm64" ]; then echo arm64; else echo x64; fi)" "sharp@${SHARP_VERSION}"

FROM ${NODE_IMAGE} AS runtime
ARG PG_CLIENT
RUN apk add --no-cache ${PG_CLIENT}
ENV NODE_ENV=production \
    LORZ_MIGRATIONS_ROOT=/app/migrations \
    LORZ_ADMIN_DIR=/app/admin \
    PORT=3000
WORKDIR /app
# The bundle contains all JavaScript dependencies; node_modules only holds the native sharp module.
COPY --from=build --chown=node:node /src/apps/server/dist/ /app/
COPY --from=build --chown=node:node /src/apps/admin/dist/ /app/admin/
COPY --from=build /sharp/node_modules/ /app/node_modules/
COPY --from=build /src/LICENSE /app/LICENSE
# Writable data directory (mounted as volume): local storage and upload temp files.
RUN mkdir -p /data/storage /data/tmp /data/backups /app/functions && chown -R node:node /data
USER node
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Keep the V8 heap bounded so the container stays inside small memory limits.
CMD ["node", "--max-old-space-size=192", "main.mjs"]
