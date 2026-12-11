# API image. Build from the repository root:
#   docker build -f apps/api/Dockerfile -t hikvision-dashboard-api .
#
# ffmpeg is part of the runtime image because exports, playback media, and
# snapshots spawn it. The container has no host PATH, so do not rely on a host
# binary.
# syntax=docker/dockerfile:1

FROM node:22-trixie-slim AS build
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
RUN pnpm install --frozen-lockfile --filter api

COPY apps/api ./apps/api
RUN pnpm --filter api build

FROM node:22-trixie-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    LOG_DIR=/app/.data/logs \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

WORKDIR /app
COPY --from=build /app /app
RUN mkdir -p /app/.data/exports && chown -R node:node /app/.data

USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/index.js"]
