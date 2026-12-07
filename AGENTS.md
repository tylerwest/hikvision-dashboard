# Agent Rules

These rules keep implementation, verification, and documentation in sync.

The `private/` tree is the local engineering archive: it is ignored by git and
Docker and must never be published. Public documents must not link into it.
`AGENTS.md` itself is agent instructions, not a published document, so its
private paths are intentional.

1. Treat `private/implementation/<phase>/tasks.md` as the source of truth. When work lands, update the checklist, status count, and progress log in the same change.
2. Never check a task or acceptance criterion until its "Done when" condition has actually been run. Leave it unchecked and record "implemented, awaiting verification" instead.
3. If live verification is blocked, record the blocker and evidence in the phase progress log. Do not mark the phase gate complete.
4. Update `private/implementation/README.md`, the root `README.md`, and the relevant app README in the same change as the code.
5. Keep phase status, endpoint tables, route tables, env-var lists, and handoff notes current; stale "next phase" claims are bugs.
6. Add or update the next-phase handoff note before starting the next phase.
7. Record verification commands and results in the phase progress log, including date, command, and outcome.
8. Distinguish "implemented" from "verified"; never describe unverified work as complete.
9. If implementation deviates from the plan, document the deviation and reason in the phase notes or handoff.
10. Run the relevant build, test, lint, and format checks before marking a phase complete.
11. Never commit credentials, device captures, or local `.env` files.
12. **After each phase is completed, publish a one-page HTML UX walkthrough** at
    `private/docs/walkthroughs/phase-<n>/index.html` with screenshots of the finished
    flows, so the user can validate progress from a UX perspective before the
    next phase starts. Record the walkthrough link in that phase's `tasks.md`
    progress log. The screenshots must come from a live run (not mockups); if
    live capture is blocked, record the blocker and leave the walkthrough
    marked "capture blocked" rather than inventing UI states.
13. **Every feature must also be verified through the Docker build**, not only
    through host `pnpm` dev servers. The shipped application is the root
    `Dockerfile` image running as one container (see
    `private/docs/deployment/unraid.md` and the canonical gate in
    `private/docs/verification.md`); a feature is not "verified" until that image is
    built and the relevant flow is exercised against it. Record the image tag,
    build command, and container run/verification result in the phase progress
    log. If Docker verification is blocked, record the blocker and leave the
    task implemented-but-unverified.
14. **All testing runs against the Docker container.** Do
    not treat host `pnpm` runs as the primary test path; build the root image,
    run it with the documented env/volume/ports, and exercise API and UI flows
    through the container's published ports. Host commands are only quick
    pre-checks before the container run. (Docker Desktop is available, and the
    NVR has outbound internet, so it can reach a configured NTP server.) Use
    `private/docs/verification.md` for the exact commands, image lifecycle, and env
    catalog.
15. **New feature requests require a new phase, planned before any code is
    written.** Do not fold a new feature into a finished phase or an ad-hoc
    change. In this order: (a) create `private/implementation/phase-<n>/plan.md` (scope,
    technical approach, files, acceptance criteria, verification) and
    `private/implementation/phase-<n>/tasks.md` (IDs, dependencies, "Done when");
    (b) add the phase to the `private/implementation/README.md` index; (c) **summarize
    the phase plan for the developer and get their go-ahead** before writing
    implementation code. Then execute it under every convention here:
    Docker-only verification, Prettier/format checks, build/lint/test gates, and
    the post-phase HTML UX walkthrough. No implementation starts from a verbal
    feature request alone. **Exception:** during post-phase completion the
    developer reviews the generated walkthrough; feedback on that phase's
    implementation is applied and folded into the current phase, not deferred
    to a new one.
16. **Keep UX concise and relevant to the end user.** The shipped UI speaks only
    about what the deployed build can do right now: no phase labels, no "coming
    soon", no history of previous states, no internal implementation detail.
    Write short, plain copy for the single admin operator; delete explanation
    rather than adding it. The same rule applies to READMEs and walkthroughs'
    user-facing sections.
17. **A project audit looks for subtraction and user truth, not just defects.**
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
    identifiers (MAC, serial, model, firmware, IP) are not secrets — see rule 18.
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

    An audit ends with a prioritized list and a proposed phase; it does not
    silently apply changes (rule 15 still governs).

18. **Device identifiers are operational facts, not secrets — but they are
    deployment-specific.** Show them in the running dashboard and device/status
    views, and do not redact them at runtime. Do not hardcode a real device's IP,
    MAC, serial number, model, firmware, hostname, or capture metadata in
    committed code, tests, READMEs, or public docs: use RFC 5737/7042
    documentation addresses (`192.0.2.0/24`, `198.51.100.0/24`) and `TEST-*`
    placeholders. Only redact credentials (passwords, session tokens, cookies)
    and raw ISAPI XML.

19. **Close each phase with a documentation truth pass.** Before declaring a
    phase complete, re-read every doc the work touched and update anything the
    implementation proved wrong or incomplete: commands, defaults, file paths,
    process behavior, limitations, and newly learned constraints. Record durable
    lessons in the phase's progress log or handoff so the next phase starts from
    accurate information, not the old plan.

20. **Follow the Git Flow procedure in `RELEASES.md` for fixes, features, and
    releases.** Branch from `develop` (or `main` for a hotfix), use the documented
    branch prefixes, and keep `main` and `develop` for merges only. **Never push**:
    commit locally, report the branch and commit, and let the developer push.

21. **Always use Conventional Commits** for every commit message (`type(scope): summary`).

**Important Note:** Prioritize brevity and concise thinking to preserve token usage.
