# syntax=docker/dockerfile:1.7
###############################################################################
# StreamForge / M3U8 Recorder Studio — production image
#
# Multi-stage, multi-arch (linux/amd64 + linux/arm64), reproducible and
# non-root. The recording engine (N_m3u8DL-RE) is fetched as a pinned release
# asset and **SHA256-verified** before it is allowed into the runtime stage:
# a corrupted or swapped download aborts the build.
#
#   docker build -t ghcr.io/asheblog/m3u8-recorder-studio:latest .
#
# Runtime layout (see deploy/1panel.docker-compose.yml for the 1Panel flavour):
#   /app/dist        compiled Fastify server
#   /app/node_modules production dependencies only
#   /app/web-dist    built SPA, served by the server on the same port
#   /app/data        SQLite database (volume)
#   /app/downloads   finished recordings (volume)
#   /app/temp        in-progress segments (volume)
###############################################################################

###############################################################################
# Stage 1 — builder: install the workspace, compile shared -> server -> web
###############################################################################
FROM node:22-bookworm-slim AS builder

# `corepack` ships with Node and gives us the exact lockfile-compatible pnpm.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@8.15.0 --activate

# Build toolchain for native modules (better-sqlite3 → node-gyp).
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /repo

# Manifests first: this layer is cached until a dependency or lockfile changes.
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY pnpm-lock.yam* ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

# `--frozen-lockfile` is mandatory: the committed pnpm-lock.yaml is the only
# source of dependency truth, so a build can never silently drift.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

# Sources.
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/server apps/server
COPY apps/web apps/web

# shared must be compiled first — server and web import its `dist` output.
RUN pnpm --filter @m3u8-studio/shared build \
 && pnpm --filter @m3u8-studio/server build \
 && pnpm --filter @m3u8-studio/web build

# Materialise a self-contained, production-only server bundle at /prod/server
# (workspace: dependencies are resolved and copied in by `pnpm deploy`).
RUN pnpm deploy --filter=@m3u8-studio/server --prod /prod/server

# `deploy` copies `dist` too, but re-assert it so a future pnpm behaviour change
# cannot ship an image without an entry point.
RUN test -f /prod/server/dist/index.js \
 || (mkdir -p /prod/server && cp -r /repo/apps/server/dist /prod/server/)

# `pnpm deploy` copies the whole package directory (sources, tests, tsconfig).
# Strip everything the runtime does not need so the final image stays minimal.
RUN cd /prod/server \
 && rm -rf src tests tmp.mjs tsconfig.json tsconfig.build.json vitest.config.ts \
 && find . -name '*.map' -type f -delete \
 && test -f dist/index.js \
 && test -d node_modules

###############################################################################
# Stage 2 — downloader: fetch the pinned recording engine, verify its SHA256
###############################################################################
FROM debian:bookworm-slim AS downloader

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# BuildKit sets TARGETARCH to the *target* platform (amd64 / arm64), even when
# the build host is a different architecture.
ARG TARGETARCH

ENV NM3U8DL_VERSION=0.6.0-beta

RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) \
        NM3U8DL_URL="https://github.com/nilaoda/N_m3u8DL-RE/releases/download/v${NM3U8DL_VERSION}/N_m3u8DL-RE_v${NM3U8DL_VERSION}_linux-x64_20260629.tar.gz"; \
        NM3U8DL_SHA256="2ebcd450594a08c0de0bcd502a80c5d3f89a702a0fa6604199527bb8d6eee4db" \
        ;; \
      arm64) \
        NM3U8DL_URL="https://github.com/nilaoda/N_m3u8DL-RE/releases/download/v${NM3U8DL_VERSION}/N_m3u8DL-RE_v${NM3U8DL_VERSION}_linux-arm64_20260629.tar.gz"; \
        NM3U8DL_SHA256="17f3c2c2372cbb859bf42e77bf59f7a049e5642fc4f6d234195e70bbea178299" \
        ;; \
      *) echo "Unsupported TARGETARCH '${TARGETARCH}' (expected amd64 or arm64)" >&2; exit 1 \
        ;; \
    esac; \
    mkdir -p /tmp/n-m3u8dl; \
    echo "Downloading N_m3u8DL-RE ${NM3U8DL_VERSION} for ${TARGETARCH}"; \
    curl --fail --show-error --silent --location --retry 3 --retry-delay 2 \
         --output /tmp/n-m3u8dl/release.tar.gz "${NM3U8DL_URL}"; \
    # --- integrity gate: the build fails here on any mismatch -------------
    echo "${NM3U8DL_SHA256}  /tmp/n-m3u8dl/release.tar.gz" > /tmp/n-m3u8dl/release.sha256; \
    sha256sum -c /tmp/n-m3u8dl/release.sha256; \
    # --- extract the single binary into place ------------------------------
    tar --extract --gzip --file /tmp/n-m3u8dl/release.tar.gz --directory /tmp/n-m3u8dl; \
    NM3U8DL_BIN="$(find /tmp/n-m3u8dl -type f -name 'N_m3u8DL-RE' | head -n 1)"; \
    test -n "${NM3U8DL_BIN}"; \
    install -m 0755 "${NM3U8DL_BIN}" /usr/local/bin/N_m3u8DL-RE; \
    rm -rf /tmp/n-m3u8dl

###############################################################################
# Stage 3 — runtime: slim, non-root, health-checked
###############################################################################
FROM node:22-bookworm-slim AS runtime

LABEL org.opencontainers.image.title="StreamForge (M3U8 Recorder Studio)" \
      org.opencontainers.image.description="Self-hosted M3U8/IPTV recording studio — Fastify API + Web UI + N_m3u8DL-RE engine" \
      org.opencontainers.image.source="https://github.com/Asheblog/m3u8-recorder-studio" \
      org.opencontainers.image.url="https://github.com/Asheblog/m3u8-recorder-studio" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="Asheblog"

# ffmpeg for remuxing; curl for HEALTHCHECK; ca-certificates for HTTPS streams.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl tini \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /tmp/*

# SHA256-verified recording engine from stage 2.
COPY --from=downloader /usr/local/bin/N_m3u8DL-RE /usr/local/bin/N_m3u8DL-RE

WORKDIR /app

# Production-only server bundle (dist + node_modules).
COPY --from=builder --chown=node:node /prod/server /app

# Built SPA. The server serves it from STATIC_DIR on the same port as the API
# and the WebSocket endpoint — no second port, no nginx sidecar.
COPY --from=builder --chown=node:node /repo/apps/web/dist /app/web-dist

# Writable volumes. Created up-front and owned by the unprivileged user.
RUN mkdir -p /app/data /app/downloads /app/temp \
 && chown -R node:node /app

USER node

# Fail the build if the pinned engine cannot start in the unprivileged image.
RUN N_m3u8DL-RE --version

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    DOWNLOADS_DIR=/app/downloads \
    TEMP_DIR=/app/temp \
    STATIC_DIR=/app/web-dist \
    RECORDER_BIN=/usr/local/bin/N_m3u8DL-RE \
    FFMPEG_BIN=/usr/bin/ffmpeg

EXPOSE 3000

# Liveness probe: the API answers 200 on /api/health when the DB is reachable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl --fail --silent --show-error --max-time 4 \
      "http://127.0.0.1:${PORT:-3000}/api/health" >/dev/null || exit 1

# tini reaps the ffmpeg / N_m3u8DL-RE grandchildren so cancelled recordings
# cannot leave zombies behind.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
