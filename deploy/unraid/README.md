# Unraid template

`hikvision-dashboard.xml` is an Unraid container template for the single image
published at `ghcr.io/tylerwest/hikvision-dashboard`. It declares the four
published ports, the `/data` appdata path, and the two per-site settings
(`PUID`/`PGID` and `WEBRTC_CANDIDATES`). Everything else uses the image defaults;
add an override only for an unusual deployment (see
[Configuration](../../README.md#configuration) in the main README).

## Install

1. Copy this file to
   `/boot/config/plugins/dockerMan/templates-user/hikvision-dashboard.xml`.
2. Open **Docker -> Add Container**, select the `hikvision-dashboard` template,
   confirm the ports and appdata path, then apply.
3. Unraid pulls the image from GHCR.

If the GHCR package is private, run `docker login ghcr.io` on the Unraid host
first.

## Notes

- `Repository` is `ghcr.io/tylerwest/hikvision-dashboard:latest`; Unraid's
  update check pulls a newer image when the tag moves.
- To pin a release, replace `:latest` with a version tag such as `:0.1.0` or a
  digest.
- The template exposes no NVR address or password. The first-run wizard stores
  them in `/data/config.json`.
- Keep `/data` on a persistent appdata path and treat it as a secret; it holds
  the NVR password and credential-bearing stream URLs.
- Port `1984` is unauthenticated. Keep it on the trusted LAN.
- Optional: `HEALTH_POLL_SECONDS` (default `0`, on demand only) — set it to
  `10` or more to keep checking device health in the background while no
  browser is open. Each poll spends requests on the NVR.
- Optional: `GO2RTC_LOG_LEVEL` (unset) — e.g. `debug` for more go2rtc detail.
  It rewrites `log.level` in `/data/go2rtc.yaml` and sticks until changed.
- Leave `LOG_DIR` at its default (`/data/logs`); the service logs live there
  under `/data` and survive container recreates.
- The container healthcheck checks all three processes (API `/healthz`, web
  `/login`, go2rtc `/api/streams`) every 30s after a 90s start period; three
  consecutive failures mark the container unhealthy. It never authenticates to
  the NVR. Operator readiness is `GET /readyz` on the internal API: 200 when
  the NVR is reachable, 503 (`device_unreachable`, `device_locked`, or
  `setup_required`) otherwise. A green container can therefore coexist with a
  503 readiness result.
