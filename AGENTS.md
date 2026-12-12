# Agent Rules

These rules keep implementation, verification, and documentation in sync.

Phase planning, verification gates, walkthroughs, and phase records are defined
in the engineering archive's README and sub-folder READMEs. Read them before
starting work.

1. Never commit credentials, device captures, or local `.env` files.
2. Verify through the shipped Docker image, not only host dev servers. Build the
   root `Dockerfile`, run it with the documented env/volume/ports, and exercise
   the changed flow through the container's published ports. Host commands are
   only quick pre-checks. When work is ready for developer verification, always
   remove intermediate/test containers (keeping the `/data` volume) and create
   a fresh container from a fresh build — never hand over a container left over
   from an earlier iteration.
3. Run the relevant build, test, lint, and format checks before declaring work
   complete.
4. Distinguish "implemented" from "verified"; never describe unverified work as
   complete.
5. **Keep UX concise and relevant to the end user.** The shipped UI speaks only
   about what the deployed build can do right now: no phase labels, no "coming
   soon", no history of previous states, no internal implementation detail.
   Write short, plain copy for the single admin operator; delete explanation
   rather than adding it. The same rule applies to user-facing docs.
6. **A project audit looks for subtraction and user truth, not just defects.**
   When the developer asks for an audit, cover all ten lenses and report each
   explicitly with concrete findings and a priority:
   (a) **Code refactors** — smaller, clearer, more cohesive modules; dead paths,
   duplicated helpers, over-general abstractions left from earlier designs.
   (b) **UX and copy brevity** — screens, controls, sentences, and warnings that
   can be shortened, merged, or removed.
   (c) **Iteration residue** — flows, options, or states that exist only because
   an earlier iteration needed them and the current single-device, single-admin
   user does not.
   (d) **Test suite quality** — tests that are irrelevant, tautological,
   over-mocked, implementation-pinned, or duplicative rather than exercising a
   real end-user flow; also flag real flows with no test at all.
   (e) **Credential and secret exposure** — device passwords, session secrets,
   cookies, and raw ISAPI XML reaching logs, errors, audit records, browser
   storage, screenshots, or docs; auth/CSRF gaps on new routes. Device
   identifiers (MAC, serial, model, firmware, IP) are not secrets — see rule 7.
   (f) **Runtime footprint and data growth** — child processes or device
   connections that outlive a request, poll intervals vs device limits,
   unbounded audit log / session store / exports on `/data`, image size, dev
   dependencies in the runtime layer.
   (g) **Deployment and configuration truth drift** — env vars read but
   undocumented (and vice versa), defaults that disagree between `Dockerfile`,
   app config, and READMEs, and doc claims that were only true on a host `pnpm`
   run rather than the container.
   (h) **Recovery, not just the happy path** — every state the operator can land
   in (device offline, NVR locked, clock at 1970, empty archive, expired
   session, media service down) must have a clear next action, not a dead end.
   (i) **Time-to-answer for the core questions** — clicks, taps, and waiting
   between the operator and "is something happening now", "what happened at
   _T_", "change this setting", "is the system healthy"; propose defaults,
   presets, and shortcuts that shorten the path.
   (j) **Trust in what is on screen** — stale state shown as live, missing
   "last updated" or disconnected indicators, writes reported as success before
   read-back, errors that look like success. Wrong-but-confident is the worst
   outcome for a security tool.

   An audit ends with a prioritized list and a proposed plan; it does not
   silently apply changes.

7. **Device identifiers are operational facts, not secrets — but they are
   deployment-specific.** Show them in the running dashboard and device/status
   views, and do not redact them at runtime. Do not hardcode a real device's IP,
   MAC, serial number, model, firmware, hostname, or capture metadata in
   committed code, tests, READMEs, or public docs: use RFC 5737/7042
   documentation addresses (`192.0.2.0/24`, `198.51.100.0/24`) and `TEST-*`
   placeholders. Only redact credentials (passwords, session tokens, cookies)
   and raw ISAPI XML.

8. **Follow the GitHub Flow procedure in `RELEASES.md` for fixes, features, and
   releases.** **Create a feature, fix, or chore branch from `main` before
   editing any file**, use the documented branch prefixes, and keep `main` for
   merges only. Commit locally, then **always ask before pushing**. After the
   push is approved, feel free to open a PR into `main`.

9. **Always use Conventional Commits** for every commit message (`type(scope): summary`).

10. **Review every file in a commit before committing.** List each staged file,
    say what it is for, and decide whether it belongs in this change: no debug
    output, no stray artifacts, no secrets or `.env`, no generated files that
    should be ignored, no unrelated edits, no phase/private files in tracked
    paths. Drop or split anything that does not answer "why is this in this
    commit".

11. **Check the NVR clock first.** After a hard reboot (power cycle) the NVR
    clock can reset to 1970 even with an NTP server configured. If the device
    time is in 1970 or not today, correct it to today's date before any other
    task — recordings, playback, and verification dates are wrong until then.

12. **Tag fresh verification builds `latest`.** When building a fresh
    container for verification or handover, always tag the image
    `hikvision-dashboard:latest` — it represents the latest state of the
    branch, so there is exactly one obvious image to run.

**Important Note:** Prioritize brevity and concise thinking to preserve token usage.
