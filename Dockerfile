# syntax=docker/dockerfile:1
#
# One portable image: Next.js web, Fastify API, ffmpeg/ffprobe, and the pinned
# go2rtc binary, supervised as one container. Build from the repository root:
#   docker build -t hikvision-dashboard:latest .
# CI publishes the same build to ghcr.io/tylerwest/hikvision-dashboard for
# linux/amd64.
#
# There is no Compose file and no sidecar container in this path.

FROM node:26-trixie-slim AS build
# Node 26 no longer bundles corepack, so install the pinned pnpm directly.
RUN npm install -g pnpm@12.3.4
WORKDIR /app

# Install with the frozen lockfile before copying sources so dependency layers
# cache independently of application code.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN pnpm install --frozen-lockfile

COPY apps ./apps
RUN pnpm --filter api build \
  && pnpm --filter web build \
  && pnpm prune --prod

# The go2rtc binary is extracted from the pinned upstream image so the verified
# version and digest do not drift.
FROM alexxit/go2rtc:1.10.0@sha256:1908d097d1747e52abc5d17b337869d8bc7c3929938b7d26606550b23287752f AS go2rtc

FROM node:26-trixie-slim AS runtime
# s6-overlay v3 supplies PID 1, supervision, restart, logging, and an orderly
# stop. The version and both layer digests are pinned so the process layer
# cannot drift independently of the image.
ARG S6_OVERLAY_VERSION=3.2.3.2
LABEL org.opencontainers.image.title="Hikvision Dashboard" \
      org.opencontainers.image.description="Self-hosted dashboard for one Hikvision NVR: live view, playback, export, and audited device settings." \
      org.opencontainers.image.source="https://github.com/tylerwest/hikvision-dashboard" \
      org.opencontainers.image.licenses="MIT"
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates xz-utils \
  && rm -rf /var/lib/apt/lists/*

# Pinned s6-overlay v3.2.3.2. The checksums are the upstream release digests.
ADD --checksum=sha256:5379750ed30a84bbd2e2dd74847ba6b5bd29cd0b2e3ea2ec58049b57eb2eda12 \
  https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz /tmp/
ADD --checksum=sha256:e6befcc96a437a3831386ecfc51808c5d3e939dc5fe3c02ae9284599e8aa2408 \
  https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-x86_64.tar.xz /tmp/
RUN tar -C / -Jxpf /tmp/s6-overlay-noarch.tar.xz \
  && tar -C / -Jxpf /tmp/s6-overlay-x86_64.tar.xz \
  && rm /tmp/s6-overlay-*.tar.xz

# Image defaults, not operator settings. No environment variable is required
# at runtime: the NVR settings come from the first-run wizard and are stored in
# /data/config.json on the mapped volume.
#
# s6: a failed stage-2 script stops the container. Services get TERM within the
# default S6_SERVICES_GRACETIME (3 s); a final fixed grace only delays the stop
# and makes s6 kill its own init, so a clean `docker stop` exits 137 instead of 0.
ENV NODE_ENV=production \
    PORT=3000 \
    WEB_PORT=3001 \
    API_ORIGIN=http://127.0.0.1:3000 \
    GO2RTC_URL=http://127.0.0.1:1984 \
    EXPORT_DIR=/data/exports \
    THUMBNAIL_DIR=/data/thumbnails \
    AUDIT_LOG_PATH=/data/audit.jsonl \
    CONFIG_PATH=/data/config.json \
    LOG_DIR=/data/logs \
    GO2RTC_CONFIG=/data/go2rtc.yaml \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    COOKIE_SECURE=false \
    PUID=99 \
    PGID=100 \
    HOME=/data \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_KILL_GRACETIME=0

WORKDIR /app

# API build plus production-only dependencies (pruned in the build stage).
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY package.json pnpm-workspace.yaml ./

# Web standalone server, static assets, and public files. It carries its own
# node_modules subset, so the image never needs the workspace dev toolchain.
COPY --from=build /app/apps/web/.next/standalone ./web
COPY --from=build /app/apps/web/.next/static ./web/apps/web/.next/static
COPY --from=build /app/apps/web/public ./web/apps/web/public

COPY --from=go2rtc /usr/local/bin/go2rtc /usr/local/bin/go2rtc
COPY THIRD_PARTY_NOTICES.md /usr/share/hikvision-dashboard/THIRD_PARTY_NOTICES.md
COPY docker ./docker
COPY docker/s6/cont-init.d/ /etc/cont-init.d/
COPY docker/s6/services.d/ /etc/services.d/

RUN chmod +x /etc/cont-init.d/* \
      /etc/services.d/*/run \
      /etc/services.d/*/finish \
      /etc/services.d/*/log/run \
  && mkdir -p /data/exports /data/thumbnails \
  && chown -R node:node /data /app/web /app/apps/api

EXPOSE 3001/tcp 1984/tcp 8555/tcp 8555/udp

# go2rtc, the API, and the web app must all answer before this is healthy.
# The API's /healthz deliberately never authenticates to the NVR.
HEALTHCHECK --interval=30s --timeout=6s --start-period=90s --retries=3 \
  CMD ["node", "/app/docker/healthcheck.mjs"]

ENTRYPOINT ["/init"]
