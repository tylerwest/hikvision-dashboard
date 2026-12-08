# API image. Build from the repository root:
#   docker build -f apps/api/Dockerfile -t hikvision-dashboard-api .
#
# ffmpeg is part of the runtime image because exports, the IMKH->MSE playback
# bridge, and playback snapshots spawn it. The device's IMKH recordings are not
# browser-playable and recorded RTSP is rejected, so this is a runtime need, not
# a test tool. Do not rely on a host binary: the container has no host PATH.
# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
RUN pnpm install --frozen-lockfile --filter api

COPY apps/api ./apps/api
RUN pnpm --filter api build

FROM node:22-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

WORKDIR /app
COPY --from=build /app /app
RUN mkdir -p /app/.data/exports && chown -R node:node /app/.data

USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/index.js"]
