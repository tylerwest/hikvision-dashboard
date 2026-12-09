# Contributing

One Hikvision NVR, one admin account. Multi-device, multi-user, TLS, PTZ, and
two-way audio are out of scope.

## Before you start

- Read the root README and the app READMEs.
- Open an issue before coding so scope and verification can be agreed.

## Setup

Requires Node 22+ and pnpm 12 (`npm install -g pnpm@12`).

```bash
pnpm install
cp .env.example .env
pnpm dev
```

The API runs on `http://localhost:3000`, the web app on `http://localhost:3001`.

### `.env`

The container needs no `.env`; host development and Playwright do. The API
requires `SESSION_SECRET` (`openssl rand -hex 32`). The first host run seeds
`apps/api/.data/config.json` from `NVR_HOST`, `NVR_USER`, and `NVR_PASS`; after
that file exists, change the connection under **System / Configuration**, not in
`.env`.

The API and Playwright read the root `.env`; Next.js reads `apps/web/.env.local`.
Never pass `.env` to the container with `--env-file`; its relative paths override
the image defaults.

## Checks

```bash
pnpm format:check
pnpm lint
pnpm --filter web typecheck
pnpm --filter api exec vitest run --exclude test/live.integration.test.ts
pnpm -r build
pnpm --filter web test:ci
```

`test:ci` is the credential-free browser gate: mocked specs only, Chromium only,
no NVR. It is the browser check that also runs on GitHub-hosted runners.

The same checks run in CI. On a pull request `checks` always runs; `web-e2e`
runs when web, API, workflow, lockfile, or workspace files change, and `image`
runs when app, container, workflow, lockfile, or build files change. Skipped
checks satisfy the required checks. A version tag such as `0.2.0` runs all of
them and publishes the image to `ghcr.io/tylerwest/hikvision-dashboard`; a `main`
push does not publish. See [RELEASES.md](RELEASES.md) for the branch and release
procedure.

Do not commit `.env`, `.data/`, local engineering artifacts, device captures, or
credentials.

## Tests

```bash
pnpm --filter web exec playwright install chromium firefox   # once
pnpm --filter web test
```

Playwright starts both dev servers and reads the root `.env`. The authenticated
specs skip without `NVR_USER` and `NVR_PASS`; `WEB_URL` and `API_ORIGIN` override
the servers.

## Live device tests

Live specs need a real NVR and go2rtc; they skip when either is missing. Set
`REQUIRE_LIVE=1` to fail instead. Other optional `.env` settings:
`GO2RTC_PUBLIC_URL`, `PLAYWRIGHT_EXTERNAL_SERVER=1` (test a running container),
`LOGIN_MATRIX=full`, and `FFPROBE_PATH`.

- Never submit wrong credentials in a loop; the NVR locks the account.
- Run once per change, never in watch mode.
- Do not add retries to hide a device or media failure.

## Style

- TypeScript, Prettier, ESLint, and the existing module boundaries.
- Keep operator copy short and factual. No internal labels, roadmap text, or
  "coming soon" in the shipped UI.
- Every device write is read back and audited.
- Never log or display passwords, session secrets, cookies, or raw ISAPI XML.
