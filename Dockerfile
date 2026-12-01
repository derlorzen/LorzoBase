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
# Deno for Supabase Edge Functions (module supabase-db). Only runs when LORZ_EDGE_FUNCTIONS_DIR
# is set. Official build for the *target* platform, verified against the published checksum.
ARG DENO_VERSION=2.9.0
ARG DENO_SHA256_AMD64=96c9c73fc05ea57603bc28d8071d41e861bd40bcf2a9f849dd5969ed1a2c8498
ARG DENO_SHA256_ARM64=a0f266eb189af2f27db0c6dcf9eb2f68ba2e8bbff1442c969ace398463f8b2bf
RUN mkdir -p /deno && cd /deno \
 && if [ "$TARGETARCH" = "arm64" ]; then arch=aarch64; sum="$DENO_SHA256_ARM64"; else arch=x86_64; sum="$DENO_SHA256_AMD64"; fi \
 && wget -qO deno.zip "https://dl.deno.land/release/v${DENO_VERSION}/deno-${arch}-unknown-linux-gnu.zip" \
 && echo "${sum}  deno.zip" | sha256sum -c - \
 && unzip -q deno.zip && rm deno.zip && chmod 0755 deno

# glibc for Deno (its official build is linked against glibc). Only files are copied from this
# stage – no commands run in it, so cross-builds need no emulation here.
FROM debian:bookworm-slim AS glibc

FROM ${NODE_IMAGE} AS runtime
ARG PG_CLIENT
RUN apk add --no-cache ${PG_CLIENT}
ENV NODE_ENV=production \
    LORZ_MIGRATIONS_ROOT=/app/migrations \
    LORZ_ADMIN_DIR=/app/admin \
    EDGE_FUNCTIONS_CACHE_DIR=/data/deno \
    DENO_NO_UPDATE_CHECK=1 \
    PORT=3000
WORKDIR /app
# The bundle contains all JavaScript dependencies; node_modules only holds the native sharp module.
COPY --from=build --chown=node:node /src/apps/server/dist/ /app/
COPY --from=build --chown=node:node /src/apps/admin/dist/ /app/admin/
COPY --from=build /sharp/node_modules/ /app/node_modules/
COPY --from=build /src/LICENSE /app/LICENSE
# Deno with the glibc runtime at glibc's own paths (unused by Alpine's musl, so no conflicts).
COPY --from=build /deno/deno /usr/local/bin/deno
COPY --from=glibc /usr/lib/*-linux-gnu/libc.so.6 /usr/lib/*-linux-gnu/libm.so.6 /usr/lib/*-linux-gnu/libgcc_s.so.1 \
     /usr/lib/*-linux-gnu/libdl.so.2 /usr/lib/*-linux-gnu/libpthread.so.0 /usr/lib/*-linux-gnu/librt.so.1 \
     /usr/lib/*-linux-gnu/ld-linux-*.so.* /opt/glibc/
RUN triplet="$(uname -m)-linux-gnu" && mkdir -p "/lib/$triplet" && mv /opt/glibc/* "/lib/$triplet/" && rmdir /opt/glibc \
 && if [ "$(uname -m)" = "x86_64" ]; then mkdir -p /lib64 && ln -sf "/lib/$triplet/ld-linux-x86-64.so.2" /lib64/; \
    else ln -sf "/lib/$triplet/ld-linux-aarch64.so.1" /lib/; fi \
 && deno --version
# Writable data directory (mounted as volume): local storage and upload temp files.
RUN mkdir -p /data/storage /data/tmp /data/backups /data/deno /app/functions && chown -R node:node /data
USER node
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Keep the V8 heap bounded so the container stays inside small memory limits.
CMD ["node", "--max-old-space-size=192", "main.mjs"]
