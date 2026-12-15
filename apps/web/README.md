# Web

Next.js App Router dashboard. It renders the login page, the authenticated
shell, device health, the live grid, the playback page
(calendar, newest-first segments, timeline, transport, snapshot, segment
download), the read-only system pages (system, time, network, storage, channels,
users), the editors and audit log, and the Events page. Live
video uses WebRTC/WHEP only, with snapshots, fullscreen, reconnect, and idle
teardown. Recorded playback uses the API's MSE bridge over the same segment
download; exports download the segment over
`ContentMgmt/download` and remux it server-side. System pages render live
device data behind a shared warning banner, and the app ships a PWA manifest
plus an offline shell.

## Deployment model

Single reference NVR, single signed-in account. There is no per-person account
model and no role field: every successful login can read and write. Features the
device cannot do (PTZ, two-way audio, alarm I/O, zero-channel, and the rest of
the permanently out-of-scope list) are permanently out of scope.

The supported deployment is the single root `Dockerfile` image
(`ghcr.io/tylerwest/hikvision-dashboard`), which packages this app together with
the API and go2rtc in one container with no Compose. The
web build is runtime-configurable: `output: 'standalone'`, and `proxy.ts`
resolves the `/api` rewrite from `API_ORIGIN` and the CSP
`connect-src`/`media-src` media origin from `GO2RTC_PUBLIC_URL` (or the request
`Host` as `http://<host>:1984`) at request time. One built image therefore works
on any host and published port.

## UX copy

The UI is for one admin operator and describes only what the deployed build can
do now. No roadmap text, no references to earlier states or fixes, and no
internal implementation detail. Prefer short, plain sentences and delete
explanation rather than adding it.

## Run

From the repository root:

```bash
pnpm --filter web dev
```

The web app listens on `http://localhost:3001`. API requests are rewritten to
the Fastify service so cookies and CSRF stay same-origin:

- `API_ORIGIN` (default `http://127.0.0.1:3000` in the container; local dev
  defaults to `http://localhost:3000`) is read by `proxy.ts` at request time
  for the `/api/*` rewrite.
- `NEXT_PUBLIC_APP_VERSION` overrides the footer version (default is the
  `apps/web/package.json` version, inlined at build time).

`pnpm dev` starts the API and web app together.

## Routes

| Route                   | Purpose                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `/login`                | Credential form; generic failure message; returns to `?next=`.                        |
| `/setup`                | First-run NVR connection wizard; public only while unconfigured.                      |
| `/`                     | Authenticated dashboard with the live grid and health strip.                          |
| `/playback`             | Calendar, newest-first segments, timeline player, download.                           |
| `/events`               | Recent recordings polled every 15 s.                                                  |
| `/channels`             | All channels plus admin-only name/stream/plan/geometry editing.                       |
| `/system`               | Device identity, CPU/memory, uptime, warnings.                                        |
| `/system/configuration` | Stored NVR connection, preview retention/bandwidth, device restart, deployment facts. |
| `/system/time`          | Device local time, time-zone editor, and NTP server config.                           |
| `/system/network`       | IP/mask/gateway, DNS servers, MAC address, and an UPnP toggle.                        |
| `/system/storage`       | Disk health, capacity, free space, rolling work mode.                                 |
| `/system/users`         | Admin-only device account list.                                                       |
| `/system/audit`         | Admin-only audit of device writes, app start, and observed NVR restarts.              |
| `/system/logs`          | Device log search by major/minor type and time range, CSV export.                     |
| `/system/tasks`         | Background timeline-preview task, queue, and preview/cached storage summary.          |
| `/offline`              | Cached PWA shell shown when the network is unavailable.                               |
| `/logout`               | Client-side logout action; also available from the user menu.                         |

## Live view

- `components/live/live-grid.tsx` — 1/4/9/16 layouts, default 2×2, and focus
  state. Only channels that are online and have a configured stream appear;
  offline or unconfigured channels stay on Channels. The empty panel
  distinguishes no configured channels from every channel being offline or
  without a stream. On a phone the grid keeps two columns (one for 1×1), the
  header and health strip are compacted, and the first tile sits near the fold.
- `components/live/video-tile.tsx` — transport player, focus, fullscreen,
  snapshot, stop/retry, and status overlays.
- `hooks/use-live-player.ts` - WebRTC playback with 1/2/4/8/16/30 s reconnect
  backoff.
  A live tile whose playhead stops advancing shows **Reconnecting** after 4 s
  and reconnects through the same backoff at 10 s; the reconnect budget
  resets only after 30 s of continuous progress. The first healthy health
  poll after a degraded one retries every tile that had exhausted it. This
  is what makes an NVR reboot a non-event: the tile freezes for a few
  seconds instead of claiming Live.
- `hooks/use-visible.ts` — releases a source after 30 s hidden or offscreen.
- Snapshots download through the API proxy as `<channel>_<timestamp>.jpg`.
- Fullscreen switches the tile from the sub-stream to the main stream and back.

## Auth behaviour

- `proxy.ts` redirects anonymous page requests to `/login?next=<path>`. The
  API remains the authority and returns 401 for expired sessions.
- `lib/api.ts` dispatches `hikvision-dashboard:unauthorized` on a 401.
  `components/auth-redirect.tsx` turns that into `/login?next=…`.
- `GET /api/session` supplies the CSRF token. `lib/auth.ts` sends it with the
  logout `DELETE`; every mutation passes `csrfToken` to `apiFetch`.
- The password is only held in React state while the form is submitting. It is
  never written to storage, cookies, or a URL.

## Health

`lib/query.ts` defines a TanStack Query provider-backed `useHealth()`:

- polls every 10 s,
- keeps data fresh for 10 s,
- retries once,
- retains the previous document so the shell does not blank on an error.

Every polled view takes its interval and `staleTime` from `lib/refresh.ts`, so
views share one cadence (2 s live counters, 10 s health, 15 s status, 30 s slow
system data, 60 s metadata). The justified non-poll cache TTLs (session 5 min,
latest-recording lookup, unbounded system document cache) are not polling
intervals.

The header shows the device model, firmware, connection state, and current user.
`useConnectionState()` is the single reading of health for the header, banner, and
dashboard: connecting, connected, degraded, device offline, media offline,
account locked, API offline, or API error. Media reachability comes from
`health.media`, separately from the NVR. The degraded banner keeps the shell
usable when the API or NVR is unreachable. Device views show when they were last
checked and mark data stale when a refresh fails or the data is older than two
poll intervals; they reuse the existing query state rather than starting a
second timer.

## Read-only system pages

- `hooks/use-system.ts` polls `/api/system/info`, `/time`, `/network`,
  `/storage`, `/users`, and `/api/warnings` with TanStack Query. Data is kept
  through refetches so a slow NVR does not blank the page.
- `app/setup/setup-wizard.tsx` collects the NVR connection, tests it once, and
  waits through the supervised API restart before returning to sign-in.
- `components/system/configuration-panel.tsx` edits the stored connection. A
  blank password keeps the saved one; a save restarts the API and signs the
  operator out. It also sets preview retention (`1`–`30` days, default `1`):
  saving asks for confirmation because the scheduler deletes older previews.
  A Bandwidth section caps background preview downloads (default: 70% of
  18 MB/s total from the NVR); the footer status bar shows the live
  inbound rate, polled every 2 s from container counters only.
  A Device section restarts the NVR (confirmed, audited) and is styled as a
  warning; live view and playback recover on their own when it returns. On a
  desktop the panels sit in two columns so the main settings fit without
  scrolling. NTP is configured on the Time page.
- `components/shell/setup-gate.tsx` redirects a signed-in dashboard to `/setup`
  only when the API explicitly reports that configuration is missing or invalid.
- `components/system/warning-banner.tsx` is shared by every system page. It
  links each warning to the page that explains it, lets the operator dismiss a
  warning (keyed by id plus message, stored in `localStorage`), and shows a clear
  state when there is nothing to report.
- `components/system/device-card.tsx` and `stat-card.tsx` provide the device card
  and metrics.
- `/channels` keeps offline cameras visible but greyed out; stream labels show
  codec, resolution, bitrate, and frame rate when the device reports them.
- `/system/storage` shows exact MB plus scaled GB/TB for capacity, used, and
  free space, and lists each disk's SMART temperature, power-on days, health,
  and self-test state. A healthy rolling volume that reports 0 MB free is shown
  as overwriting the oldest recordings, not as a fault.
- `/system/network` shows IP, mask, gateway, primary/secondary DNS, MAC address,
  and UPnP state, and states when the device reports no DNS server;
  `/system/users` shows the account list. `/system/logs` searches the device's
  own log by major and minor type over a time range, most recent first; it
  opens on the last hour, offers Last hour / Last 24 hours / Today presets, and
  exports the same filter as CSV (up to 1,000 entries). Times are the device
  clock, not the browser's.
- The sidebar has main nav Live / Playback / Channels / Events / System and,
  under System, a sub-nav starting with Configuration (Time, Network, Storage,
  Users, Audit, Device log, Tasks), with active-route highlighting. The
  collapsed rail shows only top-level icons; clicking one expands the sidebar,
  and the sub-nav is hidden while collapsed. The choice is remembered in this
  browser.
- Read views are available to the signed-in operator; writes are enabled for the
  same session and enforced server-side.

## Safe writes and editors

- `hooks/use-writes.ts` wraps every write mutation. Each one sends the session
  CSRF token, updates the cached document on success, and invalidates on error
  so a conflict or verification failure re-reads the device.
- `hooks/use-editor.ts` provides the undo/redo draft stack. `resetKey` is the
  document hash, so a new device read or a successful save resets history.
  `setTransient` updates the draft without adding a history entry, which keeps
  one drag stroke to one undo step. `useRollbackOnError` restores the last
  device draft when a write fails, and the error message from the API is shown
  inline.
- `components/editors/channel-editor.tsx` is the nine-tab channel panel: name,
  main/sub stream, recording, motion, privacy, line, field, and OSD. The name
  and stream forms also roll back their local inputs on failure.
- `components/editors/region-editor.tsx` is the shared snapshot + canvas shell.
  Points stay normalized in the draft and are serialized with the device's
  reported scale; Save is disabled until the draft differs and validates.
- `components/editors/motion-grid.tsx` overlays the device's row-padded grid map
  (`rows * ceil(columns / 4)` hex characters) on the channel snapshot, matching
  the OSD surface, and toggles the matching bit per cell. Clicking or dragging
  paints the cells the pointer crosses; the first cell sets the paint value, and
  one undo reverts the whole stroke.
- `components/editors/osd-editor.tsx` lists the date/time overlay, the channel
  name, and every custom text-overlay slot with its text or `Empty` and its
  enabled state. Clicking a box on the snapshot or a row in the list selects
  that overlay immediately and shows its visibility and X/Y below; custom slots
  also edit their text, and empty slots can be selected and configured.
- `components/editors/recording-plan.tsx` edits all seven days together and
  sends `expectedHash`; the API preserves unedited schedule fields.
- `/channels` renders an **Edit channel** button per card;
  `/system/time` renders the time-zone editor and **NTP server** panel;
  `/system/network` toggles UPnP; `/system/audit` renders the write, app-start,
  and observed NVR restart log.
- `components/editors/ntp-panel.tsx` saves the NTP server and tests it over UDP
  through the API. NTP is the only clock-setting path.
- `components/system/timezone-panel.tsx` lists IANA time zones grouped by
  continent, writes the selected firmware token, and verifies the read-back zone
  and local-time offset.
- `test/editors.spec.ts` covers the time-zone write, NTP save/test, channel
  name, all five drawing editors, motion drag painting and one-stroke undo, OSD
  list selection and editing including the date/time and channel-name overlays,
  the recording plan, and the audit log against a mocked API.
  `test/live-writes.spec.ts` performs the reversible live round-trip (rename
  channel 1 and restore; toggle one motion cell and restore) and checks both
  audit actions.

## Events, playback, and PWA

- `components/events/recent-events.tsx` and `/events` show a 5/15/60-minute
  window (default 15) refreshed every 15 s, ten rows per page, the archive
  source label, and a device-clock window so archive timestamps align. Rows
  are de-duplicated by playback URI.
- `/playback` is one player and one recording at a time. The device's current day
  is selected on first load and its newest segment is selected and waiting;
  press Play to open it. If that day has no
  footage, the newest recorded day in the month is selected. Event links carry
  `channel`, `start`, `end`, and `autoplay=1` and open the exact segment. The
  Latest jump searches back up to 12 months and shows an explicit empty-archive
  action when nothing is found. Segments are filtered to the selected day and
  listed newest first; each row can save the whole segment — a player that is
  already playing keeps playing during the download. Clicking the timeline
  seeks to that time; a seek landing inside the already-buffered range moves
  locally without reopening the recording.
  Recorded opening gets one long
  attempt with an elapsed timer and Cancel; failure shows a manual Retry.
  Dragging shows the playhead timestamp so the user can release at
  the time they want. Hovering or dragging also shows a preview card from the
  server's background index; the card's clock is the frame's own source time,
  and a miss reads "Preview not ready" rather than showing a frame from another
  time. A hover only reads the cache and never starts device work; the first
  pointer position requests its frame immediately, and drag moves within the
  same segment coalesce to one follow-up request. The stage is a fixed 16:9 box
  capped at 42vh with a matching width cap (200 px minimum), so loading never
  resizes the page. Speeds include 8× and 16×. Previous/Next segment buttons
  jump to neighbouring segment starts and disable at the day edges;
  `-10 s`/`+10 s` can cross into the neighbouring segment. Left/Right arrows
  seek ±10 s, including when a transport button has focus, and are ignored in
  text controls and links. The recorded MSE path bounds its buffer so a long
  segment does not restart the player when the browser quota is reached.
- `/system/tasks` shows the **Timeline previews** background task: the active
  segment and progress, waiting queue, last result, device-busy pause, and
  preview/cached storage summary, including the **Cached segments** card
  (formatted MB/KB, "Ready for instant playback" when populated). It polls
  while open and can pause or resume the task. Previews run once the device is
  idle after startup.
- `public/manifest.webmanifest` and `public/sw.js` provide the installable PWA.
  The worker precaches the shell and excludes every `/api/` and `/ws/` request,
  so device data and credentials are never cached. `pwa-register.tsx` registers
  it in production only; tests register it explicitly.
- Mobile CSS collapses the grid and navigation at 390 px without horizontal
  overflow.

`test/mobile.spec.ts` covers 390 px. `test/pwa.spec.ts` proves the manifest, the
API-cache exclusion, and an offline shell load that survives a sign-out.
`test/playback.spec.ts` covers ordering, download, the timeline, and the
empty-archive recovery.

## Test

Install the Playwright browsers once:

```bash
pnpm --filter web exec playwright install chromium firefox
```

Then:

```bash
pnpm --filter web test
```

Playwright starts the API and web dev servers. The suites require `NVR_USER`
and `NVR_PASS` in the root `.env`; they skip themselves when those are missing.

The credential-free gate used in CI is a smaller run:

```bash
pnpm --filter web test:ci
```

It installs Chromium only, uses `--project=chromium --no-deps`, and runs the
mocked specs (`proxy`, `pwa`, `setup`, `login`, `system`, `events`, `playback`,
`configuration`, `editors`, `mobile`, `live-behavior`). It needs no NVR, no
`.env`, and no go2rtc. Live specs stay device-only and are never part of it.

### Login budget

The NVR locks its account after repeated authentications, so the suite is
designed around a small, fixed login budget:

- `test/auth.setup.ts` runs once per `playwright test` invocation. It reuses a
  cached session from `apps/web/.auth/session.json` (gitignored) when the API
  still accepts it; otherwise it authenticates **once** and caches the cookie.
- Every browser project reuses that session via `storageState`, so playback
  tests never log in again.
- Only `test/login.spec.ts` performs real UI logins, because it must exercise
  the signed-out flow. It runs on Chromium and Firefox by default (4 device
  authentications per run in total: one setup, two Chromium, one Firefox).
  `LOGIN_MATRIX=full` also runs it on Chrome and Edge when cross-browser cookie
  coverage is worth the extra device logins.
- `test/live-behavior.spec.ts` mocks the API and session entirely and never
  touches the device.
- `test/setup.spec.ts` and `test/configuration.spec.ts` intercept the API so the
  wizard and configuration pane can be checked without changing the live
  container's stored settings. The container pass still exercises the real
  first-run save.

Never add a login loop, a retrying "sign in until it works" helper, or a test
that submits a wrong password against the real NVR. The rate-limit failure path
is covered by `apps/api/test` against a stubbed authenticator. If login fails
with HTTP 429, raise `LOGIN_IP_LIMIT` for the test API (the Playwright config
already sets `20`) rather than retrying harder.

The login suite (`test/login.spec.ts`) checks:

- login, shell rendering, and health data;
- session persistence across a refresh;
- the stale-cookie 401 redirect and return to the original path;
- logout clears the session and both cookies;
- the password is absent from `localStorage`, `sessionStorage`, cookie values,
  and every request URL.

The live suite (`test/live.spec.ts`) additionally requires go2rtc at
`GO2RTC_PUBLIC_URL` (default `http://127.0.0.1:1984`) and the NVR's online
channels. For a developer run it skips when they are missing. For gate or CI
verification set `REQUIRE_LIVE=1` so a stopped media plane or an offline camera
fails the run instead of silently skipping it:

```bash
REQUIRE_LIVE=1 pnpm --filter web test
```

On PowerShell: `$env:REQUIRE_LIVE='1'; pnpm --filter web test`.

`test/live-behavior.spec.ts` covers the grid, stop/start, idle
teardown, reconnect backoff, frozen-stream recovery, reattach after device
recovery, snapshot error handling, and the health strip with a mocked media
stack.

The playback suite (`test/playback.spec.ts`) mocks the recording, playback, and
export APIs plus the media transport. It covers the calendar month view and
recording-day marks, the timeline's segments/gaps and click/drag/wheel seek,
play/pause, segment skip, rate selection (0.5×–16×), arrow-key ±10 s, snapshot
download, and export job
polling and download. The player prefers a session `mediaPath` (fragmented MP4
over MSE from `GET /api/playback/:stream/media`, remuxed by the API from the
segment download); the mocked suite exercises the mocked WebRTC
transport, so the direct-MSE branch is covered by the live suite instead.

`test/live-playback.spec.ts` is the live counterpart (Chromium only). It derives
the current archive month/day from `/api/health` and `/api/recordings/days`,
opens that day in the calendar, plays, seeks, changes rates, skips segments,
downloads a snapshot, exports through the UI, and checks the downloaded MP4 with
`ffprobe`. It needs an `ffmpeg`/`ffprobe` install and skips when ffprobe is
missing; set `FFPROBE_PATH` (and `FFMPEG_PATH` for the API it starts) when they
are not on `PATH`. Verified live 2026-12-01: playback start 0.5 s, seek 0.5 s,
export H.264 2560×1440, 238 s.

The system suite (`test/system.spec.ts`) mocks the API and session and runs on
Chromium. It covers live data on the system pages, the offline-channel
styling, stream parameters, the user list, serial/MAC/address rows, a degraded
device with no warnings feed, and the per-channel edit buttons.
`test/live-system.spec.ts` is the live counterpart and runs when
`REQUIRE_LIVE=1`; it checks real data and warnings. Live time assertions accept
the device's own wall-clock and offset rather than a fixed date. The editor
suite is described under
[Safe writes and editors](#safe-writes-and-editors).

The browser suites are `test/mobile.spec.ts`, `test/pwa.spec.ts`, and the
live-gated `test/live-system.spec.ts`. They run on Chromium; the live spec
requires `REQUIRE_LIVE=1` plus device credentials. `pwa.spec.ts` registers the
real service worker, switches the context offline, loads `/offline`, and checks
that signing out does not remove the cached shell. `test/proxy.spec.ts` covers
the anonymous redirect and the CSP media origin.

Use `pnpm --filter web typecheck` for a standalone TypeScript check.
