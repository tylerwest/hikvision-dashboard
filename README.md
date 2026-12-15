# ![Hikvision Dashboard icon](apps/web/public/icons/icon-32.png) Hikvision Dashboard

[![Build & test](https://github.com/tylerwest/hikvision-dashboard/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tylerwest/hikvision-dashboard/actions/workflows/ci.yml)
[![Container](https://github.com/tylerwest/hikvision-dashboard/actions/workflows/container.yml/badge.svg?branch=main)](https://github.com/tylerwest/hikvision-dashboard/actions/workflows/container.yml)
[![Publish image](https://github.com/tylerwest/hikvision-dashboard/actions/workflows/publish.yml/badge.svg)](https://github.com/tylerwest/hikvision-dashboard/actions/workflows/publish.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 26](https://img.shields.io/badge/node-26-339933?logo=node.js&logoColor=white)

A modern web-based dashboard replacement for the Hikvision NVR. It
replaces the ActiveX stock UI with live view, recorded playback and export,
device system pages, audited settings writes, and an installable PWA.

## AI Disclosure

This is a hobby project to extend the longevity of a long-obsolete dashboard.
The NVR ISAPI and ActiveX control were reverse-engineered, and the dashboard developed, with the assistance of AI agents.
If you're curious about the development process and approach, check out the
[AGENTS.md](AGENTS.md) file.

> **Unofficial.** Not affiliated with Hikvision. The reference 2015 firmware has
> known weaknesses: keep the NVR and dashboard on a trusted LAN and never expose
> either directly to the internet.

## Screens

| Live view | Playback and export |
| :---: | :---: |
| ![Live view with two WebRTC tiles](screenshots/live.png) | ![Playback with calendar, segments, video, and timeline](screenshots/playback.png) |

| Events | System |
| :---: | :---: |
| ![Recent recording activity on the Events page](screenshots/events.png) | ![Device identity and health on the System page](screenshots/system.png) |

## Highlights

- **Live view** over WebRTC; sub-stream grid tiles and main-stream fullscreen.
- **Playback and export** from the device archive, with a calendar, timeline
  previews, transport controls, snapshots, and MP4 downloads.
- **System pages** for identity, time and NTP, network, storage, channels, users,
  warnings, and scheduled tasks.
- **Safe settings changes** with read-back and an audit record for every device
  write, app start, and observed NVR restart.
- **One place for alerts**, events, and the connection's health.
- **Small footprint**: one container, one NVR, one admin. No database, no cloud
  account, no multi-tenant model.

## Quick start

```bash
docker run -d --name hikvision-dashboard \
  -p 3001:3001 -p 1984:1984 -p 8555:8555/tcp -p 8555:8555/udp \
  -v /path/to/appdata:/data \
  --restart unless-stopped \
  ghcr.io/tylerwest/hikvision-dashboard:latest
```

Open `http://<host>:3001` and enter the NVR address, user, and password. The
first-run wizard saves them to `/data/config.json`; change them later under
**System / Configuration**.

The image is also published as `ghcr.io/tylerwest/hikvision-dashboard` on GitHub
Container Registry.
An [Unraid template](deploy/unraid/README.md) is included.

### Requirements

- A Hikvision NVR reachable over HTTP and RTSP.
- `linux/amd64` only: the published image is not built for other architectures.
- Ports `3001` and `1984` TCP, and `8555` TCP/UDP, reachable by the browser.
- A persistent `/data` volume. It holds the NVR password, session secret, audit
  log, service logs, go2rtc config, and exports, so treat it as a secret and
  back it up.
- No environment variables are required for a normal run.

### Configuration

Image defaults; override only when needed.

| Group       | Variable                  | Default                         | Notes                                                                 |
| ----------- | ------------------------- | ------------------------------- | --------------------------------------------------------------------- |
| Ports       | `PORT`                    | `3000`                          | Port the API listens on inside the container, 1-65535.                |
|             | `WEB_PORT`                | `3001`                          | Port the web app listens on inside the container.                     |
|             | `API_ORIGIN`              | `http://127.0.0.1:3000`         | Address the web app uses to reach the API inside the container.       |
| Logging     | `LOG_LEVEL`               | `info`                          | One of fatal, error, warn, info, debug, trace, silent.                |
|             | `GO2RTC_LOG_LEVEL`        | unset                           | One of trace, debug, info, warn, error; invalid values are ignored. Sticks in `/data/go2rtc.yaml` once set. |
|             | `LOG_DIR`                 | `/data/logs`                    | Service log directory.                                                |
| Media       | `GO2RTC_URL`              | `http://127.0.0.1:1984`         | Address the API uses to reach go2rtc inside the container.            |
|             | `GO2RTC_PUBLIC_URL`       | unset                           | Browser-facing go2rtc origin; unset derives it from the request host. |
|             | `GO2RTC_CONFIG`           | `/data/go2rtc.yaml`             | go2rtc config file path.                                              |
|             | `WEBRTC_CANDIDATES`       | unset                           | Comma-separated `host:8555` candidates for browsers. Sticks in `/data/go2rtc.yaml` once set. |
|             | `FFMPEG_PATH`             | `/usr/bin/ffmpeg`               | ffmpeg binary path.                                                   |
| Exports     | `EXPORT_DIR`              | `/data/exports`                 | Export directory.                                                     |
|             | `EXPORT_MAX_MINUTES`      | `60`                            | Maximum export length, 1-1440 minutes.                                |
|             | `EXPORT_MAX_BYTES`        | `5368709120`                    | Maximum export size, minimum 1048576 bytes.                           |
|             | `EXPORT_TTL_MS`           | `3600000`                       | Export retention, minimum 60000 ms.                                   |
| Previews    | `THUMBNAIL_DIR`           | `/data/thumbnails`              | Timeline preview directory.                                           |
|             | `THUMBNAIL_CACHE_BYTES`   | `4294967296`                    | Safety cap; never evicts inside the trusted retention window, minimum 0. |
|             | `THUMBNAIL_POLL_SECONDS`  | `300`                           | Preview scan interval, minimum 60 seconds.                            |
| Audit       | `AUDIT_LOG_PATH`          | `/data/audit.jsonl`             | Audit log path.                                                       |
|             | `AUDIT_MAX_BYTES`         | `5242880`                       | Audit log rotation size, minimum 65536 bytes.                         |
| Device/seed | `HEALTH_POLL_SECONDS`     | `0`                             | `0` is on demand only; otherwise `10` to `3600`.                      |
|             | `NTP_SERVER`              | `pool.ntp.org`                  | Suggested NTP server on the time page.                                |
|             | `NTP_PORT`                | `123`                           | Suggested NTP port, 1-65535.                                          |
|             | `NVR_HOST`                | unset                           | Seed only; creates `CONFIG_PATH` when it is missing.                  |
|             | `NVR_USER`                | unset                           | Seed only; defaults to `admin` when seeding.                          |
|             | `NVR_PASS`                | unset                           | Seed only; required with `NVR_HOST` to seed.                          |
|             | `NVR_HTTP_PORT`           | `80`                            | Seed only, 1-65535.                                                   |
|             | `NVR_RTSP_PORT`           | `554`                           | Seed only, 1-65535.                                                   |
| Container   | `COOKIE_SECURE`           | `false`                         | `true` or `false`; use `true` only behind an HTTPS proxy.             |
|             | `LOGIN_IP_LIMIT`          | `5`                             | Login attempts per client IP per minute, 1-1000.                      |
|             | `CONFIG_PATH`             | `/data/config.json`             | Stored NVR settings path.                                             |
|             | `PUID`                    | `99`                            | Owner user id for `/data` and the services.                           |
|             | `PGID`                    | `100`                           | Owner group id for `/data` and the services.                          |
|             | `SESSION_SECRET`          | generated on first start        | Stored in `/data/session-secret`; an explicit value wins, minimum 16 characters. |
|             | `NEXT_PUBLIC_APP_VERSION` | web package version at build    | Build-time only, not a runtime variable.                              |

Changing `WEB_PORT` still needs that port published; changing `PORT` only
needs `API_ORIGIN` updated to match. The image healthcheck follows `PORT` and
`WEB_PORT`, and the port in `GO2RTC_URL` if go2rtc was moved, so it stays
healthy after those changes. The browser must reach `1984` and `8555`
directly; if `1984` is remapped or behind a proxy, set `GO2RTC_PUBLIC_URL`
(and `WEBRTC_CANDIDATES` when the host LAN address is hidden).

## How it works

The single container runs three processes under s6-overlay: the Next.js web app,
a Fastify API, and go2rtc. s6-overlay is PID 1, restarts a failed service with
backoff, and stops the container cleanly. Each process retries its own
dependencies, so start order is not significant. The API talks to the NVR with
HTTP Digest, normalizes ISAPI data, and keeps device credentials away from the
browser. Live video is registered with go2rtc on demand and plays over WebRTC;
recorded playback uses the MSE bridge.

## Development

Requires Node 22+ for the workspace and pnpm 12 (`npm install -g pnpm@12`); the
container image ships Node 26.

```bash
pnpm install
cp .env.example .env   # fill in SESSION_SECRET; NVR_* is an optional one-shot seed
pnpm dev
```

Fill in `SESSION_SECRET` in `.env` before `pnpm dev`; the API refuses to boot
without it. The dashboard runs at `http://localhost:3001` and the API at
`http://localhost:3000`. See [CONTRIBUTING.md](CONTRIBUTING.md) for checks and
tests, and the [web](apps/web/README.md) and [API](apps/api/README.md) READMEs
for app details. The branch, release, and GHCR procedure is in
[RELEASES.md](RELEASES.md).

To build the production image:

```bash
docker build -t hikvision-dashboard:latest .
```

## Security

Keep the dashboard, go2rtc, and the NVR on a trusted LAN. Port `1984` is
unauthenticated. Complete first-run setup before exposing the port, and never
publish the container directly to the internet. To report a vulnerability
privately, see [SECURITY.md](SECURITY.md).

## License

MIT. The image also redistributes go2rtc and Debian ffmpeg; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

