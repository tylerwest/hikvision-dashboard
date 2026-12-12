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

- **Live view** over WebRTC, with MSE and HLS fallback; sub-stream grid tiles and
  main-stream fullscreen.
- **Playback and export** from the device archive, with a calendar, timeline
  previews, transport controls, snapshots, and MP4 downloads.
- **System pages** for identity, time and NTP, network, storage, channels, users,
  warnings, and scheduled tasks.
- **Safe settings changes** with read-back and an audit record for every device
  write.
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
- Ports `3001`, `1984`, and `8555` TCP/UDP, reachable by the browser.
- A persistent `/data` volume. It holds the NVR password, session secret, audit
  log, service logs, go2rtc config, and exports, so treat it as a secret and
  back it up.
- No environment variables are required. Optional overrides are listed in the
  [deployment guide](deploy/unraid/README.md).

## How it works

The single container runs three processes under s6-overlay: the Next.js web app,
a Fastify API, and go2rtc. s6-overlay is PID 1, restarts a failed service with
backoff, and stops the container cleanly. Each process retries its own
dependencies, so start order is not significant. The API talks to the NVR with
HTTP Digest, normalizes ISAPI data, and keeps device credentials away from the
browser. Live video is registered with go2rtc on demand; the browser connects to
WebRTC or falls back to MSE/HLS.

## Development

Requires Node 22+ for the workspace and pnpm 12 (`npm install -g pnpm@12`); the
container image ships Node 26.

```bash
pnpm install
cp .env.example .env   # set SESSION_SECRET and NVR_*
pnpm dev
```

The dashboard runs at `http://localhost:3001` and the API at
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

