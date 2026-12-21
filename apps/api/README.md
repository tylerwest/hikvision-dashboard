# API

Fastify service that authenticates to the NVR with HTTP Digest, parses ISAPI XML,
maps device errors, exposes a normalized health document, owns the dashboard
session, serves channel/stream metadata, snapshot proxies, recording
search, playback source registration, MP4 export jobs, read-only system data,
and audited admin writes. It also registers go2rtc sources.
Device credentials stay in the API process and are sent to go2rtc only when
registering streams; the browser never receives them.

## Install

From the repository root:

```bash
pnpm install
```

## Deployment model

This build talks to exactly one NVR and has exactly one account. Every signed-in
request is that account. Device features the NVR lacks are permanently out of
scope, not future work.

The supported deployment is the single root `Dockerfile` container, published as
`ghcr.io/tylerwest/hikvision-dashboard`. That image requires no environment
variables: the setup wizard writes the NVR connection to `/data/config.json`,
and `SESSION_SECRET` is generated into `/data`.

s6-overlay supervises the API together with the web app and go2rtc. The API
syncs go2rtc streams immediately, retries failures with backoff, and then
refreshes every five minutes, so neither a cold go2rtc nor an offline NVR can
stop the process from starting.

## Environment

Copy the example file and set the device credentials:

```bash
cp .env.example .env
```

The container image needs no NVR environment values. A fresh `/data` volume
starts in setup mode on `/setup`; saving validates the credential and writes
`/data/config.json`. `SESSION_SECRET` is generated once into
`/data/session-secret`. For a host `pnpm` run, set `NVR_HOST`, `NVR_USER`,
`NVR_PASS`, and a `SESSION_SECRET`; use a random value, for example:

```bash
openssl rand -hex 32
```

`.env` is gitignored. Never commit it or captured XML from the device.

`COOKIE_SECURE` defaults to `false` because the supported deployment is plain
HTTP on a trusted LAN. A `Secure` session cookie would be discarded by browsers
at any address other than localhost, so only set it to `true` behind an
HTTPS-terminating proxy.

`LOGIN_IP_LIMIT` (default `5`) caps login attempts per client IP per minute.
Keep the default in real deployments: the NVR locks its account after repeated
failed authentications, so the limiter is the dashboard's first line of
defence. The Playwright config raises it to `20` for the test API only; the
suite itself performs at most four device authentications per run (see the
login budget in `apps/web/README.md`).

### ffmpeg dependency

The API shells out to **ffmpeg**; the web app does not. Browsers cannot play
the raw H.264 RTSP streams or the device's proprietary `IMKH` container, so
ffmpeg is therefore a required runtime remux/transcode/extract component, not
a test-only tool. It is needed for:

- **Exports** (`jobs/ffmpeg.ts`): remux the downloaded `IMKH` segment into
  MP4 with `-c copy`, retrying once with `libx264`/AAC when the device
  profile cannot be stream-copied, and parse `-progress` output for job
  status. Exports never open a recorded RTSP stream.
- **Browser playback bridge** (`jobs/playback-media.ts`): download the segment
  over `ContentMgmt/download` (`IMKH`) and remux it to fragmented MP4 for MSE.
- **Playback snapshots** (`FfmpegFrameExtractor`): decode one frame from the
  recorded RTSP stream at the requested time and pipe it out as MJPEG/JPEG.
  Browser playback never opens that slot, so a snapshot does not queue behind
  playback; a running export does not block it.
- **Timeline previews** (`jobs/thumbnail-index.ts`): download the segment
  over `ContentMgmt/download` (`IMKH`) and decode one I-frame per 10 s from
  the download while a background pass runs. Passes never use the recorded
  RTSP slot.
- **Diagnostics only:** `ffprobe` is used by the acceptance checks and manual
  verification, not by the running API. `FFPROBE_PATH` is reserved config.

Without ffmpeg, live view still works but exports fail at runtime, browser
playback cannot start, and playback snapshots return `502 snapshot_unavailable`.
Set `FFMPEG_PATH` to an absolute binary when `ffmpeg` is not on `PATH`; it
defaults to `ffmpeg`. Inside the API image it is `/usr/bin/ffmpeg`.

`THUMBNAIL_DIR` (default `./.data/thumbnails`) holds the timeline preview cache:
one 192 px JPEG per 10 s per recorded segment plus a manifest. A background
scheduler builds them after a segment is finalized; nothing in a request starts
a pass. `THUMBNAIL_POLL_SECONDS` (default `300`, min `60`) sets how often the
device is checked for new finalized segments. Preview retention is the
operator setting under **System → Configuration → Timeline previews** (default
`1` day, range `1`–`30`), saved to `/data/config.json` and applied without a
restart: the scheduler deletes older previews on the device clock and stops
discovering beyond that window.
`THUMBNAIL_CACHE_BYTES` (default 4 GiB, `0` disables the cap) is a safety bound
for the preview directory. The retention window is the primary bound: with a
trusted device clock the cap never evicts a segment inside the window, so it
cannot shorten it. Pruning requires a device clock that agrees with the newest
segment; without one nothing is deleted rather than guessing from the server
clock (which may be in another timezone). The oldest whole segment directory is
evicted first when the cap applies, so previews and their cached playback file
are always removed together; crash residue without a manifest is removed at
start-up. A cached segment is roughly 1 GiB per 40 minutes per channel, so size
`/data` for the window (tens of GiB per day per channel). The root image bakes
`THUMBNAIL_DIR=/data/thumbnails`.

`EXPORT_DIR` (default `./.data/exports`) holds temporary `.imkh` files and
completed MP4s. The root image bakes `EXPORT_DIR=/data/exports`; do not pass the
repository `.env` with `--env-file` to the container, because its host-relative
`EXPORT_DIR` overrides the image and exports fail with `EACCES`. `EXPORT_MAX_MINUTES` (default `60`), `EXPORT_MAX_BYTES`
(default 5 GiB), and `EXPORT_TTL_MS` (default 1 hour) bound the queue. There is
no concurrency setting: this NVR supports one export at a time.

#### Running in a container

The supported deployment is one container built from the repository-root
`Dockerfile`, which bundles this API, the web app, ffmpeg, and go2rtc.
`apps/api/Dockerfile` remains the API-only image used for the ffmpeg runtime
probe below; it is not the deployment artifact. In both images, ffmpeg belongs
**in the API image**, not on the Docker host:

- `apps/api/Dockerfile` installs Debian's ffmpeg at build time and bakes
  `FFMPEG_PATH=/usr/bin/ffmpeg` into the runtime stage. A host binary mounted
  into the container is architecture-dependent and is not a substitute.
- ffmpeg is installed unpinned from Debian trixie apt (currently 7.1.6), so
  the version can move with the base image; record `ffmpeg -version` in the
  deployment notes. Recorded-slot-busy detection (playback and snapshots)
  tolerates both 5.x and 7.x ffmpeg stderr shapes.
- Mount a writable volume for `EXPORT_DIR`. Every export downloads a temp
  `IMKH` segment before writing the output MP4, so size the volume for the
  segment and the output plus headroom.
- Run the API as a non-root user that owns that volume, and do not bake `.env`
  into the image. The container keeps the NVR settings in
  `/data/config.json`; `CONFIG_PATH` only changes that location.
- Use `GET /healthz` for the container healthcheck. It never contacts the NVR.
  Do **not** probe `/api/health` from a healthcheck: that path fans out to the
  device, and the NVR locks its account after repeated failed or excessive
  logins.
- `GET /readyz` is operator readiness, not liveness. It returns 200 when the
  device document is reachable and 503 (`device_unreachable`, `device_locked`,
  or `setup_required`) otherwise. A container can be healthy while `/readyz` is
  503; that is the intended split.
- Keep one API replica. Sessions, the nonce cache, and the export queue are
  in-memory, and this device does not tolerate concurrent exporters.

The credential-bearing playback URL is passed to ffmpeg as a process argument.
Do not run the API with a shared PID namespace or any process-argument audit
logging, and keep `EXPORT_DIR` private.

## Observability

Logs are structured JSON (Pino) with a `component` field (`health`, `isapi`,
`go2rtc`, `live`, `playback-media`, `ffmpeg`, `exports`, `thumbnails`,
`device-auth`) and a UUID request id. Steady-state polls stay quiet; state
changes log once: device degraded/recovered (with per-endpoint failure codes
and consecutive counts), reboot detection from uptime drops, clock/storage
health flips, account lock set/cleared, channel online/offline flips, media
reachability, and go2rtc streams left with consumers but no producer.
Slow ISAPI requests, timeouts, network failures (OS cause code only), Digest
retries, and lock transitions log at `warn` even at the default
`LOG_LEVEL=info`; every dispatch also logs at `debug` with queue wait/depth.
The recorded slot announces itself in the logs: playback first-frame and
retry summaries and fast-failing snapshots while playback holds the slot.
Export jobs log start/finish/failure with channel and range.

s6 writes each service log to `$LOG_DIR/<service>/current` on the data volume
(container default `/data/logs`, five 10 MB files per service) and mirrors it
to `docker logs`, so logs survive container recreates. The supervisor logs
every service exit with code, signal, uptime, and restart count to
`$LOG_DIR/supervisor.log`, size-capped: it is truncated before the next append
once it passes 1 MB.

- `HEALTH_POLL_SECONDS` (default `0` = on demand only; otherwise `10` or
  more): server-side health poll interval. Non-zero observes and logs
  transitions while no browser is open, at the cost of one read-only ISAPI
  fan-out per interval.
- `GO2RTC_LOG_LEVEL` (container env, unset by default): sets go2rtc's
  `log.level` in `/data/go2rtc.yaml` at start (`trace|debug|info|warn|error`).
  Unset leaves a hand-edited level untouched.
- `LOG_LEVEL=debug`: per-request ISAPI/go2rtc dispatch detail. Expect volume;
  the 50 MB per-service cap rolls oldest first.

`/api/system/diagnostics` (GET, or POST for device logs) downloads one JSON bundle for troubleshooting:
current health, the transition ring, endpoint failure counts, go2rtc
producer/consumer counts (never source URLs), device-busy-for-background-work
and thumbnail state, browser-reported events, runtime/ffmpeg facts, `/data`
sizes, and credential-scrubbed log tails. `POST /api/client-events` (session + CSRF,
rate-limited) receives browser player/page events that the server cannot
observe itself. Diagnostics device logs are opt-in with a POST body
`{ deviceLogs: true }`; log tails can be dropped with `?logs=0`.

```bash
docker logs --since 2h --timestamps <container> 2>&1 | grep -E '"level":(40|50)|device\\.|media\\.|channel\\.'
docker exec <container> sh -c 'for s in api web go2rtc; do echo "== $s"; tail -n 200 /data/logs/$s/current; done'
```

Container healthcheck failures are recorded by Docker (`docker inspect`), not
in app logs. Cap Docker's own log driver (`--log-opt max-size=10m
--log-opt max-file=5`) if the daemon's json-file logs grow past the s6 copy.

## Run

```bash
pnpm --filter api dev
```

The API listens on `http://localhost:3000` (`PORT` overrides). The Next.js app
runs on `http://localhost:3001` via `pnpm --filter web dev`; `pnpm dev` starts
both. The web app rewrites `/api/*` to the API (`API_ORIGIN`, default
`http://localhost:3000`) so the browser stays on one origin.

## Endpoints

| Route                                 | Auth                          | Purpose                                                                  |
| ------------------------------------- | ----------------------------- | ------------------------------------------------------------------------ |
| `GET /healthz`                        | public                        | Liveness. Returns `ok` without touching the NVR.                         |
| `GET /readyz`                         | public                        | Readiness. 200 when the NVR is reachable, 503 when not.                  |
| `GET /api/setup`                      | public                        | Whether first-run setup is required.                                     |
| `POST /api/setup`                     | public*                       | First-run save; disabled once a valid config exists.                     |
| `POST /api/setup/test`                | public*                       | Test first-run credentials without writing.                              |
| `GET /api/config`                     | session                       | Stored NVR settings and read-only deployment facts.                      |
| `POST /api/config/test`               | session+CSRF                  | Test edited connection settings without saving.                          |
| `PUT /api/config`                     | session+CSRF                  | Validate, save, clear media sources, and restart the API.                |
| `POST /api/session`                   | public                        | Validate credentials and create the session.                             |
| `GET /api/session`                    | session                       | Current user, CSRF token, and absolute expiry.                           |
| `DELETE /api/session`                 | session+CSRF                  | Destroy the session and clear `sid`/`_csrf`.                             |
| `GET /api/health`                     | session                       | Aggregated device, clock, storage, channel, and media state.             |
| `GET /api/channels`                   | session                       | Channels with source IP, stream names/params, and state.                 |
| `GET /api/system/info`                | session                       | Device identity, serial/MAC, uptime, CPU, and memory.                    |
| `GET /api/system/time`                | session                       | Device time, skew, mode, and NTP servers.                                |
| `GET /api/system/network`             | session                       | IP/mask/gateway, DNS servers, MAC address, and UPnP state.               |
| `GET /api/system/storage`             | session                       | HDD status, capacity, used/free, SMART, work mode.                       |
| `GET /api/system/users`               | session                       | Device user list.                                                        |
| `GET /api/system/logs`                | session                       | Paged device log filtered by major/minor type and time range.            |
| `GET /api/system/logs/export`         | session                       | The same filter as a CSV download, capped at 1,000 entries.              |
| `GET /api/warnings`                   | session                       | Derived warnings; 503 `warnings_unavailable` when unreadable.            |
| `GET                                  | POST /api/system/diagnostics` | session                                                                  | Troubleshooting bundle; POST body `{deviceLogs:true}` adds device logs. |
| `POST /api/client-events`             | session+CSRF                  | Browser player/page events, scrubbed and rate-limited.                   |
| `GET /api/streams`                    | session                       | Public go2rtc base URL and WHEP/MSE paths.                               |
| `GET /api/channels/:id/snapshot`      | session                       | Proxied ISAPI JPEG snapshot.                                             |
| `GET /api/recordings/days`            | session                       | Recording days for a channel/month (`dailyDistribution`).                |
| `GET /api/recordings`                 | session                       | Recording search with pagination and ±1 day clock window.                |
| `GET /api/recordings/snapshot`        | session                       | JPEG extracted at a recording timestamp.                                 |
| `GET /api/recordings/thumbnail`       | session                       | Cached preview JPEG at a time, with `X-Thumbnail-Time`.                  |
| `GET /api/scheduled-tasks`            | session                       | Background preview task, queue, and storage summary.                     |
| `POST /api/playback`                  | session+CSRF                  | Open a recorded-playback session.                                        |
| `GET /api/playback/:stream/media`     | session                       | Fragmented MP4 for MSE, remuxed from the `IMKH` download.                |
| `DELETE /api/playback/:stream`        | session+CSRF                  | Remove a playback source.                                                |
| `POST /api/exports`                   | session+CSRF                  | Queue an MP4 export job.                                                 |
| `GET /api/exports`                    | session                       | List export jobs.                                                        |
| `GET /api/exports/:id`                | session                       | Job status and progress.                                                 |
| `GET /api/exports/:id/download`       | session                       | Download the completed `video/mp4`.                                      |
| `GET /api/editors/:channel/:kind`     | admin                         | Read a motion/privacy/line/field/OSD editor document.                    |
| `PUT /api/editors/:channel/:kind`     | admin+CSRF                    | Validate, write, and verify an editor document.                          |
| `PUT /api/channels/:id`               | admin+CSRF                    | Rename a proxy channel (full document, verified).                        |
| `PUT /api/channels/:id/streams/:kind` | admin+CSRF                    | Change resolution/bitrate/fps for main or sub.                           |
| `GET /api/channels/:id/plan`          | admin                         | Seven-day recording plan for a channel's track.                          |
| `PUT /api/channels/:id/plan`          | admin+CSRF                    | Write and verify all seven recording days.                               |
| `GET /api/recordings/tracks/:id/plan` | admin                         | Same plan addressed by device track id.                                  |
| `PUT /api/recordings/tracks/:id/plan` | admin+CSRF                    | Same plan addressed by device track id.                                  |
| `PUT /api/system/time/zone`           | admin+CSRF                    | Write a firmware time-zone token and verify the read-back.               |
| `PUT /api/system/time/ntp`            | admin+CSRF                    | Save NTP server 1 and switch the device to NTP mode.                     |
| `POST /api/system/time/ntp/check`     | admin+CSRF                    | UDP-probe the NTP server and report its offset/stratum.                  |
| `GET /api/system/timezones`           | session                       | IANA time zones with their firmware tokens for the editor.               |
| `PUT /api/system/network/upnp`        | admin+CSRF                    | Enable or disable UPnP while preserving port mappings.                   |
| `POST /api/system/reboot`             | admin+CSRF                    | Restart device (audited; confirmed / dropped-unconfirmed / refused-502). |
| `GET /api/audit`                      | admin                         | Paged write-attempt log with a change summary; no bodies.                |
| `GET /api/events`                     | session                       | Polled recent recordings; `minutes` selects the window.                  |

`*` The setup write/test endpoints are public only while no valid
`/data/config.json` exists; once configured they return `409
already_configured`. Setup and configuration saves never echo or log the NVR
password.

Every other `/api/*` request without a valid `sid` cookie returns
`401 { "error": "unauthenticated" }`.

### Login, session, and logout

```bash
# 1. Log in. The cookie jar holds only the opaque sid.
curl -i -c cookies.txt -X POST http://localhost:3000/api/session \
  -H 'content-type: application/json' \
  -d "{\"username\":\"$NVR_USER\",\"password\":\"$NVR_PASS\"}"

# 2. Read the user and CSRF token.
curl -s -b cookies.txt http://localhost:3000/api/session | jq .

# 3. Mutations require the token from step 2.
curl -i -b cookies.txt -X DELETE http://localhost:3000/api/session \
  -H "x-csrf-token: $CSRF_TOKEN"
```

The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and sliding for 8 hours.
`Secure` is opt-in through `COOKIE_SECURE=true`; the default is `false` so a
plain-HTTP LAN deployment keeps its session. The server enforces an 8-hour idle
and 24-hour absolute lifetime. Sessions are in-memory; a restart logs the admin
out. This deployment is deliberately single-instance.

Login is limited to 5 attempts/minute/IP and 10 failed attempts/15 minutes per
username, with a 300 ms delay on failure. A locked device account is reported as
`423 device_locked` with `Retry-After` (observed lock window: 1800 s) and appears
as `health.accountLock`; bad credentials still return the same
`401 { "error": "invalid_credentials" }`. Never auto-retry a lock. Sessions are
in-memory with an 8-hour idle and 24-hour absolute lifetime, and
`GET /api/session` reports the effective expiry.

`GET /api/health` returns:

```json
{
  "degraded": false,
  "checkedAt": "2026-11-09T14:00:00.000Z",
  "device": { "model": "<device-model>", "firmware": "<firmware-version>", "deviceType": "IPC" },
  "clock": {
    "deviceTime": "2026-12-03T11:50:40-07:00",
    "serverTime": "...",
    "skewSeconds": 0,
    "ok": true
  },
  "storage": {
    "status": "ok",
    "workMode": "quota",
    "rolling": true,
    "capacityMb": 953869,
    "freeMb": 0,
    "usedMb": 953869,
    "ok": true
  },
  "channels": [{ "id": 1, "name": "Front Door", "online": true, "main": 101, "sub": 102 }],
  "media": { "reachable": true, "checkedAt": "2026-11-09T14:00:00.000Z" },
  "warnings": []
}
```

The media probe is a short go2rtc request; a dead media plane sets
`media.reachable: false` but leaves `degraded` untouched. `media` is `null` only
when no probe is configured.

The health call fans out to the ISAPI endpoints with a 5 s timeout per request
and a 10 s result cache. `IsapiClient` serializes requests over one keep-alive
connection because this firmware binds a Digest nonce to the connection that
received it, so "parallel" fan-out is bounded but sequential. Export and
thumbnail downloads use a second `IsapiClient` with a two-socket pool, so
they do not queue behind health/searches on the serialized connection. A
playing segment does not block an export download or a playback snapshot:
browser playback uses the download path, not the recorded RTSP slot.
HTTP 200 is returned with `degraded: true` and `device: null` when the NVR is
unreachable. Individual endpoint failures become entries in `warnings`; they do
not fail the request. `clock.ok` is false when `|skewSeconds| > 120`;
`storage.ok` is false when any disk is not `ok`, or when free space is zero and
the work mode is not the confirmed rolling `quota` mode.

## Live view

- `GET /api/channels` maps online proxy channels to `chN_main` / `chN_sub`,
  returns all channels, and caches metadata for 10 s.
- `GET /api/streams` returns the public media base and WHEP/MSE paths;
  credentials stay server-side.
- `GET /api/channels/:id/snapshot` proxies the device picture endpoint with a
  private 2 s cache and returns 404 for unknown or offline channels.
- `LiveStreamsService` registers and removes go2rtc streams idempotently at
  startup and every 5 minutes. Source URLs are never logged. Registration is
  always present, but go2rtc connects each RTSP producer only while a
  consumer is watching and drops it after the last consumer leaves, so live
  view pulls on the device only during viewing.
- A sync that finds **no online channels** keeps the existing managed streams
  and retries on the short backoff instead of the 5-minute interval. This is
  deliberate: at boot the NVR can still be restarting, and pruning on an empty
  channel list blanks live view until the next tick. Only a non-empty channel
  list may remove streams for channels that are genuinely gone. See the
  regression tests in `test/live.test.ts` and `test/channels.test.ts`.
- **The NVR can reboot at any time.** go2rtc keeps the RTSP producer socket
  open across that reboot, so viewers freeze on the last frame with no error.
  When `/api/health` sees the device go from degraded back to healthy,
  `HealthService` calls `LiveStreamsService.reconnect()`, which deletes and
  re-registers every managed source so go2rtc dials again. Names the device is
  not reporting yet are left alone; the five-minute sync still prunes channels
  that are genuinely gone. Regression tests: `test/health.test.ts`
  ("signals device recovery once") and `test/channels.test.ts`
  ("restartStreams deletes and re-adds").
- The browser player watches its own playhead: a live tile whose `currentTime`
  stops advancing for 10 s reconnects through the normal backoff instead of
  showing Live over a frozen frame, and the first healthy health poll after a
  degraded one retries every tile that had given up. See
  `apps/web/hooks/use-live-player.ts` and `test/live-behavior.spec.ts`.
- The go2rtc deployment, pinned version, and stream naming are defined in the
  container configuration.

The live view routes are verified against the reference NVR.

## Read-only system

- `SystemService` reads `/ISAPI/System/deviceInfo`, `/status`, `/time`,
  `/Network/interfaces`, `/Network/UPnP`, `/ContentMgmt/Storage`, each disk's
  `SMARTTest/status`, and `/Security/users`. Each section has its own 20 s cache
  and in-flight deduplication; `invalidate()` clears all sections.
- Parsers are tolerant: missing XML fields become `null`, and a failed status or
  UPnP read does not fail the whole response. Transport failures still return
  `502` so the UI can show a degraded page.
- ISAPI XML is parsed with `parseTagValue: false`, so numeric-looking IDs stay
  strings. HTTP 200 is not success: always check `ResponseStatus.statusCode` and
  `subStatusCode`.
- `GET /api/channels` now includes `sourceIp` and main/sub `streamParams`
  (codec, resolution, bitrate, frame rate) from
  `/ISAPI/Streaming/channels/{id}`. The stream-detail cache is 30 s, separate
  from the 10 s online-status cache.
- `GET /api/system/users` returns the device user list.
- `GET /api/system/logs` queries the device's own log (`logSearch`) the way the
  stock UI does: a `metaId` prefix (`log.std-cgi.com`, `.../Alarm`,
  `.../Alarm/motionStart`) selects the major and minor type. The firmware
  spells Information `Infomation`; tokens are validated against
  `[A-Za-z0-9]+` before they reach the XML. Timestamps are device wall-clock
  labelled `Z`, so the API never converts zones: it passes the requested
  `start`/`end` through and returns `StartDateTime` verbatim. This firmware
  ignores the correctly spelled cursor, so paging uses
  `searchResultPostion` (sic) and a page size below the firmware's 64-entry
  cap; a short page means the end. The device returns oldest first and never
  reports a total, so the API probes offsets to find the end and returns
  entries most recent first. `GET /api/system/logs/export` follows the same
  filters and order, stops at the newest 1,000 rows, and labels major/minor
  tokens for a spreadsheet. See `test/logs.test.ts` and
  `test/log-routes.test.ts`.
- `GET /api/warnings` is a pure projection of health plus system reads. It emits
  missing NTP server, clock skew, rolling-storage, UPnP, media-plane, and
  offline-channel warnings, each with a `href` the UI can link to. A successful
  read returns 200 `{warnings, incomplete, unavailable}` with
  `Cache-Control: private, max-age=10`: `unavailable` names the route-level
  failed probes in the fixed source order `health`, `network`, `time`, and
  `incomplete` is true when any route probe failed **or** the fulfilled health
  document itself reports failed device probes (`health.warnings` non-empty —
  a single failed probe degrades the health read at 200 instead of rejecting,
  so `incomplete` can be true with `unavailable: []`), so a partial list is
  never presented as complete. When all three probes fail it returns 503
  `{error: 'warnings_unavailable', message: 'The dashboard could not read device warnings.'}`
  with `Cache-Control: no-store`.
- The read-only routes are `GET`; the audited writes are described below.

The reference firmware reports `workMode=quota` and `freeSpace=0` with a valid
capacity, so `SystemStorage` carries `workMode`, `rolling`, and `freeKnown`.
`usedMb` is capacity minus reported free space. A healthy rolling (`quota`)
volume with no reported free space is treated as full-but-overwriting, not
unhealthy; unknown or non-rolling modes keep the free-space warning. The UI
shows the exact MB value and the scaled GB/TB value. This firmware has no
readable HTTPS-state endpoint, so the Network page does not show HTTPS state.
`SystemNetwork` also carries the interface's `PrimaryDNS`/`SecondaryDNS` values;
the firmware reports `0.0.0.0` when it has none.

## Safe writes and drawing editors

Every write uses one pipeline in `src/write/`:

1. `GET` the full device document (`auditedWrite`).
2. Hash it and compare with the optional `expectedHash` from the browser; a
   mismatch returns `409 { error: "write_conflict" }` and nothing is written.
3. Mutate only the allowed fields (unknown fields are preserved) and `PUT` the
   full document once — there are no automatic retries.
4. `GET` again and verify semantically; a mismatch returns `502
write_verification_failed` and the UI rolls back.
5. Record the attempt in the audit log, success or failure.

`src/write/admin.ts` requires a signed-in session on every write route before
body parsing. `requireAdmin` also gates the editor reads, the recording plan,
and the audit log.

- **Time zone** — `GET /api/system/timezones` returns the IANA list
  (`America/Edmonton`, `Europe/Paris`, ...) with the POSIX token the firmware
  stores. `PUT /api/system/time/zone` accepts one of those tokens, preserves the
  full `<Time>` document, and verifies the read-back zone and local-time offset.
  There is no manual clock write; NTP is the only clock-setting path.
- **UPnP** — `PUT /api/system/network/upnp` reads the full UPnP document, sets
  only `<enabled>`, preserves port mappings and unknown fields, and verifies the
  read-back.
- **NTP** — `PUT /api/system/time/ntp` writes `/ISAPI/System/time/ntpServers/1`
  (`hostName`, `portNo`, derived `hostname`/`ipaddress`) and switches
  `<timeMode>` to `NTP`, auditing both writes. If the slot has no document yet,
  the write starts from a minimal `<NTPServer>` and still reads back for
  verification. `POST /api/system/time/ntp/check` sends a real UDP NTP query
  (3 s timeout) from the API host and rejects unsynchronized servers.
  `NTP_SERVER`/`NTP_PORT` only supply the suggested default; the admin still
  saves it.
- **Channel name** — `PUT /api/channels/:id` changes only
  `InputProxyChannel.name` and verifies it. This firmware accepts a rename for
  an offline proxy channel but ignores it; verification catches that and returns
  an error instead of a false success.
- **Streams** — `PUT /api/channels/:id/streams/:kind` changes resolution,
  bitrate, and frame rate inside the existing encoding profile, then verifies
  the four values. Allowed resolutions are 2560×1440, 1920×1080, 1280×720, and
  640×480; bitrate 32–8192 kbps; fps 1–25.
- **Recording plan** — `GET|PUT /api/channels/:id/plan` resolves the device
  track from the channel's first stream id. The writer preserves the schedule
  block structure and every unedited `ScheduleAction` field, and verifies all
  seven days.
- **Editors** — `GET|PUT /api/editors/:channel/:kind` for `motion`, `privacy`,
  `line`, `field`, and `osd`. Draft shapes are validated against the current
  device document: point counts and bounds use the device's own coordinate scale
  (`normalizedScreenSize` or `0..1000`), never a hardcoded scale. The motion
  grid accepts the device's row-padded hex map: `rows * ceil(columns / 4)`
  characters (108 for 18×22, not 99). The OSD draft carries `textOverlays`,
  `dateTime`, and `channelName`; system-overlay Y is floored to the device's
  32-pixel text row so the verified read-back matches the request.

`src/audit/store.ts` keeps an in-process append-only log (JSONL) with id,
timestamp, user, action, target, a bounded change summary, request/after
SHA-256, HTTP status/sub-status, result, and error code/message. Credential-like
keys are redacted and values truncated. Request bodies and credentials are never
stored. `GET /api/audit?limit=&offset=` pages the newest-first log for admins,
reading only a bounded tail (about 2,000 lines) and reporting the real `total`
alongside the shown count. One rotated file (`audit.jsonl.1`) is kept.
`src/audit/lifecycle.ts` also records `app.restart` when the configured API
starts and `device.restart` when the health poll sees the NVR's uptime drop.
Both are fire-and-forget: a failed write is logged and never blocks boot or
health.

Tests: `pnpm --filter api test` covers conflict, validation, permission, audit,
and every write/editor family against a fake ISAPI device.

## Events and playback

- **Events** — this firmware has no usable `alertStream`. `/api/events?minutes=`
  searches a selectable 5/15/60-minute window (default 15), de-duplicates by
  playback URI, and anchors the window to `health.clock.deviceTime` so archive
  timestamps align with the device. Each item carries a `source` derived from the archive
  metadata: `continuous`, `motion`, `alarm`, `manual`, or `unknown`. It is polled
  data with about 15 s of latency, never real-time push.
- **Playback** — one source at a time. A second `POST /api/playback` for a
  different source while one is open returns `capacity_reached`;
  `DELETE /api/playback/:stream` frees it. Re-opening the same source (a page
  reload on the same segment) replaces its own session. The Playback pane uses
  one main player and no multi-channel tiles.

Health carries no capability flags; snapshots are always available.

## Playback and export

### Recording search

- `POST /ISAPI/ContentMgmt/record/tracks/{100*channel+1}/dailyDistribution`
  paints the calendar. `GET /api/recordings/days` returns
  `{ days: number[], recordType }` and caches for 30 s.
- `POST /ISAPI/ContentMgmt/search` uses the protocol's misspelled
  `searchResultPostion`, follows `responseStatusStrg=MORE` in 40-result pages,
  deduplicates by `playbackUri`, and caps at 2,000 results.
- Every search expands its window by ±1 day because the device clock can drift from the server. The expanded window is returned in the response.
- Items are normalized to
  `{ channel, trackId, start, end, codec, playbackUri, name, size }`.
- The device archive rotates. Do not hardcode the research fixture date; use
  `health.clock.deviceTime` to pick the month.

### Playback sources

- `POST /api/playback` accepts
  `{ channel, start, end, segmentStart?, playbackUri? }`, opens
  `pb_<channel>_<startEpoch>` for the bridge, and returns only the stream name
  and window. It does not touch go2rtc or the device; the media route opens the
  download when the browser starts playing. `segmentStart` is the start
  of the recording containing `start`; the API rejects a value after `start`,
  outside the recording, or more than a day earlier.
- Old playback sessions for the same channel are dropped before a seek.
  `DELETE` removes the session; shutdown calls `stopAll()`. (Upgrading from
  a build that registered `pb_*` go2rtc sources leaves those names in
  `/data/go2rtc.yaml` forever; they are lazy and have no consumers, so they
  are harmless — delete them by hand if they bother you.)
- The browser plays `GET /api/playback/:stream/media`, not a go2rtc output.
  When the segment is cached by a preview pass, that route remuxes the local
  `segment.imkh` and never contacts the device; otherwise it downloads the
  segment with `POST /ISAPI/ContentMgmt/download` (keeping the search URI's
  `name`/`size` pair) and remuxes the `IMKH` stream to fragmented MP4, one
  session at a time. The recorded RTSP `tracks` playback engine is not used:
  repeated opens wedge the firmware and the NVR watchdog reboots it. Live
  streams are unaffected, and the single recorded RTSP slot is only used by
  snapshots.
- **Seeking a device segment** pipes the download from the segment head and
  lets ffmpeg discard to the requested offset, so it costs about `offset / 40`
  (a mid-segment 20 min jump takes ~30 s at the device's ~18 MB/s egress).
  **Seeking a cached segment** seeks the local file before ffmpeg reads it, so
  any offset opens in roughly the same time (~0.3 s measured at the start,
  middle, and 97% of a 38 min segment). Positions inside the already-buffered
  MSE range seek locally in the browser instead.
- `GET /api/recordings/snapshot?channel=&at=&end=&playbackUri=` extracts a JPEG
  with ffmpeg from the recorded RTSP stream at `at`; `playbackUri` contributes
  only the track path. Playback does not hold that slot, so a snapshot runs
  during playback; a running export does not block it either.
- **Timeline previews** are built by a background scheduler
  (`jobs/thumbnail-scheduler.ts`), not by a hover or playback request. Every
  `THUMBNAIL_POLL_SECONDS` it searches the last configured retention days for
  segments that are finalized (end at least two minutes behind the device
  clock, or a newer segment exists) and not already complete. Retention is
  saved as `thumbnails.retentionDays` in `/data/config.json`; `PUT
/api/config/thumbnails` changes it in place, and the scheduler prunes and
  re-searches immediately. Each pass is one sequential `IMKH` download
  (`jobs/thumbnail-index.ts`, `ContentMgmt/download` piped into ffmpeg) that
  keeps one I-frame per 10 s with its source PTS. Only indexed frames are
  served, with their own time; a miss is `404 thumbnail_unavailable`, never a
  neighbouring frame. Downloads do not use the recorded slot, so passes are
  gated as resource policy instead: one pass at a time, started only when the
  device is idle for background work (no playback, no live consumers, no
  running export, no snapshot), and cancelled when playback, an export,
  or a live viewer appears (a new live setup is rejected while a download
  is open, so a waiting tile also pauses previews). A cancelled pass
  resumes from its partial manifest. Preview
  downloads are paced to at most `backgroundPercent`% of
  `maxMbPerSecond` MB/s total bandwidth (defaults: 70% of 18 MB/s, the
  measured NVR egress ceiling), saved as `bandwidth` in
  `/data/config.json`; `PUT /api/config/bandwidth` changes both in place,
  applying from the next pass. The dashboard's inbound rate is sampled
  from container network counters only (`GET /api/system/throughput`,
  pollable every 2 s without contacting the NVR) and shown in the footer
  status bar.
  `GET /api/scheduled-tasks` exposes the active pass, waiting queue, last
  result, `recordedActive` (device busy for background work: playback,
  snapshot, export, or live consumers), retention, and stored bytes for the
  System → Tasks page. `POST /api/scheduled-tasks/pause` and `/resume` control
  it from that page. Both only read or change in-memory scheduler state. The
  scheduler starts with the container and runs discovery once the device is
  idle for background work; it can be paused from the Tasks page.

### Export jobs

`POST /api/exports` accepts
`{ channel, start, end, format: "mp4", playbackUri? }` and returns
`202 { id, status: "queued" }`. Jobs move
`queued → running → succeeded | failed | canceled`.

- One job at a time; overlapping intervals return `409`.
- Duration is capped at 60 minutes and output at 5 GiB.
- Every job downloads the segment with `POST /ISAPI/ContentMgmt/download`
  and remuxes the temp `IMKH` file with ffmpeg (`-c copy`, then the
  libx264/AAC retry when needed). No recorded RTSP stream is attempted, so
  an export runs during playback instead of waiting for or failing on the
  recorded slot. Progress reports the download as 0–49%, then the file
  remux as 50–99%.
- With a search `playbackUri` (the web app always sends one), the download
  keeps its required `name`/`size` pair and is requested from the segment
  start. Without one, the code builds the plain tracks URI with
  `starttime` set to the job start and no `name`/`size`; the device's response
  to that form is unverified. A supplied
  `playbackUri` must target the configured NVR and contain no credentials.
- `GET /api/exports/:id` exposes status/progress only, never the RTSP URL.
  `GET /api/exports/:id/download` returns `video/mp4` with
  `channel<N>_<timestamp>.mp4`.
- Temp `.imkh` files and failed MP4s are deleted; completed files expire after
  the TTL. Startup and the cleanup timer reconcile `EXPORT_DIR`, deleting
  finished `.mp4`/`.imkh` files by mtime. `onClose` cancels ffmpeg.

A live 38-minute export produced a 1.02 GB MP4 that `ffprobe` reads as H.264
2560×1440. Browser playback remuxes the same `IMKH` download; a live Chromium
run verified playing the current archive, seeking, changing rates,
skipping segments, downloading a snapshot, and exporting an MP4 that
`ffprobe` read as H.264 2560×1440, 238.016 s.

## Test

```bash
pnpm --filter api test
```

The suite covers Digest parsing/response, nonce reuse and stale refresh, XML
round-tripping, error mapping, client auth/timeouts/binary streaming, log
redaction, health aggregation and degraded mode, the session store, login,
session/CSRF round-trips, the auth guard, rate limits, failure delay,
password/session leak regressions, channel parsing, stream routes, snapshot
proxying, idempotent go2rtc registration, `dailyDistribution` and `CMSearch`
parsing, pagination, deduplication, the ±1 day window, day/search caching,
playback session registration, IMKH segment download, the
RTSP→MSE media bridge, the RTSP snapshot path, the export queue state machine,
concurrency, limits, TTL cleanup, shutdown cancellation, the IMKH-only
export path, the system parsers (info/status/time/network/storage/users),
warning derivation, the no-write guarantee, event de-duplication and
device-clock windows, and playback capacity.

> **Do not test invalid credentials against the live NVR.** The device locks the
> account after repeated failed logins. Failure-path tests must stub the
> authenticator (as `buildTestApp` does) or inject a fake `createClient`.

The live integration test runs only when `NVR_HOST` is set (it is read from the
root `.env`). It asserts the reference model, online channels 1/2, offline
channels 3/4, `clock.ok === false`, one recording through the days/search
APIs, and the system reads (serial/MAC present, CPU/memory,
`freeMb===0` with `freeKnown===false`, and the admin user). The recording month
comes from the device clock because the archive rotates. It is skipped when
`NVR_HOST` is unset.

The two live tests each construct their own `IsapiClient`, so a live run makes
at least two device authentications.

The root `.env` supplies the NVR credentials at runtime; the image never
contains them. The NVR is sensitive to repeated logins and locks the account
after repeated failures: run live suites/probes once per change, not in a watch
loop, and never point them at invalid credentials.

## Security notes

- Digest only; the client never falls back to Basic.
- No request bodies, Authorization headers, or passwords are logged.
- pino redacts `authorization`, `password`, `pass`, `secret`, `NVR_PASS`,
  `cookie`, and their nested variants.
- Writes are sent as `application/xml`; non-idempotent POSTs are never retried
  except for the single Digest challenge exchange.
- The submitted password is used only for the `/ISAPI/Security/userCheck`
  Digest request. It is never stored in the session or sent to the browser.
- Mutations require `x-csrf-token`; missing or invalid tokens return 403.
- Helmet sets a restrictive CSP and `Referrer-Policy: no-referrer`, and
  `X-Powered-By` is not exposed.
