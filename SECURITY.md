# Security policy

## Supported versions

The project targets the current `main` branch and the most recent tagged
release. Older tags are not maintained.

## Scope

This is a single-NVR, single-admin tool intended for a trusted, isolated LAN.
It has no built-in TLS and no user account system; the NVR account is the only
identity. It talks to the NVR over HTTP and RTSP and runs an unauthenticated
go2rtc signalling port on `1984`.

In scope:

- Authentication and session handling in the dashboard API.
- Authorization gaps on dashboard routes and writes.
- Credential, session-token, or raw ISAPI XML disclosure through logs, errors,
  audit records, browser storage, exports, or the container image.
- Command or path injection in the media and export pipeline.

Out of scope:

- Weaknesses in the NVR firmware or in Hikvision's stock UI.
- Exposure caused by publishing the dashboard, go2rtc, or the NVR to the
  internet. Do not do that.
- Reports that require physical access to the host or the `/data` volume.

## Container images

Images at `ghcr.io/tylerwest/hikvision-dashboard` are built from this repository
by GitHub Actions. Verify the source and digest before deploying an image you did
not build yourself.

## Reporting

Do not open a public issue for a security problem. Use GitHub's private
vulnerability reporting for this repository ("Security" → "Report a
vulnerability"), or contact the maintainer listed in the repository profile.

Include the affected version or commit, the steps to reproduce, the impact, and
any evidence. Please redact device passwords, session secrets, cookies, and raw
ISAPI XML from reports.

There is no bug bounty. Good-faith reports are acknowledged and credited if the
reporter wants it.

## Deploying safely

- Keep the dashboard, go2rtc, and the NVR on a trusted LAN.
- Complete first-run setup before exposing the port to anyone else.
- Treat the whole `/data` volume as a secret; it holds the NVR password and the
  session secret.
- Rotate the NVR password and delete `/data/session-secret` if the volume or a
  backup may have leaked.
- The reference 2015 firmware has known weaknesses and should not be exposed.
